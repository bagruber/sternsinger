// js/admin.js — divide the town among the groups.
//
// Two independent choices: the tool says how buildings are picked (one click,
// a brush stroke, an outlined area), the target says what happens to them
// (give to a group, take away, mark as not inhabited or inhabited).
// "Ansehen" picks nothing and opens a single building's card instead.
// "Radierer" is the brush with the target fixed to "Keine Gruppe", so taking
// a few houses back does not cost the chosen target.
// "Grenze" has nothing to do with buildings: it marks stretches of street as
// territory borders, or draws one freely where no street separates.

import { groupColor, groupLabel } from "./groups.js";
import { state, facts, commit, load, useKey, roleOf, drain } from "./store.js";
import { loadBuildings, isInhabited, typeOf } from "./buildings.js";
import { setupBrush } from "./brush.js";
import { createCuller } from "./map-util.js";
import { setupSyncChip } from "./sync-chip.js";
import { showToast, askForKey } from "./ui.js";
import { setupSaves } from "./saves.js";
import { loadStreets, borderLayer } from "./streets.js";

const MIN_BRUSH_ZOOM = 14;
const CLOSE_PX = 12;            // a click this near the first corner closes the area
const CORNER_PX = 14;           // free drawing: a click this near a junction or an earlier corner lands on it
const HIT_PX = 10;              // Shift+click this near a freely drawn line takes it away
const NONE = "·none", UNINHABITED = "·uninhabited", INHABITED = "·inhabited";   // targets that aren't groups
const NEUTRAL = "#8a90a3";
const GOLD = "#ffc107";

const HINTS = {
  hand:   "Gebäude anklicken zeigt Gruppe, Marken und Notiz.",
  single: "Ein Klick setzt das Gebäude, ein zweiter nimmt es zurück.",
  brush:  "Ziehen malt. Leertaste halten verschiebt die Karte.",
  eraser: "Ziehen macht Gebäude wieder frei, egal von welcher Gruppe. Leertaste halten verschiebt die Karte.",
  area:   "Ecken anklicken, Doppelklick oder Enter schließt die Fläche. Esc bricht ab, die Rücktaste nimmt die letzte Ecke zurück.",
  border: "Zwei Punkte auf Straßen anklicken: Die Linie folgt den Straßen dazwischen und geht mit jedem Klick weiter. Esc setzt ab. Mit Umschalt nimmt der Klick die Strecke wieder weg.",
  free:   "Für die Stellen ohne Straße: Jeder Klick setzt eine Ecke, dazwischen läuft die Linie gerade. Nah herangezoomt liegen die Grundstücksgrenzen zum Nachzeichnen darunter. Esc setzt ab, Umschalt+Klick auf eine freie Linie nimmt sie weg.",
};

let tool = "hand";
let target = localStorage.getItem("adminTarget") || NONE;
let brushRadius = +localStorage.getItem("adminBrush") || 40;
let selected = null;            // building id shown in the card
const history = [];             // one entry per action: the ops that undo it
/** @type {import("./buildings.js").Building[]} */
let buildings = [];
const layersById = new Map();
let culler;
/** @type {import("./streets.js").Streets} */
let streets;
let borders;                    // the drawn borders, see borderLayer()

// ─── Map ─────────────────────────────────────────────────────────────────────
// Canvas instead of SVG: at town-wide zoom all ~7000 outlines are on screen.
const map = L.map("map", {
  center: [48.4689, 11.9376],
  zoom: 16,
  maxZoom: 19,
  preferCanvas: true,
});
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  attribution: "© OpenStreetMap contributors",
  maxZoom: 19,
}).addTo(map);

// ─── Looks ───────────────────────────────────────────────────────────────────
// Outlines thin out when zoomed out; at town-wide zoom full-weight strokes
// would merge into one black mass and hide the group colours.
const strokeScale = () => (map.getZoom() >= 16 ? 1 : map.getZoom() === 15 ? 0.6 : 0.3);

/** @param {import("./store.js").BuildingFacts} f */
function styleOf(f, inhabited, isSelected) {
  const k = strokeScale();
  const fill = f.group_id ? (groupColor(f.group_id) || NEUTRAL) : null;
  let s;
  if (!inhabited)  s = { color: "#555", weight: 0.6 * k, dashArray: "3 3", fillColor: fill || NEUTRAL, fillOpacity: fill ? 0.22 : 0.12 };
  else if (fill)   s = { color: "#1c1e26", weight: 1 * k, dashArray: null, fillColor: fill, fillOpacity: 0.78 };
  // Inhabited and nobody's: the open work, so it has to stand out from far away.
  else             s = { color: "#1c1e26", weight: 1.6 * k, dashArray: null, fillColor: "#ffffff", fillOpacity: 0.95 };
  if (f.is_priority) s = { ...s, color: GOLD, weight: Math.max(2, 3.5 * k), dashArray: "6 4" };
  if (isSelected)    s = { ...s, color: "#0b5fff", weight: 4, dashArray: null };
  return s;
}
const styleFor = (id) => styleOf(facts(id), isInhabited(id), id === selected);

function restyle(ids) {
  for (const id of ids) {
    const layer = layersById.get(id);
    if (!layer) continue;
    layer.setStyle(styleFor(id));
    bindBadge(id, layer);
  }
}

function bindBadge(id, layer) {
  layer.unbindTooltip();
  if (facts(id).note) {
    layer.bindTooltip("", { permanent: true, direction: "center", className: "note-badge" });
  }
}

// ─── Targets ─────────────────────────────────────────────────────────────────
const isGroup = (t) => t[0] !== "·";
const targetColor = () => (isGroup(target) ? groupColor(target) : NEUTRAL);
/** What the tool in hand does: the chosen target, except that the eraser always frees. */
const aim = () => (tool === "eraser" ? NONE : target);

/** The op that brings `ids` to the current aim. */
function opFor(ids) {
  const t = aim();
  if (t === UNINHABITED) return { op: "inhabited", ids, value: false };
  if (t === INHABITED)   return { op: "inhabited", ids, value: true };
  return { op: "assign", ids, group_id: t === NONE ? null : t };
}

function alreadyThere(id) {
  const t = aim();
  if (t === UNINHABITED) return !isInhabited(id);
  if (t === INHABITED)   return isInhabited(id);
  return facts(id).group_id === (t === NONE ? null : t);
}

/** What the building would look like after opFor(), for the brush's preview. */
function previewStyle(id) {
  const f = facts(id), t = aim();
  if (t === UNINHABITED) return styleOf(f, false);
  if (t === INHABITED)   return styleOf(f, true);
  return styleOf({ ...f, group_id: t === NONE ? null : t }, isInhabited(id));
}

function act(...ops) {
  try {
    history.push(commit(...ops));
  } catch (e) {
    showToast("Konnte nicht gespeichert werden: " + e.message);
    return;
  }
  restyle(ops.flatMap(op => op.ids ?? [op.building_id]).filter(Boolean));
  showBorders();
  renderTargets();
  if (selected) renderDetail();
}
const showBorders = () => borders.show(state.borders, state.lines.values());

function applyTo(ids) {
  const changed = ids.filter(id => !alreadyThere(id));
  if (changed.length) act(opFor(changed));
  return changed.length;
}

function renderTargets() {
  const perGroup = Object.fromEntries(state.groups.map(g => [g.name, 0]));
  let open = 0, uninhabited = 0;
  for (const b of buildings) {
    if (!isInhabited(b.id)) { uninhabited++; continue; }
    const g = facts(b.id).group_id;
    if (g in perGroup) perGroup[g]++;
    else open++;
  }
  const fmt = (n) => n.toLocaleString("de-DE");
  const rows = [
    ...state.groups.map((g, i) => ({ id: g.name, label: g.label, color: groupColor(g.name), count: perGroup[g.name], key: i < 9 ? String(i + 1) : "" })),
    { id: NONE, label: "Keine Gruppe", count: open, key: "0", cls: "none", title: "Bewohnte Gebäude, die noch niemandem gehören" },
    { id: UNINHABITED, label: "Nicht bewohnt", count: uninhabited, key: "N", cls: "uninhabited sep" },
    { id: INHABITED, label: "Bewohnt", count: buildings.length - uninhabited, key: "B", cls: "inhabited" },
  ];
  const list = document.getElementById("target-list");
  list.replaceChildren(...rows.map(r => {
    const b = document.createElement("button");
    b.className = `target ${r.cls ?? ""}${r.id === target ? " active" : ""}`;
    if (r.color) b.style.setProperty("--swatch", r.color);
    if (r.title) b.title = r.title;
    b.innerHTML = `<span class="swatch"></span><span class="name"></span><span class="count">${fmt(r.count)}</span><kbd>${r.key}</kbd>`;
    b.querySelector(".name").textContent = r.label;
    b.addEventListener("click", () => setTarget(r.id));
    if (isGroup(r.id)) b.addEventListener("dblclick", () => document.getElementById("group-rename").select());
    return b;
  }));
  const select = document.getElementById("detail-group");
  select.replaceChildren(new Option("Keine Gruppe", ""), ...state.groups.map(g => new Option(g.label, g.name)));
  if (selected) select.value = facts(selected).group_id ?? "";
  renderAccess();
}

// ─── The list of groups ──────────────────────────────────────────────────────
/** A usable label from what was typed, or null (and a toast saying why). */
function cleanLabel(raw, exceptName) {
  const label = raw.trim().replace(/\s+/g, " ");
  if (!label) return null;
  if (label.length > 40 || label.includes("|") || label.startsWith("·")) {
    showToast("Höchstens 40 Zeichen, ohne | und ohne · am Anfang");
    return null;
  }
  if (state.groups.some(g => g.name !== exceptName && g.label.toLowerCase() === label.toLowerCase())) {
    showToast(`„${label}“ gibt es schon`);
    return null;
  }
  return label;
}

function addGroup(raw) {
  const label = cleanLabel(raw);
  if (!label) return false;
  // The key is the first name the group had. A renamed group may still hold that key.
  const names = new Set(state.groups.map(g => g.name));
  let name = label;
  for (let n = 2; names.has(name); n++) name = `${label} #${n}`;
  // The lowest free slot: a new group takes the place and colour a deleted one left.
  const taken = new Set(state.groups.map(g => g.slot));
  let slot = 0;
  while (taken.has(slot)) slot++;
  act({ op: "group", name, slot, label });
  setTarget(name);
  return true;
}

/** Only the label changes; buildings, marks and amounts keep pointing at the key. */
function renameGroup(name, raw) {
  const group = state.groups.find(g => g.name === name);
  const label = cleanLabel(raw, name);
  if (label && label !== group.label) act({ op: "group", name, slot: group.slot, label });
  else renderAccess();   // puts the old text back
}

function removeGroup(name) {
  const label = groupLabel(name);
  const ids = buildings.filter(b => facts(b.id).group_id === name).map(b => b.id);
  const access = [...state.access].map(k => k.split("|")).filter(pair => pair.includes(name));
  target = NONE;
  act(
    ...(ids.length ? [{ op: "assign", ids, group_id: null }] : []),
    ...access.map(([group_id, granted_group_id]) => ({ op: "access", group_id, granted_group_id, value: false })),
    { op: "group", name, slot: null },
  );
  const freed = ids.length ? `, ${ids.length.toLocaleString("de-DE")} Gebäude sind wieder frei` : "";
  showToast(`„${label}“ gelöscht${freed}. Strg+Z holt sie zurück.`);
}

function setTarget(t) {
  target = t;
  localStorage.setItem("adminTarget", t);
  renderTargets();
  redrawArea();
}

// ─── Access between groups ───────────────────────────────────────────────────
function renderAccess() {
  const section = document.getElementById("access-section");
  section.hidden = !isGroup(target);
  if (section.hidden) return;
  const rename = document.getElementById("group-rename");
  if (document.activeElement !== rename) rename.value = groupLabel(target);
  document.getElementById("access-row").replaceChildren(
    ...state.groups.filter(g => g.name !== target).map(g => {
      const on = state.access.has(`${target}|${g.name}`);
      const b = document.createElement("button");
      b.className = "access-chip" + (on ? " active" : "");
      b.style.setProperty("--swatch", groupColor(g.name));
      b.textContent = g.label;
      b.setAttribute("aria-pressed", on);
      b.addEventListener("click", () => act({ op: "access", group_id: target, granted_group_id: g.name, value: !on }));
      return b;
    })
  );
}

// ─── Tools ───────────────────────────────────────────────────────────────────
function setTool(t) {
  if (tool === "area" && t !== "area") cancelArea();
  anchor = reach = null;
  tool = t;
  document.querySelectorAll(".tool").forEach(b => b.classList.toggle("active", b.dataset.tool === t));
  document.getElementById("tool-hint").textContent = HINTS[t === "border" && free ? "free" : t];
  document.getElementById("border-mode").hidden = t !== "border";
  document.getElementById("brush-size").hidden = t !== "brush" && t !== "eraser";
  document.getElementById("target-section").classList.toggle("idle", t === "hand" || t === "eraser" || t === "border");
  document.body.dataset.tool = t;
  if (t === "area" || t === "border") map.doubleClickZoom.disable(); else map.doubleClickZoom.enable();
  if (t === "border") map.boxZoom.disable(); else map.boxZoom.enable();   // Shift belongs to the tool
  brush.refreshDragPolicy();
  redrawBorderTool();
}

function onBuildingClick(id) {
  if (tool === "hand") select(id);
  else if (tool === "single") {
    // A second click takes a group back; for inhabited/not there is the other target.
    if (isGroup(target) && facts(id).group_id === target) act({ op: "assign", ids: [id], group_id: null });
    else applyTo([id]);
  }
}

// Brush: show each hit at once, write the whole stroke as one op.
let stroke = [];
const brush = setupBrush(map, {
  isActive: () => tool === "brush" || tool === "eraser",
  onHit: (id) => {
    if (alreadyThere(id)) return;
    stroke.push(id);
    layersById.get(id)?.setStyle(previewStyle(id));
  },
  onStrokeEnd: () => {
    const ids = stroke;
    stroke = [];
    if (ids.length) act(opFor(ids));
  },
  layersById,
  minZoom: MIN_BRUSH_ZOOM,
  radiusPx: () => brushRadius,
  onZoomBlocked: () => showToast("Zum Malen näher heranzoomen, oder die Fläche benutzen"),
});

const range = document.getElementById("brush-range");
function setBrushRadius(r) {
  brushRadius = r;
  range.value = r;
  document.getElementById("brush-out").textContent = `${r} px`;
  localStorage.setItem("adminBrush", r);
}
range.addEventListener("input", () => setBrushRadius(+range.value));

// ─── Area: outline a quarter corner by corner ────────────────────────────────
let corners = [];               // LatLng[]
let cursor = null;              // LatLng under the mouse while drawing
// Own pane above the buildings, so outlines drawn later never cover it.
map.createPane("area").style.zIndex = 450;
const areaRenderer = L.svg({ pane: "area" });
const areaLayer = L.layerGroup().addTo(map);

function insideCorners(ring) {
  if (ring.length < 3) return [];
  const pts = ring.map(p => [p.lat, p.lng]);
  return buildings.filter(({ center: [y, x] }) => {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [yi, xi] = pts[i], [yj, xj] = pts[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }).map(b => b.id);
}

function redrawArea() {
  areaLayer.clearLayers();
  if (tool !== "area" || !corners.length) return;
  const color = targetColor();
  const ring = cursor ? [...corners, cursor] : corners;
  const none = { interactive: false, pane: "area", renderer: areaRenderer };
  if (ring.length >= 3) L.polygon(ring, { ...none, stroke: false, fillColor: color, fillOpacity: 0.3 }).addTo(areaLayer);
  L.polyline(ring, { ...none, color: "#0b0d14", weight: 2.5 }).addTo(areaLayer);
  if (ring.length >= 3) L.polyline([ring.at(-1), ring[0]], { ...none, color: "#0b0d14", weight: 1.5, dashArray: "4 5" }).addTo(areaLayer);
  corners.forEach((c, i) => L.circleMarker(c, {
    ...none, radius: i === 0 ? 7 : 4, color: "#0b0d14", weight: 2, fillColor: i === 0 ? color : "#fff", fillOpacity: 1,
  }).addTo(areaLayer));

  const n = insideCorners(ring).length;
  document.getElementById("tool-hint").textContent = ring.length < 3
    ? HINTS.area
    : `${n.toLocaleString("de-DE")} Gebäude in der Fläche. Doppelklick oder Enter schließt, Esc bricht ab.`;
}

function closeArea() {
  if (corners.length < 3) return;
  const ids = insideCorners(corners);
  cancelArea();
  const n = applyTo(ids);
  showToast(n ? `${n.toLocaleString("de-DE")} Gebäude gesetzt` : "Dort war schon alles so");
}

function cancelArea() {
  corners = [];
  cursor = null;
  areaLayer.clearLayers();
  document.getElementById("tool-hint").textContent = HINTS[tool];
}

map.on("click", (e) => {
  if (tool !== "area") return;
  const here = map.latLngToContainerPoint(e.latlng);
  const dist = (c) => here.distanceTo(map.latLngToContainerPoint(c));
  if (corners.length >= 3 && dist(corners[0]) < CLOSE_PX) return closeArea();
  if (corners.length && dist(corners.at(-1)) < 3) return;    // the second click of a double click
  corners.push(e.latlng);
  redrawArea();
});
map.on("dblclick", () => { if (tool === "area") closeArea(); });

let frame = 0;
map.on("mousemove", (e) => {
  if (tool !== "area" || !corners.length) return;
  cursor = e.latlng;
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(redrawArea);
});

// ─── Border: a marker line along the streets ─────────────────────────────────
// A point of the line is a street node, or with free drawing any place: { node: number|null, at: [lat, lng] }.
let anchor = null;              // the point the line continues from
let reach = null;               // the point under the mouse
let erasing = false;            // Shift held: the stretch is taken away instead
let free = false;               // straight lines from click to click instead of following the streets
let network;                    // every street as a thin line, shown while the tool is in hand
const borderDraft = L.layerGroup().addTo(map);
// Property boundaries to trace when drawing freely. Bavaria's survey office only serves them close up.
const parcels = L.tileLayer.wms("https://geoservices.bayern.de/od/wms/alkis/v1/parzellarkarte", {
  layers: "by_alkis_parzellarkarte_umr_schwarz", format: "image/png", transparent: true,
  minZoom: 17, maxZoom: 19, opacity: 0.8,
  attribution: "Grundstücke © Bayerische Vermessungsverwaltung, CC BY 4.0",
});

const samePoint = (a, b) => a.at[0] === b.at[0] && a.at[1] === b.at[1];
const px = (latlng) => map.latLngToContainerPoint(latlng);

/** The point a click at `latlng` means, or null where the streets are too far away to follow. */
function pointAt(latlng) {
  const node = streets.nearest(latlng, map, free ? CORNER_PX : undefined);
  if (node !== null) return { node, at: streets.at(node) };
  if (!free) return null;
  const here = px(latlng);
  for (const pts of state.lines.values()) {
    for (const corner of pts) if (px(corner).distanceTo(here) <= CORNER_PX) return { node: null, at: corner };
  }
  return { node: null, at: [latlng.lat, latlng.lng] };
}

/** The freely drawn line under a click, by id. */
function lineAt(latlng) {
  const here = px(latlng);
  for (const [id, pts] of state.lines) {
    for (let i = 1; i < pts.length; i++) {
      if (L.LineUtil.pointToSegmentDistance(here, px(pts[i - 1]), px(pts[i])) <= HIT_PX) return id;
    }
  }
  return null;
}

function redrawBorderTool() {
  borderDraft.clearLayers();
  if (tool === "border" && free) parcels.addTo(map); else parcels.remove();
  if (tool !== "border") { network?.remove(); return; }
  const none = { interactive: false, pane: "area", renderer: areaRenderer };
  network ??= L.polyline(streets.lines(), { ...none, color: "#0b5fff", weight: 1.5, opacity: 0.4 });
  network.addTo(map);
  const color = erasing ? "#e5484d" : "#0b5fff";
  const draft = { ...none, color, weight: 7, opacity: 0.75, lineCap: "round" };
  if (anchor && reach && !samePoint(anchor, reach)) {
    if (free) L.polyline([anchor.at, reach.at], draft).addTo(borderDraft);
    else if (anchor.node !== null) {
      const way = streets.route(anchor.node, reach.node);
      if (way) L.polyline(streets.lines(way), draft).addTo(borderDraft);
    }
  }
  if (reach) L.circleMarker(reach.at, { ...none, radius: 5, color, weight: 2, fillColor: "#fff", fillOpacity: 1 }).addTo(borderDraft);
  if (anchor) L.circleMarker(anchor.at, { ...none, radius: 7, color: "#0b0d14", weight: 2, fillColor: color, fillOpacity: 1 }).addTo(borderDraft);
}

map.on("click", (e) => {
  if (tool !== "border") return;
  const shift = e.originalEvent.shiftKey;
  const hit = shift ? lineAt(e.latlng) : null;
  if (hit) return act({ op: "line", id: hit, pts: null });
  const point = pointAt(e.latlng);
  if (!point) return;
  // A click on the last point puts the pen down. So does a street click after a free corner: no street leads there.
  if (!anchor || samePoint(point, anchor) || (!free && anchor.node === null)) {
    anchor = anchor && samePoint(point, anchor) ? null : point;
    return redrawBorderTool();
  }
  if (free) {
    if (!shift) act({ op: "line", id: crypto.randomUUID().replaceAll("-", "").slice(0, 12), pts: [anchor.at, point.at] });
  } else {
    const way = streets.route(anchor.node, point.node);
    if (!way) return showToast("Zwischen den beiden Punkten gibt es keinen Weg entlang der Straßen");
    const ids = way.filter(id => state.borders.has(id) === shift);
    if (ids.length) act({ op: "border", ids, value: !shift });
  }
  anchor = point;
  redrawBorderTool();
});
map.on("mousemove", (e) => {
  if (tool !== "border") return;
  const point = pointAt(e.latlng);
  if (e.originalEvent.shiftKey === erasing && (point && reach ? samePoint(point, reach) : point === reach)) return;
  reach = point;
  erasing = e.originalEvent.shiftKey;
  redrawBorderTool();
});
document.querySelectorAll("#border-mode button").forEach(b => b.addEventListener("click", () => {
  free = !!b.dataset.free;
  document.querySelectorAll("#border-mode button").forEach(x => x.classList.toggle("active", x === b));
  document.getElementById("tool-hint").textContent = HINTS[free ? "free" : "border"];
  reach = null;
  redrawBorderTool();
}));
for (const type of ["keydown", "keyup"]) window.addEventListener(type, (e) => {
  if (e.key !== "Shift" || tool !== "border") return;
  erasing = e.shiftKey;
  redrawBorderTool();
});

// ─── Building card ───────────────────────────────────────────────────────────
function select(id) {
  const before = selected;
  selected = id;
  restyle([before, id].filter(Boolean));
  renderDetail();
}

function renderDetail() {
  const card = document.getElementById("detail");
  card.hidden = !selected;
  if (!selected) return;
  const f = facts(selected);
  const b = buildings.find(x => x.id === selected);
  const name = b.feature.properties.name;
  document.getElementById("detail-meta").textContent =
    `${name ? name + " · " : ""}OSM-Typ „${typeOf(selected)}“ · ${selected}`;
  document.getElementById("detail-group").value = f.group_id ?? "";
  document.getElementById("detail-inhabited").checked = isInhabited(selected);
  document.getElementById("detail-priority").checked = f.is_priority;
  const note = document.getElementById("detail-note");
  if (document.activeElement !== note) note.value = f.note ?? "";
}

function wireDetail() {
  const group = document.getElementById("detail-group");
  group.addEventListener("change", () => act({ op: "assign", ids: [selected], group_id: group.value || null }));
  document.getElementById("detail-inhabited").addEventListener("change", (e) =>
    act({ op: "inhabited", ids: [selected], value: e.target.checked }));
  document.getElementById("detail-priority").addEventListener("change", (e) =>
    act({ op: "priority", ids: [selected], value: e.target.checked }));
  const note = document.getElementById("detail-note");
  note.addEventListener("change", () => {
    const text = note.value.trim() || null;
    if (text !== facts(selected).note) act({ op: "note", building_id: selected, note: text });
  });
  document.getElementById("detail-close").addEventListener("click", () => select(null));
}

// ─── Undo ────────────────────────────────────────────────────────────────────
function undo() {
  const ops = history.pop();
  if (!ops) { showToast("Nichts rückgängig zu machen"); return; }
  commit(...ops);
  if (isGroup(target) && !groupColor(target)) target = NONE;   // the undone step had added this group
  restyle(ops.flatMap(op => op.ids ?? [op.building_id]).filter(Boolean));
  showBorders();
  renderTargets();
  if (selected) renderDetail();
}

// ─── Keys ────────────────────────────────────────────────────────────────────
const TOOL_KEYS = { a: "hand", e: "single", p: "brush", r: "eraser", f: "area", g: "border" };
window.addEventListener("keydown", (e) => {
  // The brush slider keeps focus after dragging; letters mean nothing to it.
  if (e.target.matches("textarea, select, input:not([type=range])") || document.querySelector("dialog[open]")) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === "z") { e.preventDefault(); undo(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (TOOL_KEYS[k]) setTool(TOOL_KEYS[k]);
  else if (k >= "1" && k <= "9" && state.groups[+k - 1]) setTarget(state.groups[+k - 1].name);
  else if (k === "0") setTarget(NONE);
  else if (k === "n") setTarget(UNINHABITED);
  else if (k === "b") setTarget(INHABITED);
  else if (tool === "area" && k === "enter") closeArea();
  else if (tool === "area" && k === "escape") cancelArea();
  else if (tool === "area" && k === "backspace") { corners.pop(); redrawArea(); }
  else if (tool === "border" && k === "escape") { anchor = null; redrawBorderTool(); }
  else if (k === "escape" && selected) select(null);
});

document.querySelectorAll(".tool").forEach(b => b.addEventListener("click", () => setTool(b.dataset.tool)));
document.getElementById("undo-btn").addEventListener("click", undo);
document.getElementById("group-add").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = document.getElementById("group-name");
  if (addGroup(input.value)) input.value = "";
});
document.getElementById("group-remove").addEventListener("click", () => removeGroup(target));
const renameInput = document.getElementById("group-rename");
renameInput.addEventListener("change", () => renameGroup(target, renameInput.value));
renameInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") renameInput.value = groupLabel(target);
  if (e.key === "Enter" || e.key === "Escape") renameInput.blur();
});
// Leaving the tab: send what is waiting now instead of after the next keystroke.
document.addEventListener("visibilitychange", () => { if (document.hidden) drain(); });

// ─── Boot ────────────────────────────────────────────────────────────────────
window.addEventListener("load", () => window.lucide?.createIcons());

(async () => {
  const key = await askForKey(sessionStorage.getItem("key:admin"), role => role === "admin", roleOf);
  sessionStorage.setItem("key:admin", key);
  useKey(key, "admin");
  setupSyncChip("sync-chip", { always: true });

  let source;
  try {
    [source, buildings, streets] = await Promise.all([load(), loadBuildings(), loadStreets()]);
  } catch (e) {
    document.getElementById("tool-hint").textContent = `Daten konnten nicht geladen werden (${e.message}). Seite neu laden.`;
    return;
  }
  if (source.from === "cache") {
    const at = new Date(source.at).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
    showToast(`Keine Verbindung. Stand vom ${at}`);
  }

  culler = createCuller(map, {
    features: buildings,
    layersById,
    layerGroup: L.layerGroup().addTo(map),
    styleFor,
    onLayerCreated: (id, layer) => {
      layer.on("click", () => onBuildingClick(id));
      bindBadge(id, layer);
    },
  });
  let scale = strokeScale();
  map.on("zoomend", () => {
    if (strokeScale() === scale) return;
    scale = strokeScale();
    culler.refresh();
  });
  if (isGroup(target) && !groupColor(target)) target = NONE;   // remembered from before it was deleted
  borders = borderLayer(map, streets, 440);   // above the buildings, below the tools' own drawings
  showBorders();
  wireDetail();
  setupSaves();
  setBrushRadius(brushRadius);
  renderTargets();
  setTool("hand");
})();
