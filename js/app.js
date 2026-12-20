// js/app.js — the map a group carries through its streets.
import { groupNames, groupLabel, DAYS } from "./groups.js";
import { state, facts, annKey, amountKey, commit, load, useKey, roleOf } from "./store.js";
import { loadBuildings, isInhabited } from "./buildings.js";
import { setupBrush } from "./brush.js";
import { createCuller } from "./map-util.js";
import { loadStreets, borderLayer } from "./streets.js";
import { setupSyncChip } from "./sync-chip.js";
import { showToast, askForKey } from "./ui.js";
import { drawSharepic, pictureFile, sharePicture } from "./sharepic.js";
import { showOverview } from "./overview.js";

const MIN_ZOOM = 16;
const BRUSH_RADIUS_PX = 40;
const NEUTRAL_FILL = "#9aa3b5"; // marked with "!" but not painted
// A garage or shed counts as part of a house this near (centre to centre).
const ANNEX_OF_HOUSE_M = 45;
// One that the admin left unassigned still reads as mine when it stands this close to my house.
const ANNEX_UNASSIGNED_M = 25;

// ─── State ───────────────────────────────────────────────────────────────────
let mode = "idle";          // idle | brush | erase
let currentDay = 1;
let currentPeriod = localStorage.getItem("currentPeriod") || "morning";
let groupId = "";
let allowedGroups = new Set();  // groups whose territory I can paint
// Garages, sheds and the like in my territory: building id → the house they
// belong to (null = none near enough). They are never rung at, but they must
// not look like somebody else's or like a house I forgot.
let houseOf = new Map();
let annexesOf = new Map();      // house id → its garages and sheds
let territories = false;        // has the admin assigned anything yet?
const undoStack = [];           // one entry per action: the ops that undo it
/** @type {import("./buildings.js").Building[]} */
let buildings = [];
const layersById = new Map();
let culler;
let borders;                    // the border line, once there is a border to show
let tapTimer;                   // a tap on a house, waiting to see whether a second one follows

const own = (id) => state.annotations.get(annKey(id, groupId));

// ─── Map ─────────────────────────────────────────────────────────────────────
const map = L.map("map", {
  center: [48.4689, 11.9376],
  zoom: 16,
  zoomControl: false,
  attributionControl: true,
  maxZoom: 19
});
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  attribution: "© OpenStreetMap contributors",
  maxZoom: 19,
  className: "base-map",          // toned down in the stylesheet: the buildings carry the information
}).addTo(map);
L.control.zoom({ position: "topright" }).addTo(map);

// ─── Group setup ─────────────────────────────────────────────────────────────
// Soft password protection: the first 4 chars of the group name (lowercased)
// must be entered to pick a group. Not real security — just enough friction
// that a member doesn't accidentally tap into the wrong group's data.
function requiredPasswordFor(name) {
  return name.slice(0, 4).toLowerCase();
}

function setupGroup() {
  const stored = localStorage.getItem("groupId");
  if (stored && groupNames().includes(stored)) {
    setGroup(stored);
  } else {
    showGroupModal();
  }
}
function showGroupModal() {
  // Without a group there is no map to go back to.
  document.getElementById("group-back").classList.toggle("hidden", !groupId);
  document.getElementById("group-modal").classList.remove("hidden");
}
function renderGroupList() {
  const c = document.getElementById("group-list");
  c.innerHTML = "";
  groupNames().forEach(name => {
    const b = document.createElement("button");
    b.className = "group-option";
    b.textContent = groupLabel(name);
    b.addEventListener("click", () => tryPickGroup(name));
    c.appendChild(b);
  });
}

function tryPickGroup(name) {
  const required = requiredPasswordFor(groupLabel(name));
  const entered = prompt(`Passwort für „${groupLabel(name)}" (Hinweis: 4 Buchstaben):`);
  if (entered == null) return; // cancelled
  if (entered.toLowerCase().trim() !== required) {
    showToast("Falsches Passwort");
    return;
  }
  localStorage.setItem("groupId", name);
  setGroup(name);
}
function setGroup(name) {
  groupId = name;
  undoStack.length = 0;
  document.getElementById("group-modal").classList.add("hidden");
  document.getElementById("group-label").textContent = groupLabel(groupId);
  deriveFromState();
}
document.getElementById("group-chip").addEventListener("click", showGroupModal);
document.getElementById("group-back").addEventListener("click", () => document.getElementById("group-modal").classList.add("hidden"));

// ─── Day picker ──────────────────────────────────────────────────────────────
function renderDayPicker() {
  const c = document.getElementById("day-picker");
  c.innerHTML = "";
  DAYS.forEach(d => {
    const b = document.createElement("button");
    b.className = "day-btn" + (d.n === currentDay ? " active" : "");
    b.dataset.day = d.n;
    b.style.setProperty("--day-color", d.color);
    b.style.setProperty("--day-ink", inkOn(d.color));
    b.textContent = d.n;
    b.addEventListener("click", () => {
      currentDay = d.n;
      document.querySelectorAll(".day-btn").forEach(x => x.classList.remove("active"));
      b.classList.add("active");
    });
    c.appendChild(b);
  });
}

// ─── What the loaded data means for this group ───────────────────────────────
function deriveFromState() {
  allowedGroups = new Set([groupId]);
  for (const pair of state.access) {
    const [group, granted] = pair.split("|");
    if (group === groupId) allowedGroups.add(granted);
  }
  territories = [...state.buildings.values()].some(f => f.group_id);
  findAnnexes();
  if (culler) {
    culler.refresh();
    for (const [id, layer] of layersById) bindBadge(id, layer);
  }
  showBorders();
  updateProgress();
}

function findAnnexes() {
  houseOf = new Map();
  annexesOf = new Map();
  if (!territories) return;
  const houses = buildings.filter(b => isInhabited(b.id) && isAllowed(b.id));
  const metresPerLng = 111320 * Math.cos(48.47 * Math.PI / 180);
  for (const b of buildings) {
    if (isInhabited(b.id)) continue;
    const g = facts(b.id).group_id;
    if (g && !allowedGroups.has(g)) continue;       // another group's
    let house = null, metres = Infinity;
    for (const h of houses) {
      const d = Math.hypot((h.center[0] - b.center[0]) * 111320, (h.center[1] - b.center[1]) * metresPerLng);
      if (d < metres) { metres = d; house = h; }
    }
    if (!g && metres > ANNEX_UNASSIGNED_M) continue;
    const parent = metres <= ANNEX_OF_HOUSE_M ? house.id : null;
    houseOf.set(b.id, parent);
    if (parent) annexesOf.set(parent, [...(annexesOf.get(parent) ?? []), b.id]);
  }
}

// The streets are only fetched once the admin has drawn a border.
async function showBorders() {
  if (!state.borders.size && !state.lines.size && !borders) return;
  borders ??= loadStreets().then(streets => borderLayer(map, streets, 450));
  (await borders).show(state.borders, state.lines.values());
}

/** Two hex colours mixed, t = share of the second. */
const mix = (a, b, t) => "#" + [1, 3, 5].map(i =>
  Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - t) + parseInt(b.slice(i, i + 2), 16) * t).toString(16).padStart(2, "0")
).join("");

/** Black or white, whichever reads better on the colour. */
const inkOn = (hex) => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 110 ? "#1c1e26" : "#fff";
};

function isAllowed(buildingId) {
  // Before any territories are configured, fall back to allowing everything
  // so the app stays usable. Once the admin has assigned anything, we gate.
  if (!territories) return true;
  const g = facts(buildingId).group_id;
  return !!g && allowedGroups.has(g);
}

function buildingStyle(id) {
  const ann = own(id);
  const allowed = isAllowed(id);
  const prio = facts(id).is_priority && allowed;   // only emphasise in own territory

  let base;
  if (ann) {
    // Own annotation always wins.
    const fill = ann.color || NEUTRAL_FILL;
    base = { color: "#555", weight: 1.5, fillColor: fill, fillOpacity: 0.85 };
  } else if (allowed && isInhabited(id)) {
    // My territory, unpainted — highlighted "available".
    base = { color: "#555", weight: 1.5, fillColor: "#eef2fb", fillOpacity: 0.6 };
  } else if (houseOf.has(id)) {
    // A garage or shed of mine: follows its house, greyer and with a thinner line.
    const done = own(houseOf.get(id))?.color;
    base = done
      ? { color: "#777", weight: 1, fillColor: mix(done, NEUTRAL_FILL, 0.55), fillOpacity: 0.75 }
      : { color: "#777", weight: 1, fillColor: "#d5d9e2", fillOpacity: 0.6 };
  } else {
    // Other territory or unassigned: a pale block, exactly as far as the building goes.
    base = { color: "#c3c6ce", weight: 0.5, fillColor: "#ecedf0", fillOpacity: 0.9 };
  }

  if (prio) {
    // Eye-catching: thick gold dashed border + slightly bumped opacity
    // so the building reads as "don't miss this one".
    return {
      ...base,
      color: "#ffc107",
      weight: 3.5,
      dashArray: "6 4",
      fillOpacity: Math.max(base.fillOpacity, 0.7),
    };
  }
  return base;
}

function bindBadge(id, layer) {
  layer.unbindTooltip();
  const parts = [];
  if (own(id)?.is_attention) parts.push("!");
  if (facts(id).note) parts.push("💬");
  if (parts.length === 0) return;
  layer.bindTooltip(parts.join(" "), { permanent: true, className: "comment-badge", direction: "center" });
}

function redraw(id) {
  const layer = layersById.get(id);
  if (!layer) return;
  layer.setStyle(buildingStyle(id));
  bindBadge(id, layer);
  for (const annex of annexesOf.get(id) ?? []) layersById.get(annex)?.setStyle(buildingStyle(annex));
}

/** Apply a change, remember how to undo it, show it. */
function act(id, ...ops) {
  try {
    undoStack.push(commit(...ops));
  } catch (e) {
    showToast("Konnte nicht gespeichert werden: " + e.message);
    return false;
  }
  redraw(id);
  updateProgress();
  return true;
}

// ─── Brush / Erase (called once per building per stroke by the brush) ──────
function paintBuilding(id) {
  // Block painting outside the group's permitted territory, and on
  // garages and the like: a swipe down a street should count houses only.
  if (!isAllowed(id) || !isInhabited(id)) return;
  // Tag-Sperre: brush ignoriert bereits markierte Häuser, egal welcher Tag
  if (own(id)) return;

  const day = DAYS.find(d => d.n === currentDay);
  const ok = act(id, {
    op: "mark", building_id: id, group_id: groupId,
    day: currentDay, period: currentPeriod, color: day.color, is_attention: false
  });
  if (ok && navigator.vibrate) navigator.vibrate(8);
}

function eraseBuilding(id) {
  const existing = own(id);
  // Tag-Sperre: erase nur eigenen Tag
  if (!existing || existing.day !== currentDay || !existing.color) return;

  // A "!" keeps the row alive; only the colour goes.
  const ok = existing.is_attention
    ? act(id, { op: "mark", ...existing, color: null })
    : act(id, { op: "unmark", building_id: id, group_id: groupId });
  if (ok && navigator.vibrate) navigator.vibrate(8);
}

// ─── Brush wiring ────────────────────────────────────────────────────────────
function isEditMode() { return mode !== "idle"; }

const brush = setupBrush(map, {
  isActive: () => mode === "brush" || mode === "erase",
  onHit: (id) => (mode === "brush" ? paintBuilding(id) : eraseBuilding(id)),
  layersById,
  minZoom: MIN_ZOOM,
  radiusPx: () => BRUSH_RADIUS_PX,
  onZoomBlocked: () => showToast(`Zoom näher heran (mind. Stufe ${MIN_ZOOM})`),
});

// ─── The sheet for one house ─────────────────────────────────────────────────
function openDetailDialog(id) {
  const dlg = document.getElementById("detail-dialog");
  const ann = own(id) || null;
  // "Besucht" stands for the visit already recorded, or sets one for the day
  // and half day chosen in the bar.
  const visit = ann?.color
    ? { day: ann.day, period: ann.period, color: ann.color }
    : { day: currentDay, period: currentPeriod, color: DAYS.find(d => d.n === currentDay).color };
  const draft = { visited: !!ann?.color, is_attention: ann?.is_attention ?? false };

  const visited = document.getElementById("detail-visited");
  const attention = document.getElementById("detail-attention");
  visited.style.setProperty("--day-color", visit.color);
  visited.style.setProperty("--day-ink", inkOn(visit.color));
  document.getElementById("detail-visited-label").textContent =
    `Besucht · Tag ${visit.day}, ${visit.period === "morning" ? "vor Mittag" : "nach Mittag"}`;
  const show = () => {
    visited.setAttribute("aria-pressed", draft.visited);
    attention.setAttribute("aria-pressed", draft.is_attention);
  };
  visited.onclick = () => { draft.visited = !draft.visited; show(); };
  attention.onclick = () => { draft.is_attention = !draft.is_attention; show(); };
  show();

  // The note belongs to the building, not to this group: the admin and
  // every group that may paint here read and edit the same text.
  const ta = document.getElementById("detail-comment");
  ta.value = facts(id).note ?? "";

  dlg.classList.remove("hidden");

  // What the sheet shows when it closes is what is saved, whichever way it
  // closes. "Rückgängig" takes it back.
  const close = () => {
    dlg.classList.add("hidden");
    saveDetail(id, ann, visit, draft, ta.value.trim() || null);
  };
  document.getElementById("detail-done").onclick = close;
  dlg.onclick = (e) => { if (e.target === dlg) close(); };
}

function saveDetail(id, prev, visit, draft, note) {
  const ops = [];
  if (!draft.visited && !draft.is_attention) {
    if (prev) ops.push({ op: "unmark", building_id: id, group_id: groupId });
  } else if (!prev || !!prev.color !== draft.visited || prev.is_attention !== draft.is_attention) {
    ops.push({
      op: "mark", building_id: id, group_id: groupId,
      // A visit carries its own day; a "!" alone keeps the day it was set on.
      day: draft.visited ? visit.day : prev?.day ?? currentDay,
      period: draft.visited ? visit.period : prev?.period ?? currentPeriod,
      color: draft.visited ? visit.color : null, is_attention: draft.is_attention
    });
  }
  if (note !== facts(id).note) ops.push({ op: "note", building_id: id, note });
  if (!ops.length) return;
  if (act(id, ...ops) && navigator.vibrate) navigator.vibrate(10);
}

// ─── Amount dialog ───────────────────────────────────────────────────────────
function parseEuros(text) {
  const cleaned = text.replace(/\s|€/g, "").replace(",", ".");
  if (!cleaned) return 0;
  const n = parseFloat(cleaned);
  if (!isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}
function formatEuros(cents) {
  if (!cents) return "";
  return (cents / 100).toFixed(2).replace(".", ",");
}

function openAmountDialog() {
  if (!groupId) { showToast("Erst Gruppe wählen"); return; }
  const dlg = document.getElementById("amount-dialog");
  const ctx = document.getElementById("amount-context");
  const inp = document.getElementById("amount-input");
  const notes = document.getElementById("amount-notes");

  ctx.textContent = `${groupLabel(groupId)} · Tag ${currentDay} · ${currentPeriod === "morning" ? "Vor Mittag" : "Nach Mittag"}`;
  const cur = state.amounts.get(amountKey(groupId, currentDay, currentPeriod));
  inp.value = formatEuros(cur?.amount_cents);
  notes.value = cur?.notes || "";
  // An amount already entered: the picture can be shared again without saving anew.
  const again = document.getElementById("amount-share");
  again.classList.toggle("hidden", !cur?.amount_cents);
  again.onclick = () => { dlg.classList.add("hidden"); openShareDialog(); };

  dlg.classList.remove("hidden");

  document.getElementById("amount-save").onclick = () => {
    const cents = parseEuros(inp.value);
    if (cents === null) { showToast("Ungültiger Betrag"); return; }
    try {
      commit({
        op: "amount", group_id: groupId, day: currentDay, period: currentPeriod,
        amount_cents: cents, notes: notes.value.trim() || null
      });
    } catch (e) {
      showToast("Konnte nicht gespeichert werden: " + e.message);
      return;
    }
    showToast("Gespeichert");
    dlg.classList.add("hidden");
    if (cents) openShareDialog();
  };
  document.getElementById("amount-cancel").onclick = () => dlg.classList.add("hidden");
}

// ─── Sharepic ────────────────────────────────────────────────────────────────
// After the morning's amount: the morning. After the afternoon's: the whole day.
async function openShareDialog() {
  const wholeDay = currentPeriod === "afternoon";
  const day = DAYS.find(d => d.n === currentDay);
  const cents = (p) => state.amounts.get(amountKey(groupId, currentDay, p))?.amount_cents || 0;
  const euros = ((cents("morning") + (wholeDay ? cents("afternoon") : 0)) / 100)
    .toLocaleString("de-DE", { style: "currency", currency: "EUR" });
  const houses = [];
  let visited = 0, done = 0;
  for (const b of buildings) {
    const g = facts(b.id).group_id;
    if (!g || !allowedGroups.has(g) || !isInhabited(b.id)) continue;
    const mark = own(b.id);
    const now = !!mark?.color && mark.day === currentDay && (wholeDay || mark.period === "morning");
    if (mark?.color) done++;
    if (now) visited++;
    houses.push({ ring: b.feature.geometry.coordinates[0], visited: !!mark?.color, now });
  }
  const canvas = await drawSharepic({
    title: groupLabel(groupId),
    kicker: `Tag ${currentDay} · ${wholeDay ? "Tagesabschluss" : "Mittag"}`,
    date: new Date().toLocaleDateString("de-DE", { weekday: "long", day: "numeric", month: "long" }),
    figures: [
      { value: String(visited), label: wholeDay ? "Häuser heute" : "Häuser am Vormittag" },
      { value: euros, label: wholeDay ? "gesammelt" : "bis Mittag" },
      { value: `${houses.length ? Math.round(100 * done / houses.length) : 0}%`, label: "vom Gebiet geschafft" },
    ],
    color: day.color,
    nowLabel: wholeDay ? "heute" : "am Vormittag",
    houses,
  });
  const file = await pictureFile(canvas, `sternsinger-tag-${currentDay}-${wholeDay ? "abschluss" : "mittag"}.png`);
  const dlg = document.getElementById("share-dialog");
  document.getElementById("share-preview").replaceChildren(canvas);
  dlg.classList.remove("hidden");
  document.getElementById("share-close").onclick = () => dlg.classList.add("hidden");
  document.getElementById("share-send").onclick = async () => {
    try {
      const how = await sharePicture(file);
      if (how === "saved") showToast("Bild gespeichert");
      if (how !== "cancelled") dlg.classList.add("hidden");
    } catch (e) {
      showToast("Teilen hat nicht geklappt: " + e.message);
    }
  };
}

document.getElementById("amount-btn").addEventListener("click", openAmountDialog);
document.getElementById("overview-btn").addEventListener("click", async () => {
  // The other groups' numbers are as old as the last load: fetch first.
  // Without a connection load() answers with the last state this phone saw.
  let source;
  try {
    source = await load();
  } catch {
    showToast("Der Stand konnte nicht geholt werden");
    return;
  }
  deriveFromState();
  showOverview({ groupId, buildings, source });
});

// ─── Progress ────────────────────────────────────────────────────────────────
// Houses in the territories I may paint, and how many of them I have painted.
// Buildings nobody lives in count on neither side.
function updateProgress() {
  const el = document.getElementById("progress-chip");
  const perColor = new Map();
  let denom = 0, num = 0;
  for (const b of buildings) {
    const g = facts(b.id).group_id;
    if (!g || !allowedGroups.has(g) || !isInhabited(b.id)) continue;
    denom++;
    const color = own(b.id)?.color;
    if (!color) continue;
    num++;
    perColor.set(color, (perColor.get(color) ?? 0) + 1);
  }
  el.classList.toggle("hidden", !denom);
  el.textContent = `${num} von ${denom}`;
  // The line under the name: one stretch per day, as long as its share of the territory.
  document.getElementById("progress-bar").replaceChildren(...DAYS.filter(d => perColor.has(d.color)).map(d => {
    const part = document.createElement("i");
    part.style.width = `${100 * perColor.get(d.color) / denom}%`;
    part.style.background = d.color;
    return part;
  }));
}

// ─── Undo ────────────────────────────────────────────────────────────────────
function undo() {
  const ops = undoStack.pop();
  if (!ops) { showToast("Nichts rückgängig zu machen"); return; }
  commit(...ops);
  ops.forEach(op => redraw(op.building_id));
  if (navigator.vibrate) navigator.vibrate([5, 30, 5]);
  updateProgress();
}

// ─── UI controls ─────────────────────────────────────────────────────────────
document.querySelectorAll(".mode-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    mode = btn.dataset.mode;
    document.querySelectorAll(".mode-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    brush.refreshDragPolicy();
    document.body.classList.toggle("edit-mode", isEditMode());
  });
});
document.getElementById("undo-btn").addEventListener("click", undo);

document.querySelectorAll(".period-btn").forEach(btn => {
  btn.classList.toggle("active", btn.dataset.period === currentPeriod);
  btn.addEventListener("click", () => {
    currentPeriod = btn.dataset.period;
    localStorage.setItem("currentPeriod", currentPeriod);
    document.querySelectorAll(".period-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
  });
});

map.on("dblclick", () => clearTimeout(tapTimer));
map.on("zoom", () => {
  const w = document.getElementById("zoom-warning");
  w.classList.toggle("hidden", map.getZoom() >= MIN_ZOOM || !isEditMode());
});

// ─── Boot ────────────────────────────────────────────────────────────────────
window.addEventListener("load", () => window.lucide?.createIcons());
renderDayPicker();

// The link the groups get ends in #k=<key>. Keep the key, drop it from the
// address bar so a screenshot or a shared tab doesn't carry it along.
function keyFromLink() {
  const m = location.hash.match(/k=([^&]+)/);
  if (!m) return localStorage.getItem("key");
  localStorage.setItem("key", decodeURIComponent(m[1]));
  window.history.replaceState(null, "", location.pathname + location.search);
  return localStorage.getItem("key");
}

(async () => {
  let key = keyFromLink();
  let source;
  for (;;) {
    // Offline with a key from an earlier visit: don't ask, the cached state decides.
    if (!key) key = await askForKey(null, role => role !== null, roleOf);
    useKey(key, "group");
    try {
      [source, buildings] = await Promise.all([load(), loadBuildings()]);
      break;
    } catch (e) {
      if (e.status === 401) { key = null; continue; }
      document.getElementById("load-error").classList.remove("hidden");
      return;
    }
  }
  localStorage.setItem("key", key);
  document.getElementById("auth-gate").classList.add("hidden");
  setupSyncChip("sync-chip");
  if (source.from === "cache") {
    const at = new Date(source.at).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
    showToast(`Keine Verbindung. Stand vom ${at}`);
  }

  culler = createCuller(map, {
    features: buildings,
    layersById,
    layerGroup: L.layerGroup().addTo(map),
    styleFor: buildingStyle,
    onLayerCreated: (id, layer) => {
      layer.on("click", () => {
        if (mode !== "idle") return;
        // Two taps zoom the map. Only a tap that stays alone is meant for the house.
        clearTimeout(tapTimer);
        tapTimer = setTimeout(() => {
          if (map.getZoom() < MIN_ZOOM) {
            showToast(`Zoom näher heran (mind. Stufe ${MIN_ZOOM})`);
            return;
          }
          openDetailDialog(id);
        }, 250);
      });
      bindBadge(id, layer);
    },
    padFactor: 0.3,
    maxLayers: 1000,
  });
  renderGroupList();   // the groups come with the state
  setupGroup();
  brush.refreshDragPolicy();
})();
