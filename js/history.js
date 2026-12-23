// Reads past runs from a Strava export zip, or loose GPX/TCX/FIT files.
// Everything happens in the browser; nothing is uploaded.
import { gunzipSync, unzipSync } from '../vendor/fflate/browser.js';
import { cumulative, encodePolyline, resample } from './geo.js';

const isRun = (type) => /run/i.test(type) && !/virtual/i.test(type); // virtual runs have made-up GPS
const text = (bytes) => new TextDecoder().decode(bytes);

export function parseGpx(xml) {
  const coords = [];
  for (const [tag] of xml.matchAll(/<trkpt\b[^>]*>/g)) {
    const lat = /\blat=["']([^"']+)/.exec(tag), lon = /\blon=["']([^"']+)/.exec(tag);
    if (lat && lon) coords.push([Number(lat[1]), Number(lon[1])]);
  }
  const type = /<trk>[\s\S]*?<type>([^<]*)<\/type>/.exec(xml)?.[1]?.trim();
  const sport = !type ? null : isRun(type) || type === '9' ? 'run' : 'other';
  return { coords, sport, time: Date.parse(/<time>([^<]+)/.exec(xml)?.[1]) || null };
}

export function parseTcx(xml) {
  const coords = [...xml.matchAll(/<LatitudeDegrees>([^<]+)<\/LatitudeDegrees>\s*<LongitudeDegrees>([^<]+)/g)]
    .map((m) => [Number(m[1]), Number(m[2])]);
  const sport = /<Activity\s+Sport="([^"]*)"/.exec(xml)?.[1];
  return {
    coords, sport: !sport ? null : isRun(sport) ? 'run' : 'other',
    time: Date.parse(/<Id>([^<]+)/.exec(xml)?.[1]) || null,
  };
}

/** Just enough of the FIT format: positions, sport and start time. */
export function parseFit(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = v.getUint8(0);
  const end = Math.min(p + v.getUint32(4, true), bytes.length);
  if (text(bytes.subarray(8, 12)) !== '.FIT') throw new Error('Not a FIT file');
  const defs = {}, coords = [];
  let sport = null, time = null;
  while (p < end) {
    const head = v.getUint8(p++);
    const compressed = head & 0x80;
    const local = compressed ? (head >> 5) & 3 : head & 15;
    if (!compressed && head & 0x40) {
      const little = v.getUint8(p + 1) === 0, global = v.getUint16(p + 2, little), n = v.getUint8(p + 4);
      p += 5;
      const fields = [];
      let size = 0;
      for (let i = 0; i < n; i++, p += 3) {
        fields.push({ id: v.getUint8(p), at: size });
        size += v.getUint8(p + 1);
      }
      if (head & 0x20) for (let k = v.getUint8(p++); k > 0; k--, p += 3) size += v.getUint8(p + 1);
      defs[local] = { little, global, fields, size };
      continue;
    }
    const def = defs[local];
    if (!def || p + def.size > end) break;
    const at = (id) => { const f = def.fields.find((x) => x.id === id); return f ? p + f.at : -1; };
    if (def.global === 20) {
      const a = at(0), o = at(1), t = at(253);
      if (a >= 0 && o >= 0) {
        const lat = v.getInt32(a, def.little), lon = v.getInt32(o, def.little);
        if (lat !== 0x7fffffff && lon !== 0x7fffffff) coords.push([lat, lon].map((x) => (x * 180) / 2 ** 31));
      }
      if (time == null && t >= 0) time = (v.getUint32(t, def.little) + 631065600) * 1000;
    } else if (def.global === 18 || def.global === 12) {
      const s = at(def.global === 18 ? 5 : 0);
      if (s >= 0) sport = v.getUint8(s) === 1 ? 'run' : 'other';
    }
    p += def.size;
  }
  return { coords, sport, time };
}

export function parseCsv(str) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (str[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** Map of filename -> { type, time } from Strava's activities.csv. */
export function readIndex(csv) {
  const [head = [], ...rows] = parseCsv(csv.replace(/^\uFEFF/, ''));
  const col = (name) => head.indexOf(name);
  const file = col('Filename'), type = col('Activity Type'), date = col('Activity Date');
  const index = new Map();
  if (file < 0 || type < 0) return index; // non-English export: rely on each file's own sport
  for (const r of rows) {
    if (r[file]) index.set(r[file], { type: r[type], time: Date.parse(`${r[date]} UTC`) || null });
  }
  return index;
}

const TRACK = /\.(gpx|tcx|fit)(\.gz)?$/i;

export function readTrack(name, bytes, meta) {
  const [, ext, gz] = TRACK.exec(name);
  if (gz) bytes = gunzipSync(bytes);
  const kind = ext.toLowerCase();
  const t = kind === 'fit' ? parseFit(bytes) : kind === 'gpx' ? parseGpx(text(bytes)) : parseTcx(text(bytes));
  if (meta ? !isRun(meta.type) : t.sport === 'other') return null;
  const coords = t.coords.filter(([a, o]) => Number.isFinite(a) && Number.isFinite(o) && (a || o));
  if (coords.length < 2) return null; // treadmill or no GPS
  const time = meta?.time ?? t.time, metres = Math.round(cumulative(coords).at(-1));
  if (metres < 200) return null;
  return { id: `${time}-${metres}`, time, distance: metres, line: encodePolyline(resample(coords, 20)) };
}

/** Returns { runs, failed }. `onProgress(done, total)` is called between batches. */
export async function readFiles(files, onProgress) {
  const runs = [];
  let failed = 0;
  const take = (name, bytes, meta) => {
    try { const r = readTrack(name, bytes, meta); if (r) runs.push(r); } catch { failed++; }
  };
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (TRACK.test(file.name)) { take(file.name, bytes); continue; }
    if (!/\.zip$/i.test(file.name)) { failed++; continue; }
    const names = [];
    const csv = unzipSync(bytes, {
      filter: (f) => { if (TRACK.test(f.name)) names.push(f.name); return /(^|\/)activities\.csv$/.test(f.name); },
    });
    const index = readIndex(text(Object.values(csv)[0] ?? new Uint8Array()));
    const metaFor = (n) => index.get(n) ?? index.get(n.slice(n.lastIndexOf('activities/')));
    const wanted = names.filter((n) => { const m = metaFor(n); return !m || isRun(m.type); });
    for (let i = 0; i < wanted.length; i += 25) {
      const batch = new Set(wanted.slice(i, i + 25));
      const data = unzipSync(bytes, { filter: (f) => batch.has(f.name) });
      for (const n of batch) take(n, data[n], metaFor(n));
      onProgress?.(Math.min(i + 25, wanted.length), wanted.length);
      await new Promise((r) => setTimeout(r));
    }
  }
  return { runs, failed };
}

/** Typical and longest distance over the 8 weeks up to the most recent run. */
export function suggestions(runs) {
  const dated = runs.filter((r) => r.time);
  if (!dated.length) return null;
  const latest = Math.max(...dated.map((r) => r.time));
  const d = dated.filter((r) => r.time > latest - 56 * 864e5).map((r) => r.distance).sort((a, b) => a - b);
  return { typical: d[Math.floor(d.length / 2)], longest: d.at(-1), count: d.length };
}

// --- Storage (IndexedDB) ---
function store(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('runplanner', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('runs', { keyPath: 'id' });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('runs', mode);
      const req = fn(tx.objectStore('runs'));
      tx.oncomplete = () => { open.result.close(); resolve(req?.result); };
      tx.onerror = tx.onabort = () => { open.result.close(); reject(tx.error); };
    };
  });
}
export const loadRuns = () => store('readonly', (s) => s.getAll());
export const saveRuns = (runs) => store('readwrite', (s) => { runs.forEach((r) => s.put(r)); });
export const clearRuns = () => store('readwrite', (s) => s.clear());
