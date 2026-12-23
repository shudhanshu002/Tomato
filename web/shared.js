const KEY = 'tomato.token';

export const session = {
  get token() {
    return sessionStorage.getItem(KEY);
  },
  set token(value) {
    if (value) sessionStorage.setItem(KEY, value);
    else sessionStorage.removeItem(KEY);
  },
};

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(path, options = {}) {
  const res = await fetch(path, {
    method: options.body ? 'POST' : (options.method ?? 'GET'),
    headers: {
      ...(session.token ? { authorization: `Bearer ${session.token}` } : {}),
      ...(options.body ? { 'content-type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body?.error?.message ?? `The server answered ${res.status}`);
  return body;
}

/** Shows the sign-in form until it works, then resolves with who signed in. */
export function signIn(gate, allowed) {
  gate.hidden = false;
  const form = gate.querySelector('form');
  const problem = gate.querySelector('.problem');
  form.querySelector('input').focus();
  return new Promise((resolve) => {
    form.onsubmit = async (event) => {
      event.preventDefault();
      problem.textContent = '';
      try {
        const user = await api('/api/auth/login', { body: Object.fromEntries(new FormData(form)) });
        if (allowed && user.role !== allowed) {
          problem.textContent = `This screen is for ${allowed}s.`;
          return;
        }
        session.token = user.token;
        gate.hidden = true;
        resolve(user);
      } catch (err) {
        problem.textContent = err.message;
      }
    };
  });
}

/** Short enough to shout across a kitchen. */
export const shortCode = (id) => id.slice(-4).toUpperCase();

const STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';

/** If the street tiles cannot load, a plain one-kilometre grid still shows who is where. */
function plainStyle({ lat, lng }) {
  const lines = [];
  const dy = 1 / 111.32;
  const dx = dy / Math.cos((lat * Math.PI) / 180);
  for (let i = -30; i <= 30; i++) {
    lines.push([
      [lng + i * dx, lat - 30 * dy],
      [lng + i * dx, lat + 30 * dy],
    ]);
    lines.push([
      [lng - 30 * dx, lat + i * dy],
      [lng + 30 * dx, lat + i * dy],
    ]);
  }
  return {
    version: 8,
    sources: {
      grid: { type: 'geojson', data: { type: 'MultiLineString', coordinates: lines } },
    },
    layers: [
      { id: 'field', type: 'background', paint: { 'background-color': '#edf0eb' } },
      { id: 'grid', type: 'line', source: 'grid', paint: { 'line-color': '#d3dad1', 'line-width': 1 } },
    ],
  };
}

export async function mapStyle(center) {
  try {
    const res = await fetch(STYLE_URL, { signal: AbortSignal.timeout(4000) });
    if (res.ok) return await res.json();
  } catch {
    // offline, blocked, or slow: fall through
  }
  return plainStyle(center);
}

const still = matchMedia('(prefers-reduced-motion: reduce)');

/**
 * Pings arrive every few seconds. Points slide from where they are drawn to where they now are,
 * and the loop sleeps when nothing is moving or the tab is hidden.
 */
export function createGlider(draw, glideMs = 4500) {
  const points = new Map();
  let frame = 0;
  let drawnAt = 0;

  const at = (p, now) => {
    const k = Math.min(1, (now - p.start) / glideMs);
    return [p.from[0] + (p.to[0] - p.from[0]) * k, p.from[1] + (p.to[1] - p.from[1]) * k];
  };

  function tick(now) {
    frame = 0;
    let moving = false;
    // 30 frames a second looks the same at this speed and costs half as much.
    if (now - drawnAt > 32) {
      drawnAt = now;
      const placed = [];
      for (const [id, p] of points) placed.push([id, at(p, now)]);
      draw(placed);
    }
    for (const p of points.values()) if (now - p.start < glideMs + 50) moving = true;
    if (moving) frame = requestAnimationFrame(tick);
  }

  return {
    update(list) {
      const now = performance.now();
      const present = new Set();
      for (const { id, lng, lat } of list) {
        present.add(id);
        const p = points.get(id);
        if (p && p.to[0] === lng && p.to[1] === lat) continue;
        const from = p && !still.matches ? at(p, now) : [lng, lat];
        points.set(id, { from, to: [lng, lat], start: now });
      }
      for (const id of points.keys()) if (!present.has(id)) points.delete(id);
      drawnAt = 0;
      if (!frame) frame = requestAnimationFrame(tick);
    },
    get: (id) => points.get(id)?.to,
  };
}
