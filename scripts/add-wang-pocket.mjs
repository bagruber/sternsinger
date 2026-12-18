// Adds the buildings of one small pocket outside the town boundary to
// data/buildings.geojson: Wittibsmühle, Normstahlstraße and the first houses
// of Mauerner Straße. They lie in the municipality of Wang, directly north of
// Moosburg, but belong to the Sternsinger territory.
//
//   node scripts/add-wang-pocket.mjs
//
// Only appends buildings that are not in the file yet; existing entries and
// their ids stay untouched, so it is safe to run after territories have been
// assigned. scripts/fetch-buildings.mjs rewrites the whole file and would
// drop the pocket again: run this script after it.

import { readFile, writeFile } from "node:fs/promises";

const FILE = "data/buildings.geojson";
// The pocket, as lat/lon corners. The notch in the north-west leaves out the
// farm on Pillhofener Straße, the northern edge the factory halls beyond.
const POCKET = [
  [48.4836, 11.9222], [48.4836, 11.9305], [48.4868, 11.9305],
  [48.4868, 11.9240], [48.4861, 11.9240], [48.4861, 11.9222],
];

const query = `[out:json][timeout:60];
way["building"](poly:"${POCKET.map(p => p.join(" ")).join(" ")}");
out body; >; out skel qt;`;

let osm;
for (let attempt = 1; !osm; attempt++) {
  const res = await fetch("https://overpass-api.de/api/interpreter", {
    method: "POST",
    body: "data=" + encodeURIComponent(query),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "gebaude-marker/0.1" },
  });
  if (res.ok) osm = await res.json();
  else if (attempt === 6) throw new Error(`Overpass returned ${res.status}`);
  else await new Promise(r => setTimeout(r, attempt * 8000));   // the public server is often busy
}

const nodes = new Map(osm.elements.filter(el => el.type === "node").map(el => [el.id, [el.lon, el.lat]]));
const geojson = JSON.parse(await readFile(FILE, "utf8"));
const known = new Set(geojson.features.map(f => f.properties.id));

let added = 0;
for (const el of osm.elements) {
  if (el.type !== "way" || !el.tags?.building || known.has(`w${el.id}`)) continue;
  const coords = el.nodes.map(id => nodes.get(id)).filter(Boolean);
  if (coords.length < 4) continue;
  const first = coords[0], last = coords.at(-1);
  if (first[0] !== last[0] || first[1] !== last[1]) coords.push(first);
  geojson.features.push({
    type: "Feature",
    properties: { id: `w${el.id}`, name: el.tags.name || null, building: el.tags.building },
    geometry: { type: "Polygon", coordinates: [coords] },
  });
  added++;
}
await writeFile(FILE, JSON.stringify(geojson));
console.log(`${added} buildings added, ${geojson.features.length} in ${FILE} now.`);
