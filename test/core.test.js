import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, zipSync, strToU8 } from '../vendor/fflate/browser.js';
import * as geo from '../js/geo.js';
import { parseRoute, route } from '../js/router.js';
import { generate, trimSpurs } from '../js/loops.js';
import { toGpx } from '../js/gpx.js';
import { parseCsv, parseFit, parseGpx, readFiles, suggestions } from '../js/history.js';

const HOME = [51.5, -0.1];
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} not within ${tol} of ${b}`);

/** Fake router: straight lines `factor` times longer than reality, via Valhalla's format. */
const fakeRoute = (factor = 1.3, calls = []) => async (points) => {
  calls.push(points);
  const legs = points.slice(1).map((b, i) => {
    const a = points[i], d = geo.distance(a, b);
    const mid = geo.destination([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], 45, (d / 2) * Math.sqrt(factor ** 2 - 1));
    return { shape: geo.encodePolyline([a, mid, b], 6), elevation: [10, 30, 10], elevation_interval: 30 };
  });
  return parseRoute(legs);
};

test('distance, destination and polyline round trip', () => {
  const p = geo.destination(HOME, 90, 1000);
  near(geo.distance(HOME, p), 1000, 0.01);
  const back = geo.decodePolyline(geo.encodePolyline([HOME, p], 6), 6);
  near(geo.distance(back[1], p), 0, 0.2);
});

test('climb ignores noise but counts real hills', () => {
  const prof = (es) => es.map((e, i) => ({ d: i * 30, e }));
  assert.deepEqual(geo.climb(prof([10, 11, 10, 11, 10])), { gain: 0, loss: 0 });
  assert.deepEqual(geo.climb(prof([10, 20, 19, 30, 10])), { gain: 20, loss: 20 });
  assert.deepEqual(geo.climb(prof([30, 10, 25])), { gain: 15, loss: 20 });
  assert.deepEqual(geo.climb(prof([10, 11, 9, 7, 6])), { gain: 0, loss: 4 });
});

test('smooth removes spikes but keeps a long hill', () => {
  const prof = (f) => Array.from({ length: 200 }, (_, i) => ({ d: i * 30, e: f(i) }));
  assert.equal(geo.climb(geo.smooth(prof((i) => (i % 20 === 0 ? 20 : 10)))).gain, 0);
  near(geo.climb(geo.smooth(prof((i) => i / 2))).gain, 99.5, 3);
});

test('coverage recognises the same street, not one 200 m away', () => {
  const c = new geo.Coverage(), end = geo.destination(HOME, 70, 2000);
  c.add([HOME, end]);
  const shift = (m) => [HOME, end].map((p) => geo.destination(p, 160, m));
  near(c.share(shift(8)), 1, 0.02);
  assert.equal(c.share(shift(200)), 0);
});

test('repeatedShare: out-and-back is half repeated', () => {
  const b = geo.destination(HOME, 0, 500), c = geo.destination(HOME, 90, 500);
  near(geo.repeatedShare([HOME, b, HOME]), 0.5, 1e-9);
  assert.equal(geo.repeatedShare([HOME, b, c, HOME]), 0);
});

test('parseRoute joins legs and keeps elevation aligned to distance', async () => {
  const r = await fakeRoute()([HOME, geo.destination(HOME, 0, 500), geo.destination(HOME, 90, 500)]);
  assert.equal(r.coords.length, 5);
  assert.deepEqual(r.legStarts, [0, 2]);
  near(r.profile.at(-1).d, r.distance, 1e-6);
  near(r.cum.at(-1), r.distance, 1e-6);
});

test('trimSpurs moves a waypoint back to the junction', () => {
  const j = geo.destination(HOME, 0, 500), dead = geo.destination(j, 0, 100), end = geo.destination(j, 90, 500);
  const coords = [HOME, j, dead, j, end];
  const r = { coords, cum: geo.cumulative(coords), legStarts: [0, 2] };
  const t = trimSpurs(r, [HOME, dead, end]);
  assert.deepEqual(t.points[1], j);
  near(t.saved, 200, 0.1);
});

test('generate hits the target distance across street layouts', async () => {
  for (const factor of [1.05, 1.3, 1.9]) for (const target of [3000, 10000, 30000]) {
    const loops = await generate(fakeRoute(factor), HOME, target, { hilliness: 'any', offset: 0 });
    assert.equal(loops.length, 4);
    for (const l of loops) near(l.distance, target, target * 0.05);
  }
});

test('a failed retry keeps the loop already found', async () => {
  const router = fakeRoute(1.05); // too short at first, so a second try is needed
  let calls = 0;
  const flaky = async (pts) => {
    if (calls++ % 2) throw Object.assign(new Error('failed'), { noRoute: calls % 4 === 0 });
    return router(pts);
  };
  const loops = await generate(flaky, HOME, 10000, { hilliness: 'flat', offset: 0 });
  assert.equal(loops.length, 4);
  assert.equal(loops[0].hilliness, 'flat');
});

test('long routes are split into requests of at most 10 locations', async (t) => {
  const pts = Array.from({ length: 12 }, (_, i) => geo.destination(HOME, 0, i * 100));
  const sizes = [];
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const at = JSON.parse(body).locations.map((l) => [l.lat, l.lon]);
    sizes.push(at.length);
    const legs = at.slice(1).map((b, i) => ({ shape: geo.encodePolyline([at[i], b], 6) }));
    return Response.json({ trip: { legs } });
  });
  const r = await route(pts);
  assert.deepEqual(sizes, [10, 3]);
  assert.equal(r.legStarts.length, 11);
  near(r.distance, 1100, 1);
  await route(pts.with(11, HOME));
  assert.deepEqual(sizes, [10, 3, 3], 'the unchanged part is not requested again');
});

test('GPX export round trips and escapes the name', async () => {
  const r = await fakeRoute()([HOME, geo.destination(HOME, 0, 500), HOME]);
  const xml = toGpx(r, 'A & <B>');
  assert.ok(xml.includes('A &#38; &#60;B&#62;') && xml.includes('<ele>'));
  assert.equal(parseGpx(xml).coords.length, r.coords.length);
  assert.equal(parseGpx(xml).sport, 'run');
});

test('zip without activities.csv uses each file, and virtual runs are skipped', async () => {
  const track = (type) => strToU8(`<gpx><trk><type>${type}</type><trkpt lat="51.5" lon="-0.1"/><trkpt lat="51.51" lon="-0.1"/></trk></gpx>`);
  const load = async (files) => (await readFiles([new File([zipSync(files)], 'x.zip')])).runs.length;
  assert.equal(await load({ 'a.gpx': track('running'), 'b.gpx': track('cycling') }), 1);
  const csv = strToU8('Activity Date,Activity Type,Filename\n,Virtual Run,activities/1.gpx\n,Run,activities/2.gpx\n');
  assert.equal(await load({ 'activities.csv': csv, 'activities/1.gpx': track('running'), 'activities/2.gpx': track('running') }), 1);
});

test('CSV handles quotes, commas and newlines', () => {
  assert.deepEqual(parseCsv('a,"b, ""c""\nd"\r\n1,2'), [['a', 'b, "c"\nd'], ['1', '2']]);
});

function fit(points, sport) {
  const b = [];
  const u32 = (x) => { for (let i = 0; i < 4; i++) b.push((x >>> (8 * i)) & 255); };
  b.push(0x40, 0, 0, 20, 0, 3, 253, 4, 0x86, 0, 4, 0x85, 1, 4, 0x85);
  points.forEach(([la, lo], i) => { b.push(0); u32(1e9 + i); u32(Math.round((la * 2 ** 31) / 180)); u32(Math.round((lo * 2 ** 31) / 180)); });
  b.push(0x41, 0, 0, 18, 0, 1, 5, 1, 0, 1, sport);
  const h = [14, 32, 0, 0]; const size = b.length;
  return Uint8Array.from([...h, size & 255, (size >> 8) & 255, 0, 0, 46, 70, 73, 84, 0, 0, ...b, 0, 0]);
}

test('Strava export: reads FIT, GPX and TCX runs and skips rides', async () => {
  const pts = [0, 300, 600, 900].map((m) => geo.destination(HOME, 0, m));
  assert.equal(parseFit(fit(pts, 1)).coords.length, 4);
  assert.equal(parseFit(fit(pts, 2)).sport, 'other');
  const gpx = strToU8(`<gpx><trk><trkseg>${pts.map((p) => `<trkpt lon="${p[1]}" lat="${p[0]}"/>`)}</trkseg></trk></gpx>`);
  const tcx = strToU8(`  <Activity Sport="Running"><Id>2025-01-09T07:00:00Z</Id>${pts.map((p) => `<LatitudeDegrees>${p[0]}</LatitudeDegrees>\n<LongitudeDegrees>${p[1]}</LongitudeDegrees>`)}`);
  const csv = 'Activity ID,Activity Date,Activity Name,Activity Type,Filename\n'
    + '1,"Jan 5, 2025, 7:00:00 AM","Easy, short",Run,activities/1.fit.gz\n'
    + '2,"Jan 6, 2025, 7:00:00 AM",Ride,Ride,activities/2.gpx\n'
    + '3,"Jan 7, 2025, 7:00:00 AM",Hills,Trail Run,activities/3.gpx\n'
    + '4,"Jan 9, 2025, 7:00:00 AM",Tempo,Run,activities/4.tcx.gz\n';
  const zip = zipSync({ 'activities.csv': strToU8(csv), 'activities/1.fit.gz': gzipSync(fit(pts, 1)),
    'activities/2.gpx': gpx, 'activities/3.gpx': gpx, 'activities/4.tcx.gz': gzipSync(tcx) });
  const { runs, failed } = await readFiles([new File([zip], 'export.zip')]);
  assert.equal(failed, 0);
  assert.equal(runs.length, 3);
  assert.equal(new Date(runs[0].time).toISOString(), '2025-01-05T07:00:00.000Z');
  runs.forEach((r) => near(r.distance, 900, 2));
  near(suggestions(runs).typical, 900, 2);
});
