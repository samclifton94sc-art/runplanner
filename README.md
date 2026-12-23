# Run Planner

Plan running routes in the browser: generate loops of a chosen distance, or build a route by tapping the map.

- **Loops:** set a start and distance to get up to four loops, ranked by distance, repetition, terrain and (optionally) new streets.
- **Editing:** tap the map to add a point, tap the line to insert one, drag to move, tap a point to remove it.
- **Elevation:** profile and estimated climb.
- **Strava history:** import a Strava export zip (or GPX, TCX, FIT files) to see past runs, get typical distances and favour new streets. Runs are stored only in your browser.
- **Links from a training log:** `#plan=12&terrain=hilly` opens the planner with 12 km and hillier terrain filled in, from your last start point. Terrain can be `any`, `flat` or `hilly`.
- **GPX export** and shareable links. A link contains the route's start point.

## Run it

Needs Node 22 or later. There is nothing to install or build.

```bash
npm start
```

Then open http://localhost:8080. Run the tests with `npm test`.

It is a static site, so any static host works, such as GitHub Pages from the repository root. "My location" needs HTTPS or localhost.

## Services

Map tiles come from OpenStreetMap, address search from Nominatim, and routing from the FOSSGIS Valhalla server. They are free, need no key and are meant for light personal use; the app sends at most one routing request per second. Your route points, and any search text, are sent to them. To use another Valhalla server, change `URL_ROUTE` in `js/router.js`.

Leaflet and fflate are included in `vendor/` under their own licences.
