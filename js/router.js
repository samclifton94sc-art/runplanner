// Walking/running directions with elevation from a Valhalla server.
// The default is the FOSSGIS public server: free, no key, max 1 request per second.
import { climb, cumulative, decodePolyline, smooth } from './geo.js';

const URL_ROUTE = 'https://valhalla1.openstreetmap.de/route';
const GAP_MS = 1100;
const INTERVAL = 30;

export class RouteError extends Error {}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

let queue = Promise.resolve();
let last = 0;

/** Run requests one at a time, spaced to respect the server's limit. */
function throttled(fn, signal) {
  const run = queue.then(async () => {
    signal?.throwIfAborted();
    await pause(Math.max(0, last + GAP_MS - Date.now()));
    signal?.throwIfAborted();
    last = Date.now();
    return fn();
  });
  queue = run.catch(() => {});
  return run;
}

export function requestBody(points, hills = 0.5) {
  return {
    locations: points.map(([lat, lon]) => ({ lat, lon, type: 'break' })),
    costing: 'pedestrian',
    costing_options: {
      pedestrian: { use_hills: hills, use_ferry: 0, step_penalty: 30, driveway_factor: 10 },
    },
    directions_type: 'none',
    units: 'kilometers',
    elevation_interval: INTERVAL,
  };
}

/** Turn a Valhalla response into { coords, cum, distance, profile, gain, loss, legStarts }. */
export function parseRoute(json) {
  const coords = [], legStarts = [], raw = [];
  let base = 0;
  for (const leg of json.trip.legs) {
    const shape = decodePolyline(leg.shape, 6);
    legStarts.push(Math.max(0, coords.length - 1));
    coords.push(...(coords.length ? shape.slice(1) : shape));
    const len = cumulative(shape).at(-1), step = leg.elevation_interval || INTERVAL;
    const heights = leg.elevation || [];
    heights.forEach((e, i) => {
      if (i === 0 && raw.length) return;
      const d = base + (i === heights.length - 1 ? len : Math.min(i * step, len));
      raw.push({ d, e });
    });
    base += len;
  }
  const profile = smooth(raw);
  const { gain, loss } = climb(profile);
  return { coords, cum: cumulative(coords), distance: base, profile, gain, loss, legStarts };
}

export async function route(points, { hills, signal } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await throttled(() => fetch(URL_ROUTE, {
        method: 'POST', body: JSON.stringify(requestBody(points, hills)), signal,
      }), signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new RouteError('Could not reach the routing server. Check your connection and try again.');
    }
    if ((res.status === 429 || res.status >= 502) && attempt < 2) { await pause(2500 * (attempt + 1)); continue; }
    const json = await res.json().catch(() => null);
    if (res.ok && json?.trip) return parseRoute(json);
    if (res.status === 429) throw new RouteError('The routing server is busy. Wait a minute and try again.');
    const err = new RouteError(res.status === 400
      ? 'No runnable route found between those points. Try moving one closer to a road or path.'
      : `The routing server returned an error (${res.status}).`);
    err.noRoute = res.status === 400;
    throw err;
  }
}

/** Place search (OpenStreetMap Nominatim). Call only on an explicit search. */
export async function findPlaces(text) {
  const q = new URLSearchParams({ q: text, format: 'jsonv2', limit: '5' });
  const res = await fetch(`https://nominatim.openstreetmap.org/search?${q}`);
  if (!res.ok) throw new Error('Search is unavailable right now.');
  return (await res.json()).map((r) => ({ name: r.display_name, point: [Number(r.lat), Number(r.lon)] }));
}
