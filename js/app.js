import * as L from '../vendor/leaflet/leaflet-src.esm.js';
import { Coverage, decodePolyline, elevationAt, encodePolyline } from './geo.js';
import { findPlaces, route } from './router.js';
import { generate, HILLS } from './loops.js';
import { toGpx } from './gpx.js';
import { clearRuns, loadRuns, readFiles, saveRuns, suggestions } from './history.js';

const $ = (id) => document.getElementById(id);
const MI = 1609.344;
const MAX_METRES = 100000; // the routing server refuses longer routes
const MAX_POINTS = 50;
const HINT = 'Drag a point to move it, tap it to remove it, or tap the line to add one.';

const state = {
  points: [], closed: true, hilliness: 'any', // the route as planned; saved in the URL
  current: null, // the last routed result
  pending: false, // true while `current` is out of date with `points`
  loops: [], autoPick: false, // autoPick: generation may still switch to a better loop
  undo: [], runs: [], coverage: null,
};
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
const map = L.map('map', { preferCanvas: true, doubleClickZoom: false, worldCopyJump: true });
map.setView(settings.view?.c || [51.505, -0.11], settings.view?.z || 13);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, routing by <a href="https://valhalla.github.io/valhalla/">Valhalla</a> / FOSSGIS',
}).addTo(map);
const toPoint = (latlng) => { const { lat, lng } = latlng.wrap(); return [lat, lng]; };
map.on('moveend', () => {
  settings.view = { c: toPoint(map.getCenter()), z: map.getZoom() };
  saveSettings();
});
new ResizeObserver(() => map.invalidateSize()).observe($('map'));

const past = L.layerGroup().addTo(map);
const lines = L.layerGroup().addTo(map);
const pins = L.layerGroup().addTo(map);
const svg = L.svg(); // route lines need reliable hit-testing above the canvas of past runs
const cursor = L.circleMarker([0, 0], { renderer: svg, radius: 6, color: '#fff', weight: 2, fillColor: '#6a4ce2', fillOpacity: 1, interactive: false });

// Drop the second half of a double-click, which would undo or repeat the first.
map.getContainer().addEventListener('click', (e) => {
  if (e.detail > 1 && !e.target.closest('.leaflet-control')) e.stopImmediatePropagation();
}, true);
map.on('click', (e) => addPoint(toPoint(e.latlng)));

// --- Status ---
function say(text = '', error = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}

// --- Editing ---
function remember() {
  const { points, closed, hilliness } = state;
  state.undo.push({ points, closed, hilliness });
  if (state.undo.length > 50) state.undo.shift();
}

function edit(change) {
  remember();
  Object.assign(state, change);
  return refresh();
}

function addPoint(p, at = state.points.length) {
  if (state.points.length >= MAX_POINTS) { say(`A route can have up to ${MAX_POINTS} points. Remove one to add another.`, true); return; }
  edit({ points: state.points.toSpliced(at, 0, p) });
}

/** Stop whatever is being routed, generated or located. */
function cancelJob() {
  job?.abort();
  $('go').disabled = false;
}

/** Report that a job failed, unless something newer took over. */
async function fail(me, message) {
  if (me.signal.aborted) return;
  // The job may have cut off the routing of an edit; finish that before reporting.
  if (state.pending && !await refresh()) return;
  say(message, true);
}

/** Route through the current points and redraw. Resolves to false if something newer took over. */
async function refresh() {
  cancelJob();
  const me = (job = new AbortController());
  state.loops = [];
  if (state.points.length) { settings.start = state.points[0]; saveSettings(); }
  const pts = state.closed && state.points.length > 1 ? [...state.points, state.points[0]] : state.points;
  if (pts.length < 2) {
    Object.assign(state, { current: null, pending: false });
    say(pts.length ? 'Start set. Generate loops, or tap the map to add points.' : 'Tap the map or search to set a start point.');
    draw();
    return true;
  }
  state.pending = true;
  draw();
  say('Finding route…');
  try {
    const r = await route(pts, { hills: HILLS[state.hilliness], signal: me.signal });
    if (me.signal.aborted) return false;
    state.current = r;
    say(HINT);
  } catch (e) {
    if (me.signal.aborted) return false;
    state.current = null;
    say(e.message, true);
  }
  state.pending = false;
  draw();
  return true;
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
  if (state.pending) return; // the line no longer matches the points
  addPoint(toPoint(e.latlng), legAt(e.latlng) + 1);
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
    L.polyline(r.coords, { color: '#6a4ce2', weight: 4, opacity: state.pending ? 0.4 : 1, interactive: false, renderer: svg }).addTo(lines);
    L.polyline(r.coords, { opacity: 0, weight: 26, renderer: svg }).on('click', insertOnLine).addTo(lines);
    if (fit) map.fitBounds(L.latLngBounds(r.coords), { padding: [30, 30] });
  }
  drawPins();
  drawOptions();
  if (r !== shown) drawRoute();
  $('gpx').disabled = state.pending;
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
      .on('click', () => edit({ points: state.points.toSpliced(i, 1) }))
      .on('dragstart', cancelJob) // a redraw would drop the pin mid-drag; dragend routes again
      .on('dragend', (e) => edit({ points: state.points.with(i, toPoint(e.target.getLatLng())) }))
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

function useLoop(loop) {
  Object.assign(state, { points: loop.points, closed: true, hilliness: loop.hilliness, current: loop, pending: false });
}

/** Pick a loop from the list. Any generation still running carries on. */
function choose(loop) {
  if (loop !== state.current) { remember(); useLoop(loop); }
  state.autoPick = false;
  if (!$('go').disabled) { cancelJob(); say(HINT); }
  draw({ fit: true });
}

let shown; // the route on display in the panel
function drawRoute() {
  const r = shown = state.current;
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
  const kind = state.closed ? 'loop' : 'line';
  const terrain = state.hilliness === 'any' ? '' : `&terrain=${state.hilliness}`;
  const hash = state.points.length ? `#${kind}=${encodeURIComponent(encodePolyline(state.points))}${terrain}` : '';
  history.replaceState(null, '', location.pathname + location.search + hash);
}
/** The route in the URL as { points, closed, hilliness }, or null. Moves the map to it. */
function readHash() {
  const m = /^#(loop|line)=([^&]+)(?:&terrain=(flat|hilly))?$/.exec(location.hash);
  if (!m) return null;
  try {
    const pts = decodePolyline(decodeURIComponent(m[2]), 5);
    if (!pts.length || pts.length > MAX_POINTS || !pts.every(([a, o]) => Math.abs(a) <= 90 && Math.abs(o) <= 180)) return null;
    map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 15 });
    return { points: pts, closed: m[1] === 'loop', hilliness: m[3] || 'any' };
  } catch { return null; }
}

/**
 * Fill the form from a "#plan=12&terrain=hilly" link (distance in km), as sent by a training log.
 * Starts from the current or last used start point. Returns false if the URL is not such a link.
 */
function openPlan() {
  const m = /^#plan=(\d+(?:\.\d+)?)(?:&terrain=(any|flat|hilly))?$/.exec(location.hash);
  if (!m) return false;
  const metres = Number(m[1]) * 1000, start = state.points[0] || settings.start;
  setDistance(metres);
  $('hills').value = m[2] || 'any';
  if (start) setStart(start); else refresh();
  say(`Planned run: ${fmtDist(metres)}. ${start ? 'Generate loops from your last start point, or set a new one.' : 'Set a start point, then generate loops.'}`);
  return true;
}
// Opening a link in a tab that already has the planner only changes the hash.
addEventListener('hashchange', () => {
  if (openPlan()) return;
  const change = readHash();
  if (change) edit(change);
});

// --- Controls ---
function setStart(p) {
  map.setView(p, Math.max(map.getZoom(), 14));
  edit({ points: [p], hilliness: 'any' });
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
  cancelJob();
  const me = (job = new AbortController()); // so that any later edit supersedes this
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => me.signal.aborted || setStart([coords.latitude, coords.longitude]),
    () => fail(me, 'Could not get your location. Allow location access, or tap the map.'),
    { enableHighAccuracy: true, timeout: 15000 },
  );
};

$('gen').onsubmit = async (e) => {
  e.preventDefault();
  if (!state.points.length) { say('Set a start point first: tap the map or search.', true); return; }
  const target = Number($('dist').value) * perUnit();
  settings.metres = target;
  saveSettings();
  cancelJob();
  const me = (job = new AbortController());
  const start = state.points[0];
  Object.assign(state, { loops: [], autoPick: true });
  draw();
  $('go').disabled = true;
  say('Finding loops, about 15 seconds…');
  try {
    const loops = await generate(route, start, target, {
      hilliness: $('hills').value,
      preferNew: Boolean(state.coverage) && $('preferNew').checked,
      coverage: state.coverage,
      signal: me.signal,
      onLoop: (list) => {
        if (!state.loops.length) remember();
        state.loops = list;
        const better = state.autoPick && state.current !== list[0];
        if (better) useLoop(list[0]);
        draw({ fit: better });
      },
    });
    if (me.signal.aborted) return;
    if (!loops.length) await fail(me, 'No loop close to that distance from here. Try another distance or start point.');
    else say(`${loops.length} ${loops.length === 1 ? 'loop' : 'loops'}, best match first. Generate again for different ones.`);
  } catch (err) {
    await fail(me, err.message);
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
function setDistance(m) {
  $('dist').max = Math.floor((MAX_METRES / perUnit()) * 10) / 10;
  $('dist').value = (Math.min(m, MAX_METRES) / perUnit()).toFixed(1);
}

$('undo').onclick = () => {
  Object.assign(state, state.undo.pop());
  refresh();
};
$('reverse').onclick = () => {
  const [s, ...rest] = state.points;
  edit({ points: state.closed ? [s, ...rest.reverse()] : [s, ...rest].reverse() });
};
$('clear').onclick = () => edit({ points: [], hilliness: 'any' });
$('closed').onchange = () => edit({ closed: $('closed').checked });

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
if (!openPlan()) {
  Object.assign(state, readHash());
  refresh();
}
