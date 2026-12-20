// js/streets.js — the street network, and the territory borders drawn along it.
//
// data/streets.json holds the streets as short pieces that end at every
// junction. A border is a set of piece ids (state.borders). The admin does not
// pick pieces one by one: two clicks, and the pieces on the way between them
// are found here. Where no street separates two territories, a border can also
// be a line drawn freely (state.lines); it is shown with the same pen.

const SNAP_PX = 40;        // a click this far from the network still catches its nearest point
const MINOR_COST = 1.4;    // paths, tracks, rail and water count as longer: the line keeps to the street
const INK = "#14161c";

/**
 * @typedef {Object} Streets
 * @property {(latlng: L.LatLng, map: L.Map, maxPx?: number) => number|null} nearest  the junction or piece end next to a point
 * @property {(from: number, to: number) => string[]|null} route      piece ids along the way, null = not connected
 * @property {(node: number) => [number, number]} at                  where a node is, [lat, lng]
 * @property {(ids?: Iterable<string>) => [number, number][][]} lines the pieces as lines; all of them without ids
 */

let loading;

/** @returns {Promise<Streets>} */
export function loadStreets() {
  return (loading ??= fetch("./data/streets.json").then(res => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }).then(build));
}

function build({ pieces }) {
  const lineOf = new Map();          // piece id → [[lat, lng], ...]
  const nodes = [];                  // [lat, lng]
  const edges = [];                  // per node: [{ to, piece, cost }]
  const index = new Map();
  const nodeAt = (lat, lng) => {
    const key = `${lat},${lng}`;
    if (!index.has(key)) { index.set(key, nodes.length); nodes.push([lat, lng]); edges.push([]); }
    return index.get(key);
  };
  for (const [id, minor, flat] of pieces) {
    const line = [];
    let length = 0;
    for (let i = 0; i < flat.length; i += 2) {
      line.push([flat[i], flat[i + 1]]);
      if (i) length += Math.hypot(flat[i] - flat[i - 2], (flat[i + 1] - flat[i - 1]) * 0.663);   // 0.663 = cos(48.47°)
    }
    lineOf.set(id, line);
    const a = nodeAt(...line[0]), b = nodeAt(...line.at(-1));
    const cost = length * (minor ? MINOR_COST : 1);
    edges[a].push({ to: b, piece: id, cost });
    edges[b].push({ to: a, piece: id, cost });
  }

  function nearest(latlng, map, maxPx = SNAP_PX) {
    let best = null, bestD = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const d = (nodes[i][0] - latlng.lat) ** 2 + ((nodes[i][1] - latlng.lng) * 0.663) ** 2;
      if (d < bestD) { bestD = d; best = i; }
    }
    const px = map.latLngToContainerPoint(nodes[best]).distanceTo(map.latLngToContainerPoint(latlng));
    return px <= maxPx ? best : null;
  }

  // Dijkstra with a binary heap of [cost, node].
  function route(from, to) {
    const cost = new Map([[from, 0]]), via = new Map(), heap = [[0, from]];
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        for (let i = 0; ;) {
          let s = i;
          const l = 2 * i + 1, r = l + 1;
          if (l < heap.length && heap[l][0] < heap[s][0]) s = l;
          if (r < heap.length && heap[r][0] < heap[s][0]) s = r;
          if (s === i) break;
          [heap[i], heap[s]] = [heap[s], heap[i]];
          i = s;
        }
      }
      return top;
    };
    const push = (item) => {
      heap.push(item);
      for (let i = heap.length - 1; i > 0;) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        [heap[i], heap[p]] = [heap[p], heap[i]];
        i = p;
      }
    };
    while (heap.length) {
      const [c, node] = pop();
      if (node === to) break;
      if (c > cost.get(node)) continue;
      for (const e of edges[node]) {
        const next = c + e.cost;
        if (next < (cost.get(e.to) ?? Infinity)) {
          cost.set(e.to, next);
          via.set(e.to, { from: node, piece: e.piece });
          push([next, e.to]);
        }
      }
    }
    if (!via.has(to)) return from === to ? [] : null;
    const ids = [];
    for (let n = to; n !== from; n = via.get(n).from) ids.push(via.get(n).piece);
    return ids;
  }

  return {
    nearest,
    route,
    at: (node) => nodes[node],
    lines: (ids) => (ids ? [...ids].map(id => lineOf.get(id)).filter(Boolean) : [...lineOf.values()]),
  };
}

/**
 * The borders as one thick dark line, like a marker pen on a paper map.
 * @param {L.Map} map  @param {Streets} streets  @param {number} zIndex of its own pane
 * @returns {{show: (ids: Iterable<string>, free?: Iterable<[number, number][]>) => void}}  street pieces, freely drawn lines
 */
export function borderLayer(map, streets, zIndex) {
  const pane = map.createPane("borders");
  pane.style.zIndex = zIndex;
  pane.style.pointerEvents = "none";
  // One path for all pieces: where they meet, the round ends overlap without darkening.
  const line = L.polyline([], {
    pane: "borders", renderer: L.svg({ pane: "borders" }), interactive: false,
    color: INK, opacity: 0.92, lineCap: "round", lineJoin: "round",
  }).addTo(map);
  const fit = () => {
    const z = map.getZoom();
    line.setStyle({ weight: z >= 18 ? 13 : z >= 17 ? 11 : z >= 16 ? 9 : z >= 15 ? 7 : 5 });
  };
  map.on("zoomend", fit);
  fit();
  return { show: (ids, free = []) => line.setLatLngs([...streets.lines(ids), ...free]) };
}
