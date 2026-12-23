import { elevationAt } from './geo.js';

const esc = (s) => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function toGpx(route, name) {
  const pts = route.coords.map(([lat, lon], i) => {
    const e = elevationAt(route.profile, route.cum[i]);
    return `<trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}">${e == null ? '' : `<ele>${e.toFixed(1)}</ele>`}</trkpt>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Run Planner" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><name>${esc(name)}</name></metadata>
<trk><name>${esc(name)}</name><type>running</type><trkseg>
${pts.join('\n')}
</trkseg></trk>
</gpx>
`;
}
