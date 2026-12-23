import { api, createGlider, mapStyle, session, signIn } from '/shared.js';
import * as maplibregl from '/vendor/maplibre/maplibre-gl.mjs';
import { clock, STEP } from '/words.js';

const $ = (id) => document.getElementById(id);
const orderId = location.hash.slice(1);

let now = null;
let steps = [];
let map = null;
let riderPin = null;

const pin = (kind) => Object.assign(document.createElement('div'), { className: `pin ${kind}` });

const glider = createGlider((placed) => {
  if (placed[0]) riderPin?.setLngLat(placed[0][1]);
});

function headline() {
  if (now.status === 'DELIVERED') return 'Delivered';
  if (now.status === 'CANCELLED') return 'Cancelled';
  if (now.payment_status === 'PENDING') return 'Waiting for payment';
  const minutes = Math.round((Date.parse(now.eta_at) - Date.now()) / 60000);
  if (minutes < 1) return 'Arriving now';
  return `Arriving in ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

function sentence() {
  switch (now.status) {
    case 'PLACED':
      return now.payment_status === 'PENDING'
        ? 'The restaurant starts as soon as your payment is confirmed.'
        : 'Paid. The restaurant is about to confirm.';
    case 'ACCEPTED':
      return 'The kitchen is cooking your food.';
    case 'READY':
      return now.rider_id
        ? 'Your food is ready and a rider is on the way to collect it.'
        : 'Your food is ready. We are finding you a rider.';
    case 'PICKED_UP':
      return 'Your rider has your food.';
    case 'DELIVERED':
      return 'Enjoy your meal.';
    case 'CANCELLED':
      return now.payment_status === 'REFUND_DUE' ? 'You will get your money back.' : 'You were not charged.';
  }
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function draw() {
  if (!now) return;
  const title = headline();
  setText($('headline'), title);
  setText($('sentence'), sentence());
  $('cancel').hidden = now.status !== 'PLACED' && now.status !== 'ACCEPTED';
  document.title = `${title} · Tomato`;
}

function drawSteps() {
  $('steps').replaceChildren(
    ...steps.map((s) => {
      const li = document.createElement('li');
      const time = Object.assign(document.createElement('time'), { textContent: clock(s.at) });
      li.append(time, STEP[s.event] ?? s.event);
      return li;
    }),
  );
}

async function showMap(order) {
  const box = new maplibregl.LngLatBounds()
    .extend([order.pickup.lng, order.pickup.lat])
    .extend([order.dropoff.lng, order.dropoff.lat]);
  map = new maplibregl.Map({
    container: 'map',
    style: await mapStyle(order.pickup),
    bounds: box,
    fitBoundsOptions: { padding: 70 },
    attributionControl: { compact: true },
  });
  map.on('resize', () => map.fitBounds(box, { padding: 70, duration: 0 }));
  const label = (text) => new maplibregl.Popup({ closeButton: false, offset: 14 }).setText(text);
  const mark = (p, text) =>
    new maplibregl.Marker({ element: pin('') }).setLngLat([p.lng, p.lat]).setPopup(label(text)).addTo(map);
  mark(order.pickup, 'Restaurant');
  mark(order.dropoff, 'You');
}

function showRider(at) {
  if (!at) {
    riderPin?.remove();
    riderPin = null;
    glider.update([]);
    return;
  }
  riderPin ??= new maplibregl.Marker({ element: pin('rider') }).setLngLat([at.lng, at.lat]).addTo(map);
  glider.update([{ id: 'rider', lng: at.lng, lat: at.lat }]);
  if (!map.getBounds().contains([at.lng, at.lat])) map.easeTo({ center: [at.lng, at.lat] });
}

/** A ticket lives one minute, so every reconnect needs a new one. That is why the browser's own retry is not used. */
async function listen(attempt = 0) {
  let ticket;
  try {
    ({ ticket } = await api(`/api/orders/${orderId}/track-ticket`, { method: 'POST' }));
  } catch (err) {
    if (err.status === 401) {
      session.token = null;
      return location.reload();
    }
    if (err.status === 404) {
      setText($('headline'), 'Order not found');
      return setText($('sentence'), 'Check the link, or sign in with the account that placed it.');
    }
    return retry(attempt);
  }
  const stream = new EventSource(`/api/orders/${orderId}/track?ticket=${ticket}`);
  let count = attempt;

  const onEvent = async (event) => {
    const data = JSON.parse(event.data);
    count = 0;
    setText($('offline'), '');
    now = data;
    if (data.type === 'snapshot') {
      steps = data.timeline;
      drawSteps();
      if (!map) await showMap(data.order);
    }
    if (data.type === 'status') {
      steps.push({ event: data.event, at: data.at });
      drawSteps();
    }
    showRider(now.rider_location);
    draw();
    if (data.type === 'end') stream.close();
  };
  for (const type of ['snapshot', 'status', 'location', 'eta', 'end']) stream.addEventListener(type, onEvent);
  stream.onerror = () => {
    stream.close();
    retry(count);
  };
}

function retry(attempt) {
  setText($('offline'), 'Connection lost. Reconnecting…');
  setTimeout(() => listen(attempt + 1), Math.min(1000 * 2 ** attempt, 15000));
}

/** Asks once more in place, so a stray tap cannot throw dinner away. */
$('cancel').onclick = async () => {
  const button = $('cancel');
  if (button.dataset.sure !== 'yes') {
    button.dataset.sure = 'yes';
    button.textContent = 'Tap again to cancel the order';
    setTimeout(() => {
      button.dataset.sure = '';
      button.textContent = 'Cancel order';
    }, 4000);
    return;
  }
  button.disabled = true;
  try {
    await api(`/api/orders/${orderId}/status`, { body: { status: 'CANCELLED' } }); // the stream shows the result
  } catch (err) {
    setText($('offline'), err.message);
  } finally {
    button.disabled = false;
  }
};

if (!session.token) await signIn($('gate'));
$('order').hidden = false;
if (orderId) listen();
else setText($('headline'), 'No order in this link');
setInterval(draw, 5000);
