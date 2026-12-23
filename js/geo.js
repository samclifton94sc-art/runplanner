// Points are [lat, lon]; distances are metres.
const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

export function distance(a, b) {
  const h = Math.sin(rad(b[0] - a[0]) / 2) ** 2
    + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function destination(p, bearing, metres) {
  const d = metres / R, t = rad(bearing), la = rad(p[0]);
  const lat = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(t));
  const lon = rad(p[1]) + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(la),
    Math.cos(d) - Math.sin(la) * Math.sin(lat));
  return [deg(lat), ((deg(lon) + 540) % 360) - 180];
}

/** Running distance at each point. */
export function cumulative(coords) {
  const out = [0];
  for (let i = 1; i < coords.length; i++) out.push(out[i - 1] + distance(coords[i - 1], coords[i]));
  return out;
}

/** Points every `step` metres along a line, endpoints included. */
export function resample(coords, step) {
  if (coords.length < 2) return coords.slice();
  const out = [coords[0]];
  let need = step;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1], b = coords[i], len = distance(a, b);
    let at = need;
    for (; at < len; at += step) {
      const t = at / len;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
    need = at - len;
  }
  out.push(coords[coords.length - 1]);
  return out;
}

export function decodePolyline(str, precision = 6) {
  const f = 10 ** precision, out = [];
  let i = 0, lat = 0, lon = 0;
  const next = () => {
    let shift = 0, v = 0, b;
    do { b = str.charCodeAt(i++) - 63; v |= (b & 31) << shift; shift += 5; } while (b >= 32);
    return v & 1 ? ~(v >> 1) : v >> 1;
  };
  while (i < str.length) { lat += next(); lon += next(); out.push([lat / f, lon / f]); }
  return out;
}

export function encodePolyline(coords, precision = 5) {
  const f = 10 ** precision;
  let out = '', pa = 0, po = 0;
  const put = (d) => {
    let v = d < 0 ? ~(d << 1) : d << 1;
    while (v >= 32) { out += String.fromCharCode((32 | (v & 31)) + 63); v >>= 5; }
    out += String.fromCharCode(v + 63);
  };
  for (const [a, o] of coords) {
    const la = Math.round(a * f), lo = Math.round(o * f);
    put(la - pa); put(lo - po); pa = la; po = lo;
  }
  return out;
}

/** Linear interpolation in a profile of { d, e } sorted by d. */
export function elevationAt(profile, d) {
  if (!profile.length) return null;
  let lo = 0, hi = profile.length - 1;
  if (d <= profile[0].d) return profile[0].e;
  if (d >= profile[hi].d) return profile[hi].e;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (profile[m].d <= d) lo = m; else hi = m; }
  const a = profile[lo], b = profile[hi];
  return b.d === a.d ? b.e : a.e + ((b.e - a.e) * (d - a.d)) / (b.d - a.d);
}

/** Moving average. Satellite heights pick up buildings and bridges, which would inflate climb. */
export function smooth(profile, reach = 100) {
  let lo = 0, hi = 0, sum = 0;
  return profile.map(({ d }) => {
    while (hi < profile.length && profile[hi].d <= d + reach) sum += profile[hi++].e;
    while (profile[lo].d < d - reach) sum -= profile[lo++].e;
    return { d, e: sum / (hi - lo) };
  });
}

/** Climb and descent, ignoring wiggles under `threshold` metres of elevation. */
export function climb(profile, threshold = 3) {
  let gain = 0, loss = 0;
  if (!profile.length) return { gain, loss };
  let ref = profile[0].e;
  let peak = ref, dir = 0;
  for (const { e } of profile) {
    if (dir >= 0 && e > peak) { peak = e; if (peak - ref >= threshold) dir = 1; }
    if (dir <= 0 && e < peak) { peak = e; if (ref - peak >= threshold) dir = -1; }
    if (dir === 1 && peak - e >= threshold) { gain += peak - ref; ref = peak; peak = e; dir = -1; }
    else if (dir === -1 && e - peak >= threshold) { loss += ref - peak; ref = peak; peak = e; dir = 1; }
  }
  if (dir === 1) gain += peak - ref;
  if (dir === -1) loss += ref - peak;
  return { gain, loss };
}

/** Set of ~30 m grid cells, for asking "has this ground been covered?" */
export class Coverage {
  static CELL = 30;
  constructor() { this.cells = new Set(); }
  static index([lat, lon]) {
    const row = Math.floor((lat * 111195) / Coverage.CELL);
    // Longitude scale is fixed per row so that equal places share a cell.
    return [row, Coverage.col(row, lon)];
  }
  static col(row, lon) {
    const band = Math.round((row * Coverage.CELL) / 111195);
    return Math.floor((lon * 111195 * Math.cos(rad(band))) / Coverage.CELL);
  }
  add(coords) {
    for (const p of resample(coords, 15)) this.cells.add(Coverage.index(p).join());
  }
  has(p) {
    const row = Coverage.index(p)[0];
    for (let r = row - 1; r <= row + 1; r++) {
      const c = Coverage.col(r, p[1]);
      for (let k = c - 1; k <= c + 1; k++) if (this.cells.has(`${r},${k}`)) return true;
    }
    return false;
  }
  /** Share (0-1) of a line that lies on covered ground. */
  share(coords) {
    if (!this.cells.size) return 0;
    const pts = resample(coords, 30);
    return pts.filter((p) => this.has(p)).length / pts.length;
  }
}

/** Share (0-1) of a route that runs over the same street segments twice. */
export function repeatedShare(coords) {
  const seen = new Map();
  let total = 0, repeated = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1].map((x) => x.toFixed(5)).join(), b = coords[i].map((x) => x.toFixed(5)).join();
    if (a === b) continue;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`, len = distance(coords[i - 1], coords[i]);
    total += len;
    if (seen.has(key)) repeated += len; else seen.set(key, 1);
  }
  return total ? repeated / total : 0;
}
