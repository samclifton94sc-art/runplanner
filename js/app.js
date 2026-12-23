import * as L from '../vendor/leaflet/leaflet-src.esm.js';
import { Coverage, decodePolyline, elevationAt, encodePolyline } from './geo.js';
import { findPlaces, route } from './router.js';
import { generate } from './loops.js';
import { toGpx } from './gpx.js';
import { clearRuns, loadRuns, readFiles, saveRuns, suggestions } from './history.js';

const $ = (id) => document.getElementById(id);
const MI = 1609.344;

const state = { points: [], closed: true, current: null, loops: [], undo: [], runs: [], coverage: null };
let job = null; // AbortController for the request in progress

// --- Settings and units ---
const settings = { unit: navigator.language === 'en-US' ? 'mi' : 'km', ...readSettings() };
function readSettings() {
  try { return JSON.parse(localStorage.getItem('runplanner')) || {}; } catch { return {}; }
}
function saveSettings() {
  try { localStorage.setItem('runplanner', JSON.stringify(settings)); } catch { /* storage blocked */ }
}
const perUnit = () => (settings.unit === 'mi' ? MI : 1000);
const fmtDist = (m) => `${(m / perUnit()).toFixed(1)} ${settings.unit}`;
const elev = (m) => (settings.unit === 'mi' ? m * 3.28084 : m);
const fmtElev = (m) => `${Math.round(elev(m))} ${settings.unit === 'mi' ? 'ft' : 'm'}`;

// --- Map ---
const map = L.map('map', { preferCanvas: true });
map.setView(settings.view?.c || [51.505, -0.11], settings.view?.z || 13);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, routing by <a href="https://valhalla.github.io/valhalla/">Valhalla</a> / FOSSGIS',
}).addTo(map);
map.on('moveend', () => {
  const c = map.getCenter();
  settings.view = { c: [c.lat, c.lng], z: map.getZoom() };
  saveSettings();
});
new ResizeObserver(() => map.invalidateSize()).observe($('map'));

const past = L.layerGroup().addTo(map);
const lines = L.layerGroup().addTo(map);
const pins = L.layerGroup().addTo(map);
const svg = L.svg(); // route lines need reliable hit-testing above the canvas of past runs
const cursor = L.circleMarker([0, 0], { renderer: svg, radius: 6, color: '#fff', weight: 2, fillColor: '#6a4ce2', fillOpacity: 1, interactive: false });

map.on('click', (e) => addPoint([e.latlng.lat, e.latlng.lng]));

// --- Status ---
function say(text = '', error = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}

// --- Editing ---
function edit(change, { keepLoops = false } = {}) {
  state.undo.push({ points: state.points, closed: state.closed });
  if (state.undo.length > 50) state.undo.shift();
  change();
  if (!keepLoops) state.loops = [];
  return refresh();
}

function addPoint(p) {
  edit(() => { state.points = [...state.points, p]; });
}

/** Route through the current points and redraw. */
async function refresh() {
  job?.abort();
  const me = (job = new AbortController());
  $('go').disabled = false;
  const pts = state.closed && state.points.length > 1 ? [...state.points, state.points[0]] : state.points;
  if (pts.length < 2) {
    state.current = null;
    say(pts.length ? 'Start set. Generate loops, or tap the map to add points.' : 'Tap the map or search to set a start point.');
    draw();
    return;
  }
  drawPins();
  say('Finding route…');
  try {
    const r = await route(pts, { signal: me.signal });
    if (me.signal.aborted) return;
    state.current = r;
    say('Drag a point to move it, tap it to remove it, or tap the line to add one.');
  } catch (e) {
    if (me.signal.aborted) return;
    state.current = null;
    say(e.message, true);
  }
  draw();
}

function legAt(latlng) {
  const { coords, legStarts } = state.current;
  const p = map.latLngToLayerPoint(latlng);
  let best = Infinity, at = 0;
  let a = map.latLngToLayerPoint(coords[0]);
  for (let i = 1; i < coords.length; i++) {
    const b = map.latLngToLayerPoint(coords[i]);
    const d = L.LineUtil.pointToSegmentDistance(p, a, b);
    if (d < best) { best = d; at = i - 1; }
    a = b;
  }
  let leg = 0;
  while (leg + 1 < legStarts.length && legStarts[leg + 1] <= at) leg++;
  return leg;
}

function insertOnLine(e) {
  L.DomEvent.stopPropagation(e);
  const i = legAt(e.latlng) + 1;
  edit(() => { state.points = state.points.toSpliced(i, 0, [e.latlng.lat, e.latlng.lng]); });
}

// --- Drawing ---
function draw({ fit = false } = {}) {
  lines.clearLayers();
  cursor.remove();
  const r = state.current;
  for (const loop of state.loops) {
    if (loop === r) continue;
    L.polyline(loop.coords, { color: '#555', weight: 4, opacity: 0.55, renderer: svg })
      .on('click', (e) => { L.DomEvent.stopPropagation(e); choose(loop); }).addTo(lines);
  }
  if (r) {
    L.polyline(r.coords, { color: '#fff', weight: 8, interactive: false, renderer: svg }).addTo(lines);
    L.polyline(r.coords, { color: '#6a4ce2', weight: 4, interactive: false, renderer: svg }).addTo(lines);
    L.polyline(r.coords, { opacity: 0, weight: 26, renderer: svg }).on('click', insertOnLine).addTo(lines);
    if (fit) map.fitBounds(L.latLngBounds(r.coords), { padding: [30, 30] });
  }
  drawPins();
  drawOptions();
  drawRoute();
  $('undo').disabled = !state.undo.length;
  $('reverse').disabled = state.points.length < 2;
  $('clear').disabled = !state.points.length;
  $('closed').checked = state.closed;
  writeHash();
}

function drawPins() {
  pins.clearLayers();
  state.points.forEach((p, i) => {
    const size = i ? 24 : 30;
    const icon = L.divIcon({ className: i ? 'pin' : 'pin start', html: i ? String(i) : 'S', iconSize: [size, size] });
    const name = i ? `Point ${i}` : 'Start';
    L.marker(p, { icon, draggable: true, autoPan: true, title: name, alt: name })
      .on('click', () => edit(() => { state.points = state.points.toSpliced(i, 1); }))
      .on('dragend', (e) => {
        const { lat, lng } = e.target.getLatLng();
        edit(() => { state.points = state.points.with(i, [lat, lng]); });
      })
      .addTo(pins);
  });
}

function drawOptions() {
  $('options').replaceChildren(...state.loops.map((loop) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('aria-pressed', loop === state.current);
    const bits = [`${fmtElev(loop.gain)} climb`, `${Math.round(loop.repeated * 100)}% repeated`];
    if (state.coverage) bits.push(`${Math.round((1 - loop.familiar) * 100)}% new`);
    const d = document.createElement('b');
    d.textContent = fmtDist(loop.distance);
    b.append(d, ...bits.map((t) => Object.assign(document.createElement('span'), { textContent: t })));
    b.onclick = () => choose(loop);
    return b;
  }));
}

function choose(loop) {
  job?.abort();
  $('go').disabled = false;
  if (loop !== state.current) {
    state.undo.push({ points: state.points, closed: state.closed });
    state.points = loop.points;
    state.closed = true;
    state.current = loop;
  }
  say('Drag a point to move it, tap it to remove it, or tap the line to add one.');
  draw({ fit: true });
}

function drawRoute() {
  const r = state.current;
  $('route').hidden = !r;
  if (!r) return;
  const stats = [['Distance', fmtDist(r.distance)], ['Climb (est.)', r.profile.length ? fmtElev(r.gain) : 'n/a']];
  if (state.coverage) stats.push(['New ground', `${Math.round((1 - state.coverage.share(r.coords)) * 100)}%`]);
  $('stats').replaceChildren(...stats.map(([k, v]) => {
    const div = document.createElement('div');
    div.append(Object.assign(document.createElement('dt'), { textContent: k }),
      Object.assign(document.createElement('dd'), { textContent: v }));
    return div;
  }));
  drawProfile(r);
}

function drawProfile(r) {
  const box = $('profile');
  box.replaceChildren();
  box.onpointermove = box.onpointerdown = box.onpointerleave = null;
  if (r.profile.length < 2) return;
  const W = box.clientWidth || 338, H = 120, left = 34, right = W - 4, top = 14, bottom = H - 18;
  const es = r.profile.map((p) => p.e);
  let lo = Math.min(...es), hi = Math.max(...es);
  // Keep flat routes looking flat: always show at least 40 m of range.
  const pad = Math.max(0, 40 - (hi - lo)) / 2;
  lo -= pad; hi += pad;
  const x = (d) => left + (d / r.distance) * (right - left);
  const y = (e) => bottom - ((e - lo) / (hi - lo)) * (bottom - top);
  const curve = r.profile.map((p, i) => `${i ? 'L' : 'M'}${x(p.d).toFixed(1)} ${y(p.e).toFixed(1)}`).join('');
  const levels = [lo, (lo + hi) / 2, hi];
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Elevation profile: ${fmtElev(Math.min(...es))} to ${fmtElev(Math.max(...es))}, ${fmtElev(r.gain)} climb">
    ${levels.map((e) => `<line class="grid" x1="${left}" x2="${right}" y1="${y(e)}" y2="${y(e)}"/><text x="${left - 6}" y="${y(e) + 4}" text-anchor="end">${Math.round(elev(e))}</text>`).join('')}
    <text x="${left}" y="${H - 3}">0</text><text x="${right}" y="${H - 3}" text-anchor="end">${fmtDist(r.distance)}</text>
    <path class="area" d="${curve}L${right} ${bottom}L${left} ${bottom}Z"/><path class="curve" d="${curve}"/>
    <g class="hover" visibility="hidden"><line class="cross" y1="${top}" y2="${bottom}"/><circle class="dot" r="5"/></g></svg>
    <div id="tip" hidden></div>`;
  const hover = box.querySelector('.hover'), tip = $('tip');
  box.onpointermove = box.onpointerdown = (ev) => {
    const px = Math.min(right, Math.max(left, ev.clientX - box.getBoundingClientRect().left));
    const d = ((px - left) / (right - left)) * r.distance, e = elevationAt(r.profile, d);
    hover.setAttribute('visibility', 'visible');
    hover.children[0].setAttribute('x1', px); hover.children[0].setAttribute('x2', px);
    hover.children[1].setAttribute('cx', px); hover.children[1].setAttribute('cy', y(e));
    tip.hidden = false;
    tip.textContent = `${fmtDist(d)}, ${fmtElev(e)}`;
    tip.style.left = `${Math.min(W - 60, Math.max(60, px))}px`;
    let i = r.cum.findIndex((c) => c >= d);
    if (i < 1) i = i < 0 ? r.cum.length - 1 : 1;
    const t = (d - r.cum[i - 1]) / (r.cum[i] - r.cum[i - 1] || 1);
    const a = r.coords[i - 1], b = r.coords[i];
    cursor.setLatLng([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]).addTo(map).bringToFront();
  };
  box.onpointerleave = () => { hover.setAttribute('visibility', 'hidden'); tip.hidden = true; cursor.remove(); };
}

// --- URL: the route lives in the hash, so links and reloads restore it ---
function writeHash() {
  const hash = state.points.length ? `#${state.closed ? 'loop' : 'line'}=${encodeURIComponent(encodePolyline(state.points))}` : '';
  history.replaceState(null, '', location.pathname + location.search + hash);
}
function readHash() {
  const m = /^#(loop|line)=(.+)$/.exec(location.hash);
  if (!m) return false;
  try {
    const pts = decodePolyline(decodeURIComponent(m[2]), 5);
    if (!pts.length || pts.length > 50 || !pts.every(([a, o]) => Math.abs(a) <= 90 && Math.abs(o) <= 180)) return false;
    state.points = pts;
    state.closed = m[1] === 'loop';
    return true;
  } catch { return false; }
}

// --- Controls ---
function setStart(p) {
  map.setView(p, Math.max(map.getZoom(), 14));
  edit(() => { state.points = [p]; });
}

$('search').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('q').value.trim();
  if (!text) return;
  try {
    const found = await findPlaces(text);
    if (!found.length) say('No places found. Try a fuller address.', true);
    $('places').hidden = !found.length;
    $('places').replaceChildren(...found.map((f) => {
      const li = document.createElement('li'), b = document.createElement('button');
      b.type = 'button';
      b.textContent = f.name;
      b.onclick = () => { $('places').hidden = true; setStart(f.point); };
      li.append(b);
      return li;
    }));
  } catch { say('Search is unavailable. You can still tap the map to set a start.', true); }
};

$('locate').onclick = () => {
  if (!navigator.geolocation) { say('This browser cannot share your location.', true); return; }
  say('Finding your location…');
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => setStart([coords.latitude, coords.longitude]),
    () => say('Could not get your location. Allow location access, or tap the map.', true),
    { enableHighAccuracy: true, timeout: 15000 },
  );
};

$('gen').onsubmit = async (e) => {
  e.preventDefault();
  if (!state.points.length) { say('Set a start point first: tap the map or search.', true); return; }
  const target = Number($('dist').value) * perUnit();
  settings.metres = target;
  saveSettings();
  job?.abort();
  const me = (job = new AbortController());
  const start = state.points[0];
  $('go').disabled = true;
  say('Finding loops, about 15 seconds…');
  let picked = null;
  try {
    const loops = await generate(route, start, target, {
      hilliness: $('hills').value,
      preferNew: Boolean(state.coverage) && $('preferNew').checked,
      coverage: state.coverage,
      signal: me.signal,
      onLoop: (list) => {
        if (!picked) state.undo.push({ points: state.points, closed: state.closed });
        const fit = picked !== list[0];
        picked = list[0];
        state.loops = list;
        Object.assign(state, { points: picked.points, closed: true, current: picked });
        draw({ fit });
      },
    });
    if (me.signal.aborted) return;
    if (!loops.length) say('No loop close to that distance from here. Try another distance or start point.', true);
    else say(`${loops.length} ${loops.length === 1 ? 'loop' : 'loops'}, best match first. Generate again for different ones.`);
  } catch (err) {
    if (!me.signal.aborted) say(err.message, true);
  } finally {
    if (job === me) $('go').disabled = false;
  }
};

$('unit').onchange = () => {
  const metres = Number($('dist').value) * perUnit();
  settings.unit = $('unit').value;
  setDistance(metres);
  saveSettings();
  drawChips();
  drawOptions();
  drawRoute();
};
const setDistance = (m) => { $('dist').value = (m / perUnit()).toFixed(1); };

$('undo').onclick = () => {
  Object.assign(state, state.undo.pop(), { loops: [] });
  refresh();
};
$('reverse').onclick = () => edit(() => {
  const [s, ...rest] = state.points;
  state.points = state.closed ? [s, ...rest.reverse()] : [s, ...rest].reverse();
});
$('clear').onclick = () => edit(() => { state.points = []; });
$('closed').onchange = () => edit(() => { state.closed = $('closed').checked; });

$('gpx').onclick = async () => {
  const name = `Run ${fmtDist(state.current.distance)}`;
  const file = new File([toGpx(state.current, name)], `${name.replaceAll(' ', '-').toLowerCase()}.gpx`, { type: 'application/gpx+xml' });
  // On phones, the share sheet can hand the file straight to a watch app.
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};

$('link').onclick = async () => {
  try { await navigator.clipboard.writeText(location.href); say('Link copied. It includes your start point.'); }
  catch { say('Could not copy. Use the address bar instead.', true); }
};

// --- Strava history ---
const countRuns = (n) => `${n} ${n === 1 ? 'run' : 'runs'}`;

function drawChips() {
  const s = suggestions(state.runs);
  $('chips').replaceChildren(...(s ? [['Typical', s.typical], ['Longest', s.longest]] : []).map(([label, m]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = `${label} ${(m / perUnit()).toFixed(1)}`;
    b.title = `From ${s.count} runs in your latest 8 weeks`;
    b.onclick = () => setDistance(m);
    return b;
  }));
}

async function showHistory() {
  try { state.runs = await loadRuns(); } catch { state.runs = []; }
  const any = state.runs.length > 0;
  state.coverage = any ? new Coverage() : null;
  past.clearLayers();
  for (const run of state.runs) {
    const coords = decodePolyline(run.line, 5);
    state.coverage.add(coords);
    L.polyline(coords, { color: '#d9480f', weight: 2, opacity: 0.4, interactive: false }).addTo(past);
  }
  for (const loop of state.loops) loop.familiar = state.coverage?.share(loop.coords) ?? 0;
  $('histCount').textContent = any ? `(${countRuns(state.runs.length)})` : '';
  for (const id of ['newWrap', 'showWrap', 'forget']) $(id).hidden = !any;
  drawChips();
  drawOptions();
  drawRoute();
}

$('files').onchange = async () => {
  const files = [...$('files').files];
  $('files').value = '';
  if (!files.length) return;
  say('Reading runs…');
  try {
    const { runs, failed } = await readFiles(files, (n, all) => say(`Reading runs: ${n} of ${all}`));
    await saveRuns(runs);
    await showHistory();
    const skipped = failed ? ` ${failed} files could not be read.` : '';
    if (!runs.length) { say(`No GPS runs found in those files.${skipped}`, true); return; }
    say(`Imported ${countRuns(runs.length)}.${skipped}`);
    if (!state.points.length) {
      const newest = runs.reduce((a, b) => ((b.time || 0) > (a.time || 0) ? b : a));
      map.setView(decodePolyline(newest.line, 5)[0], 14);
    }
  } catch { say('Could not import those files. Check the zip is complete and try again.', true); }
};
$('forget').onclick = async () => { await clearRuns(); await showHistory(); say('Imported runs removed.'); };
$('showPast').onchange = () => ($('showPast').checked ? past.addTo(map) : past.remove());

// --- Start ---
$('unit').value = settings.unit;
setDistance(settings.metres || (settings.unit === 'mi' ? 3 * MI : 5000));
await showHistory();
if (readHash()) map.fitBounds(L.latLngBounds(state.points), { padding: [40, 40], maxZoom: 15 });
refresh();
