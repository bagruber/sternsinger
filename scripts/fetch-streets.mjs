// Writes data/streets.json: the lines the admin can mark as territory borders.
// Streets, paths, the railway and the larger waterways of Moosburg from
// OpenStreetMap, cut into pieces of at most 60 m that end at every junction.
//
//   node scripts/fetch-streets.mjs [answer.json]
//
// With a file name it reads an Overpass answer saved earlier instead of asking
// the server. A piece's id is "<OSM way>.<number along the way>", and the
// borders on the server are stored as lists of these ids: do NOT run this again
// once borders are drawn, a changed way would shift the numbers after it.

import { readFile, writeFile } from "node:fs/promises";

const MAX_PIECE_M = 60;
const query = `[out:json][timeout:120];
area(3600029996)->.a;
(
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|pedestrian|service|track|footway|path|cycleway|primary_link|secondary_link|tertiary_link)$"](area.a);
  way["highway"](48.4830,11.9210,48.4875,11.9310);
  way["railway"="rail"](area.a);
  way["waterway"~"^(river|stream|canal)$"](area.a);
);
out body; >; out skel qt;`;   // the box is the pocket in Wang, see add-wang-pocket.mjs

let osm;
if (process.argv[2]) osm = JSON.parse(await readFile(process.argv[2], "utf8"));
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

// Pavements and driveways run beside or off a street; a border along them
// would only jitter next to the one along the street itself.
const skip = (t) => t.footway === "sidewalk" || t.footway === "crossing" || t.service === "driveway" || t.service === "parking_aisle";
// 0 = a street, 1 = everything smaller, the railway and water. Routing prefers streets.
const kind = (t) => (/^(service|track|footway|path|cycleway|pedestrian)$/.test(t.highway ?? "") || !t.highway ? 1 : 0);

const nodes = new Map(osm.elements.filter(el => el.type === "node").map(el => [el.id, [el.lat, el.lon]]));
const ways = osm.elements.filter(el => el.type === "way" && !skip(el.tags)).sort((a, b) => a.id - b.id);
const uses = new Map();
for (const w of ways) for (const n of w.nodes) uses.set(n, (uses.get(n) ?? 0) + 1);

const metres = ([lat1, lon1], [lat2, lon2]) =>
  Math.hypot((lat2 - lat1) * 111320, (lon2 - lon1) * 111320 * Math.cos(lat1 * Math.PI / 180));
const round = (v) => Math.round(v * 1e6) / 1e6;

const pieces = [];
for (const w of ways) {
  let n = 0;
  const emit = (pts) => pieces.push([`${w.id}.${n++}`, kind(w.tags), pts.flatMap(p => [round(p[0]), round(p[1])])]);
  // from junction to junction ...
  let run = [];
  w.nodes.forEach((id, i) => {
    run.push(nodes.get(id));
    const last = i === w.nodes.length - 1;
    if (run.length < 2 || (!last && uses.get(id) < 2)) return;
    // ... and each such run in equal parts of at most MAX_PIECE_M
    const length = run.slice(1).reduce((sum, p, j) => sum + metres(run[j], p), 0);
    const part = length / Math.ceil(length / MAX_PIECE_M);
    let pts = [run[0]], walked = 0;
    for (let j = 1; j < run.length; j++) {
      let from = run[j - 1];
      let left = metres(from, run[j]);
      while (walked + left > part + 0.01 && part > 0) {
        const t = (part - walked) / left;
        const cut = [from[0] + t * (run[j][0] - from[0]), from[1] + t * (run[j][1] - from[1])];
        emit([...pts, cut]);
        pts = [cut];
        left -= part - walked;
        walked = 0;
        from = cut;
      }
      walked += left;
      pts.push(run[j]);
    }
    if (pts.length > 1 && metres(pts[0], pts.at(-1)) > 0.01 || pts.length > 2) emit(pts);
    run = [nodes.get(id)];
  });
}

await writeFile("data/streets.json", JSON.stringify({ source: "© OpenStreetMap contributors, ODbL", pieces }) + "\n");
console.log(`${ways.length} ways, ${pieces.length} pieces`);
