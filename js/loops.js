// Loop generator: put waypoints on a circle through the start, route through them,
// then resize the circle until the routed distance matches the target.
import { destination, distance, repeatedShare } from './geo.js';

/** How willing the router is to use hills, for each terrain choice. */
export const HILLS = { flat: 0, any: 0.5, hilly: 1 };

const same = (a, b) => distance(a, b) < 2;

export function circlePoints(start, bearing, circumference, clockwise = true) {
  const r = circumference / (2 * Math.PI);
  const centre = destination(start, bearing, r);
  const turn = clockwise ? 90 : -90;
  return [1, 2, 3].map((k) => destination(centre, bearing + 180 + k * turn, r));
}

/**
 * Waypoints often land in dead ends, giving an out-and-back spur.
 * Move each waypoint back to where its spur leaves the loop.
 */
export function trimSpurs(result, points) {
  let saved = 0;
  const moved = points.slice();
  for (let w = 1; w < points.length - 1; w++) {
    const at = result.legStarts[w];
    const lo = result.legStarts[w - 1], hi = result.legStarts[w + 1] ?? result.coords.length - 1;
    let k = 0;
    while (at - k - 1 > lo && at + k + 1 < hi && same(result.coords[at - k - 1], result.coords[at + k + 1])) k++;
    if (k) {
      moved[w] = result.coords[at - k];
      saved += result.cum[at + k] - result.cum[at - k];
    }
  }
  return { points: moved, saved };
}

export async function makeLoop(route, start, target, { bearing, clockwise, hills, signal, tries = 4, tolerance = 0.05 }) {
  let size = target * 0.78; // streets are usually ~1.3x longer than the circle
  let best = null;
  const off = (r) => Math.abs(r.distance - target);
  for (let i = 0; i < tries; i++) {
    const raw = [start, ...circlePoints(start, bearing, size, clockwise), start];
    let result;
    try {
      result = await route(raw, { hills, signal });
    } catch (e) {
      if (signal?.aborted || !best) throw e;
      break; // keep the loop we already have
    }
    const { points, saved } = trimSpurs(result, raw);
    const length = result.distance - saved;
    if (!(length > 0)) break;
    const guess = { distance: length, result, raw, points, saved };
    if (!best || off(guess) < off(best)) best = guess;
    if (off(best) <= target * tolerance) break;
    size *= Math.min(2, Math.max(0.4, target / length));
  }
  if (!best) return null;
  let { result, points } = best;
  if (best.saved > 20) {
    try {
      result = await route(points, { hills, signal });
    } catch (e) {
      if (signal?.aborted) throw e;
      points = best.raw;
    }
  }
  return { ...result, points: points.slice(0, -1), repeated: repeatedShare(result.coords) };
}

/** Lower is better. `hilliness`: 'flat' | 'any' | 'hilly'. */
export function score(loop, target, { hilliness, preferNew }) {
  const perKm = loop.gain / (loop.distance / 1000);
  let s = 4 * Math.max(0, Math.abs(loop.distance - target) / target - 0.03) + 1.5 * loop.repeated;
  if (hilliness === 'flat') s += perKm / 20;
  if (hilliness === 'hilly') s -= Math.min(perKm, 40) / 20;
  if (preferNew) s += loop.familiar || 0;
  return s;
}

/** Make several loops in different directions, reporting each as it is found. */
export async function generate(route, start, target, opts) {
  const { count = 4, offset = Math.random() * 360, onLoop, signal } = opts;
  const hills = HILLS[opts.hilliness];
  const loops = [];
  let failure = null;
  for (let i = 0; i < count; i++) {
    try {
      const loop = await makeLoop(route, start, target, {
        bearing: offset + (i * 360) / count, clockwise: i % 2 === 0, hills, signal,
      });
      // Water or missing paths can make a direction unusable; drop wildly wrong loops.
      if (!loop || Math.abs(loop.distance - target) > target * 0.3) continue;
      loop.hilliness = opts.hilliness;
      loop.familiar = opts.coverage?.share(loop.coords) ?? 0;
      loop.score = score(loop, target, opts);
      loops.push(loop);
      loops.sort((a, b) => a.score - b.score);
      onLoop?.(loops.slice(), i + 1);
    } catch (e) {
      if (signal?.aborted || !e.noRoute) { if (!loops.length || signal?.aborted) throw e; break; }
      failure = e;
    }
  }
  if (!loops.length && failure) throw failure;
  return loops;
}
