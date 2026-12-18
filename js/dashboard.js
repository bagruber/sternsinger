// js/dashboard.js — read+write aggregate view across all groups.
import { state, facts, amountKey, commit, load, useKey, roleOf, fetchExport } from "./store.js";
import { loadBuildings, isInhabited } from "./buildings.js";
import { GROUP_NAMES as GROUPS, DAYS, PERIODS } from "./groups.js";
import { setupSyncChip } from "./sync-chip.js";
import { askForKey } from "./ui.js";

const filter = { day: "all", group: "all", period: "all" };
let allAnnotations = [];
const amounts = () => state.amounts;   // `${group}|${day}|${period}` → { amount_cents, notes }
/** @type {import("./buildings.js").Building[]} */
let buildings = [];
let lastRefreshAt = 0;
let refreshing = false;
let buildingLayer;
let map;

// ─── Map ─────────────────────────────────────────────────────────────────────
function initMap() {
  map = L.map("map", {
    center: [48.4689, 11.9376],
    zoom: 15,
    maxZoom: 19
  });
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "© OpenStreetMap contributors",
    maxZoom: 19
  }).addTo(map);
}

// ─── Filter UI ───────────────────────────────────────────────────────────────
function renderPills(containerId, options, key) {
  const el = document.getElementById(containerId);
  el.innerHTML = "";
  el.appendChild(makePill("Alle", filter[key] === "all", null, () => {
    filter[key] = "all"; renderViews();
  }));
  options.forEach(opt => {
    el.appendChild(makePill(opt.label, filter[key] === opt.id, opt.color, () => {
      filter[key] = opt.id; renderViews();
    }));
  });
}
function makePill(text, active, color, onClick) {
  const b = document.createElement("button");
  b.className = "pill" + (active ? " active" : "");
  b.textContent = text;
  if (color) b.style.setProperty("--pill-accent", color);
  b.addEventListener("click", onClick);
  return b;
}
function renderFilters() {
  renderPills("filter-day", DAYS.map(d => ({ id: String(d.n), label: d.label, color: d.color })), "day");
  renderPills("filter-group", GROUPS.map(g => ({ id: g, label: g })), "group");
  renderPills("filter-period", PERIODS, "period");
}

// ─── Filtering ───────────────────────────────────────────────────────────────
function filteredAnnotations() {
  return allAnnotations.filter(a => {
    if (filter.day !== "all" && String(a.day) !== filter.day) return false;
    if (filter.group !== "all" && a.group_id !== filter.group) return false;
    if (filter.period !== "all" && a.period !== filter.period) return false;
    return true;
  });
}

// ─── Stats / map / list ──────────────────────────────────────────────────────
function renderViews() {
  renderFilters();
  const rows = filteredAnnotations();
  renderSummary(rows);
  renderStats(rows);
  renderSpecialList(rows);
  renderMap(rows);
  renderMobile();
}

// ─── Mobile cards ────────────────────────────────────────────────────────────
// Built from the FULL dataset (not the filtered set) — these are the
// "essentials at a glance" overview that should stay stable regardless of
// what the user pokes at in the filter pills.
function computeProgress() {
  const p = Object.fromEntries(GROUPS.map(g => [g, { painted: 0, assigned: 0 }]));
  for (const b of buildings) {
    const g = facts(b.id).group_id;
    if (p[g] && isInhabited(b.id)) p[g].assigned++;
  }
  allAnnotations.forEach(a => {
    if (!a.color || !p[a.group_id] || !isInhabited(a.building_id)) return;
    if (facts(a.building_id).group_id === a.group_id) p[a.group_id].painted++;
  });
  return p;
}

function computeMoneyByGroup() {
  const m = Object.fromEntries(GROUPS.map(g => [g, 0]));
  for (const [key, v] of amounts()) {
    const [g] = key.split("|");
    if (m[g] != null) m[g] += v.amount_cents || 0;
  }
  return m;
}

function renderMobile() {
  renderMobileOverall();
  renderMobileProgress();
  renderMobileMoney();
}

function renderMobileOverall() {
  const el = document.getElementById("mobile-overall");
  if (!el) return;
  const prog = computeProgress();
  const totals = Object.values(prog).reduce(
    (s, p) => ({ painted: s.painted + p.painted, assigned: s.assigned + p.assigned }),
    { painted: 0, assigned: 0 }
  );
  const pct = totals.assigned ? Math.round(100 * totals.painted / totals.assigned) : 0;
  const money = [...amounts().values()].reduce((s, v) => s + (v.amount_cents || 0), 0);
  el.innerHTML = `
    <div class="overall-row">
      <div class="overall-big">${pct}<span class="overall-pct">%</span></div>
      <div class="overall-meta">
        <div><strong>${totals.painted}</strong> / ${totals.assigned} Gebäude</div>
        <div><strong>${formatEuro(money)}</strong> gesammelt</div>
      </div>
    </div>
  `;
}

function renderMobileProgress() {
  const el = document.getElementById("mobile-progress-list");
  if (!el) return;
  const prog = computeProgress();
  el.innerHTML = "";
  GROUPS.forEach(g => {
    const { painted, assigned } = prog[g];
    const pct = assigned ? Math.round(100 * painted / assigned) : 0;
    const item = document.createElement("div");
    item.className = "mp-item";
    item.innerHTML = `
      <div class="mp-row">
        <div class="mp-label">${escapeHtml(g)}</div>
        <div class="mp-num">${painted}/${assigned}</div>
        <div class="mp-pct">${pct}%</div>
      </div>
      <div class="mp-bar"><div class="mp-fill" style="width:${Math.min(100, pct)}%"></div></div>
    `;
    el.appendChild(item);
  });
}

function renderMobileMoney() {
  const el = document.getElementById("mobile-money-list");
  if (!el) return;
  const money = computeMoneyByGroup();
  const max = Math.max(1, ...Object.values(money));
  el.innerHTML = "";
  GROUPS.forEach(g => {
    const cents = money[g];
    const pct = Math.round(100 * cents / max);
    const item = document.createElement("div");
    item.className = "mp-item";
    item.innerHTML = `
      <div class="mp-row">
        <div class="mp-label">${escapeHtml(g)}</div>
        <div class="mp-num mp-money">${formatEuro(cents)}</div>
      </div>
      <div class="mp-bar"><div class="mp-fill mp-money-fill" style="width:${pct}%"></div></div>
    `;
    el.appendChild(item);
  });
}

function renderSummary(rows) {
  const el = document.getElementById("dash-summary");
  const groups = new Set(rows.map(r => r.group_id)).size;
  const withTag = rows.filter(r => r.is_attention).length;
  const withNote = [...state.buildings.values()].filter(f => f.note).length;
  el.innerHTML = `
    <div><strong>${rows.length}</strong> Markierungen</div>
    <div><strong>${groups}</strong> Gruppen aktiv</div>
    <div><strong>${withNote}</strong> Notizen</div>
    <div><strong>${withTag}</strong> Hinweise</div>
  `;
}

function renderStats(rows) {
  fillTable("stats-by-group", GROUPS.map(g => [g, rows.filter(r => r.group_id === g).length]));
  fillTable("stats-by-day", DAYS.map(d => [d.label, rows.filter(r => r.day === d.n).length, d.color]));
  fillTable("stats-by-period", PERIODS.map(p => [p.label, rows.filter(r => r.period === p.id).length]));
}

function fillTable(blockId, data) {
  const table = document.querySelector(`#${blockId} table`);
  const total = data.reduce((s, r) => s + r[1], 0);
  table.innerHTML = data.map(([label, n, accent]) => {
    const pct = total ? Math.round((n / total) * 100) : 0;
    const dot = accent ? `<span class="dot" style="background:${accent}"></span>` : "";
    return `<tr>
      <td>${dot}${label}</td>
      <td class="num">${n}</td>
      <td class="bar"><div style="width:${pct}%;${accent ? `background:${accent}` : ""}"></div></td>
    </tr>`;
  }).join("");
}

// Every building with a note (the admin's or a group's, e.g. a receipt that
// was asked for) or with a group's "!". Notes carry no day, so of the filters
// only the group applies: its territory, or its "!".
function renderSpecialList(rows) {
  const list = document.getElementById("special-items");
  const marks = new Map(rows.filter(r => r.is_attention).map(r => [r.building_id, r]));
  const ids = new Set(marks.keys());
  for (const [id, f] of state.buildings) {
    if (f.note && (filter.group === "all" || f.group_id === filter.group)) ids.add(id);
  }
  if (ids.size === 0) {
    list.innerHTML = `<li class="empty">Keine Notizen oder Hinweise.</li>`;
    return;
  }
  list.innerHTML = "";
  for (const id of ids) {
    const f = facts(id);
    const a = marks.get(id);
    const li = document.createElement("li");
    const periodTxt = a?.period === "morning" ? " VM" : a?.period === "afternoon" ? " NM" : "";
    const mark = a ? ` · ! von ${escapeHtml(a.group_id)}, Tag ${a.day}${periodTxt}` : "";
    li.innerHTML = `
      <span class="badge">${a ? "!" : "N"}</span>
      <div>
        <div>${escapeHtml(f.group_id ?? "ohne Gebiet")}${mark}</div>
        ${f.note ? `<div class="meta">${escapeHtml(f.note)}</div>` : ""}
      </div>
    `;
    li.addEventListener("click", () => flyToBuilding(id));
    list.appendChild(li);
  }
}

function flyToBuilding(buildingId) {
  if (!buildingLayer) return;
  buildingLayer.eachLayer(layer => {
    if (layer.feature?.properties?.id === buildingId) {
      map.flyTo(layer.getBounds().getCenter(), Math.max(map.getZoom(), 18), { duration: 0.6 });
      layer.openPopup?.();
    }
  });
}

function renderMap(rows) {
  const annById = new Map();
  rows.forEach(r => annById.set(r.building_id, r));

  if (buildingLayer) map.removeLayer(buildingLayer);
  buildingLayer = L.geoJSON(buildings.map(b => b.feature), {
    filter: f => annById.has(f.properties.id),
    style: f => {
      const a = annById.get(f.properties.id);
      return { color: "#222", weight: 1, fillColor: a.color || "#9aa3b5", fillOpacity: 0.8 };
    },
    onEachFeature: (f, layer) => {
      const a = annById.get(f.properties.id);
      const parts = [
        `<strong>${escapeHtml(a.group_id)}</strong>`,
        `Tag ${a.day}${a.period ? ` (${a.period === "morning" ? "vor" : "nach"} Mittag)` : ""}`
      ];
      if (a.is_attention) parts.push("! Wichtig");
      const note = facts(a.building_id).note;
      if (note) parts.push(`<em>${escapeHtml(note)}</em>`);
      layer.bindPopup(parts.join("<br/>"));
    }
  }).addTo(map);
}

// ─── Amounts matrix ──────────────────────────────────────────────────────────

function renderAmountsTable() {
  const table = document.getElementById("amounts-table");

  // Header rows: 1) day spans, 2) period subheaders
  let head = "<thead><tr><th rowspan='2'>Gruppe</th>";
  DAYS.forEach(d => {
    head += `<th colspan='2' class='day-header' style='--day-color:${d.color}'>${d.label}</th>`;
  });
  head += "<th rowspan='2'>Summe</th></tr><tr>";
  DAYS.forEach(() => {
    PERIODS.forEach(p => { head += `<th>${p.short}</th>`; });
  });
  head += "</tr></thead>";

  // Body
  let body = "<tbody>";
  GROUPS.forEach(group => {
    body += `<tr><th>${escapeHtml(group)}</th>`;
    let groupTotal = 0;
    DAYS.forEach(d => {
      PERIODS.forEach(p => {
        const k = amountKey(group, d.n, p.id);
        const cur = amounts().get(k) || { amount_cents: 0, notes: null };
        const euros = cur.amount_cents ? (cur.amount_cents / 100).toFixed(2) : "";
        groupTotal += cur.amount_cents || 0;
        const hasNotes = cur.notes ? "has-notes" : "";
        body += `<td>
          <div class="amount-cell">
            <input class="amount-input" type="text" inputmode="decimal"
                   data-group="${escapeAttr(group)}" data-day="${d.n}" data-period="${p.id}"
                   value="${euros}" placeholder="0,00" />
            <button class="notes-btn ${hasNotes}" title="Notiz"
                    data-group="${escapeAttr(group)}" data-day="${d.n}" data-period="${p.id}">
              <i data-lucide="message-square"></i>
            </button>
          </div>
        </td>`;
      });
    });
    body += `<td class="row-total">${formatEuro(groupTotal)}</td></tr>`;
  });
  body += "</tbody>";

  // Footer
  let foot = "<tfoot><tr><td>Summe</td>";
  let grand = 0;
  DAYS.forEach(d => {
    PERIODS.forEach(p => {
      const sum = GROUPS.reduce((s, g) => s + (amounts().get(amountKey(g, d.n, p.id))?.amount_cents || 0), 0);
      grand += sum;
      foot += `<td class="col-total">${formatEuro(sum)}</td>`;
    });
  });
  foot += `<td class="col-total">${formatEuro(grand)}</td></tr></tfoot>`;

  table.innerHTML = head + body + foot;

  // Wire inputs
  table.querySelectorAll(".amount-input").forEach(inp => {
    inp.addEventListener("blur", () => saveAmount(inp));
    inp.addEventListener("keydown", e => { if (e.key === "Enter") inp.blur(); });
  });
  table.querySelectorAll(".notes-btn").forEach(btn => {
    btn.addEventListener("click", () => openNotesDialog(btn.dataset.group, +btn.dataset.day, btn.dataset.period));
  });

  if (window.lucide) lucide.createIcons();
  renderAmountsTotals();
  renderMobile();
}

function renderAmountsTotals() {
  const total = [...amounts().values()].reduce((s, x) => s + (x.amount_cents || 0), 0);
  const filled = [...amounts().values()].filter(x => x.amount_cents > 0).length;
  document.getElementById("amounts-totals").innerHTML = `
    <div><strong>${formatEuro(total)}</strong> Gesamtsumme</div>
    <div><strong>${filled}</strong> ausgefüllte Felder</div>
  `;
}

function parseEuros(input) {
  const cleaned = input.replace(/\s|€/g, "").replace(",", ".");
  const n = parseFloat(cleaned);
  if (!isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}
function formatEuro(cents) {
  return (cents / 100).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
}

function saveAmount(input) {
  const group = input.dataset.group;
  const day = +input.dataset.day;
  const period = input.dataset.period;
  const k = amountKey(group, day, period);
  const cur = amounts().get(k) || { amount_cents: 0, notes: null };

  const cents = input.value.trim() ? parseEuros(input.value) : 0;
  if (cents === null) {
    input.value = cur.amount_cents ? (cur.amount_cents / 100).toFixed(2) : "";
    return;
  }
  if (cents === cur.amount_cents) return;

  commit({ op: "amount", group_id: group, day, period, amount_cents: cents, notes: cur.notes });
  renderAmountsTable();
}

// ─── Notes dialog ────────────────────────────────────────────────────────────
function openNotesDialog(group, day, period) {
  const k = amountKey(group, day, period);
  const cur = amounts().get(k) || { amount_cents: 0, notes: null };
  const dlg = document.getElementById("notes-dialog");
  document.getElementById("notes-context").textContent = `${group} · Tag ${day} · ${period === "morning" ? "VM" : "NM"}`;
  const ta = document.getElementById("notes-input");
  ta.value = cur.notes || "";
  dlg.showModal();

  dlg.onclose = () => {
    if (dlg.returnValue !== "save") return;
    const notes = ta.value.trim() || null;
    if (notes === (cur.notes || null)) return;
    commit({ op: "amount", group_id: group, day, period, amount_cents: cur.amount_cents || 0, notes });
    renderAmountsTable();
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c]));
}
function escapeAttr(s) { return escapeHtml(s).replace(/'/g, "&#39;"); }

// ─── Boot ────────────────────────────────────────────────────────────────────
window.addEventListener("load", () => window.lucide?.createIcons());

(async () => {
  const key = await askForKey(
    sessionStorage.getItem("key:dashboard"),
    role => role === "dashboard" || role === "admin",
    roleOf
  );
  sessionStorage.setItem("key:dashboard", key);
  useKey(key, "dashboard");
  setupSyncChip("sync-chip");

  initMap();

  const loaded = await loadData();
  if (!loaded) return;

  renderViews();
  renderAmountsTable();
  wireRefreshButton();
  document.getElementById("export-btn").addEventListener("click", downloadBackup);
  setInterval(updateLastRefreshLabel, 30 * 1000);
})();

// ─── Refresh ────────────────────────────────────────────────────────────────
async function loadData() {
  try {
    const [source] = await Promise.all([load(), loadBuildings().then(b => { buildings = b; })]);
    allAnnotations = [...state.annotations.values()];
    // Without a connection this is the last state this device saw.
    lastRefreshAt = source.at;
    updateLastRefreshLabel();
    return true;
  } catch (e) {
    document.getElementById("dash-summary").innerHTML = `<div class="err">Fehler beim Laden: ${escapeHtml(e.message)}</div>`;
    return false;
  }
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const btn = document.getElementById("refresh-btn");
  btn?.classList.add("spinning");
  try {
    const ok = await loadData();
    if (ok) {
      renderViews();
      renderAmountsTable();
    }
  } finally {
    refreshing = false;
    btn?.classList.remove("spinning");
  }
}

function wireRefreshButton() {
  const btn = document.getElementById("refresh-btn");
  if (!btn) return;
  btn.addEventListener("click", refresh);
}

// Everything the server holds, log included, as one file to keep somewhere safe.
async function downloadBackup() {
  let data;
  try {
    data = await fetchExport();
  } catch (e) {
    alert("Sicherung fehlgeschlagen: " + e.message);
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
  a.download = `sternsinger-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-")}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function relativeTime(ms) {
  const sec = Math.floor(ms / 1000);
  if (sec < 30) return "gerade eben";
  if (sec < 60) return `vor ${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `vor ${min} min`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `vor ${hr} Std`;
  const days = Math.floor(hr / 24);
  return `vor ${days} ${days === 1 ? "Tag" : "Tagen"}`;
}

function updateLastRefreshLabel() {
  const el = document.getElementById("last-refresh");
  if (!el || !lastRefreshAt) return;
  el.textContent = relativeTime(Date.now() - lastRefreshAt);
}
