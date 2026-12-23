import { api, createGlider, mapStyle, session, shortCode, signIn } from '/shared.js';
import * as maplibregl from '/vendor/maplibre/maplibre-gl.mjs';
import { clock, STEP, WHY } from '/words.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const points = (features) => ({ type: 'FeatureCollection', features });
const point = (lng, lat, properties) => ({
  type: 'Feature',
  properties,
  geometry: { type: 'Point', coordinates: [lng, lat] },
});

let board = null;
let selected = null;
let map = null;
const dockets = new Map();

const stageOf = (o) => {
  if (o.status === 'PLACED')
    return o.payment_status === 'PAID' ? 'Waiting to be accepted' : 'Awaiting payment';
  if (o.status === 'ACCEPTED') return 'Cooking';
  if (o.status === 'PICKED_UP') return 'On the road';
  if (o.rider_id) return 'Rider collecting';
  return o.offer_open ? 'Offer out' : 'Needs a rider';
};
/** Orders that need a person come first, then the oldest. */
const byUrgency = (a, b) => rank(a) - rank(b) || Date.parse(a.created_at) - Date.parse(b.created_at);
const rank = (o) => (o.late ? 0 : o.status === 'READY' && !o.rider_id && !o.offer_open ? 1 : 2);
const minutesOld = (o) => Math.max(0, (Date.now() - Date.parse(o.created_at)) / 60000);

/** The middle of where things are, ignoring a stray order in another town. */
function middle(places) {
  if (!places.length) return { lat: 12.9716, lng: 77.5946 };
  const median = (key) => places.map((p) => p[key]).sort((a, b) => a - b)[places.length >> 1];
  return { lat: median('lat'), lng: median('lng') };
}

async function startMap(center) {
  map = new maplibregl.Map({
    container: 'map',
    style: await mapStyle(center),
    center: [center.lng, center.lat],
    zoom: 13,
    attributionControl: { compact: true },
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-left');
  await new Promise((resolve) => map.once('load', resolve));

  const empty = points([]);
  map.addSource('trip', { type: 'geojson', data: empty });
  map.addSource('kitchens', { type: 'geojson', data: empty });
  map.addSource('riders', { type: 'geojson', data: empty });
  map.addLayer({
    id: 'trip',
    type: 'line',
    source: 'trip',
    paint: { 'line-color': '#16201a', 'line-width': 2, 'line-dasharray': [2, 2] },
  });
  map.addLayer({
    id: 'kitchens',
    type: 'circle',
    source: 'kitchens',
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['get', 'count'], 1, 7, 20, 16],
      'circle-color': ['case', ['get', 'late'], '#d5301d', '#e0a100'],
      'circle-stroke-color': '#fbfcf8',
      'circle-stroke-width': 2,
    },
  });
  map.addLayer({
    id: 'riders',
    type: 'circle',
    source: 'riders',
    paint: {
      'circle-radius': 5,
      // Hollow riders are free. Solid ones are carrying.
      'circle-color': ['case', ['get', 'busy'], '#16201a', '#fbfcf8'],
      'circle-stroke-color': ['case', ['get', 'busy'], '#fbfcf8', '#1e6a44'],
      'circle-stroke-width': ['case', ['get', 'busy'], 1.5, 2.5],
    },
  });
}

let busy = new Set();
const glider = createGlider((placed) => {
  map
    ?.getSource('riders')
    ?.setData(points(placed.map(([id, [lng, lat]]) => point(lng, lat, { busy: busy.has(id) }))));
});

function drawDockets(orders) {
  const rail = $('rail');
  const live = new Set(orders.map((o) => o.id));
  for (const [id, node] of dockets) {
    if (live.has(id)) continue;
    node.parentElement.remove();
    dockets.delete(id);
  }
  for (const o of orders) {
    let node = dockets.get(o.id);
    if (!node) {
      node = el(
        'button',
        { className: 'docket', type: 'button', onclick: () => select(o.id) },
        el('span', { className: 'code', textContent: shortCode(o.id) }),
        el('span', { className: 'age' }),
        el('span', { className: 'stage' }),
      );
      dockets.set(o.id, node);
      rail.append(el('li', {}, node));
    }
    // Touch the page only where something changed. Most dockets are the same as two seconds ago.
    const age = Math.floor(minutesOld(o));
    const mark = o.late ? 'late' : o.offer_open ? 'offer' : 'none';
    const face = `${age}|${stageOf(o)}|${mark}`;
    if (node.dataset.face !== face) {
      node.dataset.face = face;
      node.dataset.mark = mark;
      node.style.setProperty('--wait', String(Math.min(age, 40)));
      node.querySelector('.age').replaceChildren(String(age), el('small', { textContent: ' min' }));
      node.querySelector('.stage').textContent = o.late ? WHY[o.delay_reason] : stageOf(o);
    }
    node.setAttribute('aria-pressed', String(o.id === selected));
  }
  orders.forEach((o, i) => {
    const li = dockets.get(o.id).parentElement;
    if (rail.children[i] !== li) rail.insertBefore(li, rail.children[i]);
  });
  $('quiet').hidden = orders.length > 0;
}

function drawKitchens(orders) {
  const groups = new Map();
  for (const o of orders) {
    if (o.status !== 'READY' || o.rider_id) continue;
    const g = groups.get(o.restaurant_id) ?? { ...o.pickup, count: 0, late: false };
    g.count++;
    g.late ||= o.late;
    groups.set(o.restaurant_id, g);
  }
  map.getSource('kitchens')?.setData(points([...groups.values()].map((g) => point(g.lng, g.lat, g))));
}

function drawState({ orders, load }) {
  const late = orders.filter((o) => o.late).length;
  const b = (n, className = '') => el('b', { textContent: n, className });
  const parts = [
    b(orders.length),
    ' live, ',
    b(load.waiting),
    ' waiting for a rider, ',
    b(load.free),
    ` of ${load.online} riders free`,
  ];
  if (late) parts.push(', ', b(`${late} late`, 'bad'));
  if (load.surge) parts.push('. ', b('Surge: searching wider', 'bad'));
  $('state').replaceChildren(...parts);
}

async function drawDetail() {
  const id = selected;
  const panel = $('detail');
  if (!id) {
    panel.hidden = true;
    map.getSource('trip')?.setData(points([]));
    return;
  }
  const o = await api(`/api/orders/${id}`);
  if (id !== selected) return;
  const summary = board.orders.find((x) => x.id === id);
  const row = (name, value) => [el('dt', { textContent: name }), el('dd', { textContent: value })];
  const close = el('button', { type: 'button', textContent: 'Close', onclick: () => select(null) });
  panel.replaceChildren(
    el('header', {}, el('h2', { textContent: shortCode(id) }), close),
    el('p', {
      className: 'why',
      textContent: summary ? `${stageOf(summary)}. ${WHY[summary.delay_reason]}.` : STEP[o.status],
    }),
    el(
      'dl',
      {},
      ...row('Total', `₹${o.total}`),
      ...o.items.flatMap((i) => row(`${i.quantity} ×`, i.name)),
      ...(o.promised_at ? row('Promised by', clock(o.promised_at)) : []),
      ...(o.eta_at ? row('Expected', clock(o.eta_at)) : []),
    ),
    el(
      'ol',
      { className: 'steps' },
      ...o.timeline.map((t) =>
        el('li', {}, STEP[t.event] ?? t.event, el('time', { textContent: clock(t.at) })),
      ),
    ),
    el('a', { href: `/track.html#${id}`, target: '_blank', textContent: 'See what the customer sees' }),
  );
  panel.hidden = false;

  const line = [];
  if (o.rider_location) line.push([o.rider_location.lng, o.rider_location.lat]);
  if (o.status !== 'PICKED_UP') line.push([o.pickup.lng, o.pickup.lat]);
  line.push([o.dropoff.lng, o.dropoff.lat]);
  const trip = { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: line } };
  map.getSource('trip')?.setData(trip);
}

function select(id) {
  selected = id === selected ? null : id;
  drawDockets(board.orders);
  drawDetail().catch(showProblem);
  const o = board.orders.find((x) => x.id === selected);
  if (o) map.easeTo({ center: [o.pickup.lng, o.pickup.lat], duration: 500 });
}

const showProblem = (err) => {
  $('state').replaceChildren(el('b', { className: 'bad', textContent: `Not updating: ${err.message}` }));
};

async function refresh() {
  if (document.hidden) return;
  try {
    board = await api('/api/ops/board');
  } catch (err) {
    if (err.status === 401) {
      session.token = null;
      location.reload();
    }
    showProblem(err.status ? err : new Error('no connection, trying again'));
    return;
  }
  board.orders.sort(byUrgency);
  if (!map) {
    await startMap(middle([...board.riders, ...board.orders.map((o) => o.pickup)]));
  }
  busy = new Set(board.orders.map((o) => o.rider_id).filter(Boolean));
  glider.update(board.riders);
  drawDockets(board.orders);
  drawKitchens(board.orders);
  drawState(board);
  if (selected) await drawDetail().catch(showProblem);
}

if (!session.token) await signIn($('gate'), 'admin');
$('room').hidden = false;
document.addEventListener('visibilitychange', refresh);
addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && selected) select(null);
});
// Waits for each answer before asking again, so a slow server is never asked twice at once.
for (;;) {
  await refresh();
  await new Promise((r) => setTimeout(r, 2000));
}
