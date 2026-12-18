// js/overview.js — where the group and the whole action stand, to look at only.
//
// Opens over the map from the group view and reads the state the phone already
// holds. The group key may read all of it, so no second key is asked. Nothing
// in here writes.

import { state, facts, annKey, amountKey } from "./store.js";
import { isInhabited } from "./buildings.js";
import { groupLabel, DAYS } from "./groups.js";

const euros = (cents) => (cents / 100).toLocaleString("de-DE", { style: "currency", currency: "EUR" });
const percent = (part, whole) => (whole ? Math.round(100 * part / whole) : 0);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/**
 * The houses a group is responsible for and how many it has visited, per day.
 * Counted like the chip in the header: its own paint, in its own territory
 * and in those it may help in.
 */
function progress(group, buildings) {
  const allowed = new Set([group]);
  for (const pair of state.access) {
    const [who, granted] = pair.split("|");
    if (who === group) allowed.add(granted);
  }
  const perDay = new Map(DAYS.map(d => [d.n, 0]));
  let total = 0, done = 0;
  for (const b of buildings) {
    if (!allowed.has(facts(b.id).group_id) || !isInhabited(b.id)) continue;
    total++;
    const mark = state.annotations.get(annKey(b.id, group));
    if (!mark?.color) continue;
    done++;
    perDay.set(mark.day, (perDay.get(mark.day) ?? 0) + 1);
  }
  return { total, done, perDay };
}

function ownSection(group, buildings) {
  const { total, done, perDay } = progress(group, buildings);
  const section = el("section");
  section.append(el("h3", null, groupLabel(group)));
  const big = el("p", "ov-big", String(done));
  big.append(el("small", null, `von ${total} Häusern · ${percent(done, total)}%`));
  const bar = el("div", "ov-bar");
  const days = el("div", "ov-days");
  for (const day of DAYS) {
    const houses = perDay.get(day.n);
    const share = el("i");
    share.style.width = `${total ? 100 * houses / total : 0}%`;
    share.style.background = day.color;
    if (houses) bar.append(share);

    const cents = (period) => state.amounts.get(amountKey(group, day.n, period))?.amount_cents || 0;
    const morning = cents("morning"), afternoon = cents("afternoon");
    const row = el("div", "ov-day");
    const name = el("span", null, day.label);
    const dot = el("i");
    dot.style.background = day.color;
    name.prepend(dot);
    const nothing = !houses && !morning && !afternoon;
    const money = el("span", "ov-money", morning + afternoon ? euros(morning + afternoon) : "");
    if (morning && !afternoon) money.append(el("small", null, " bis Mittag"));
    row.append(name, el("span", nothing ? "ov-muted" : null, nothing ? "noch nichts" : `${houses} Häuser`), money);
    days.append(row);
  }
  section.append(big, bar, days);
  return section;
}

function allSection(group, buildings) {
  const section = el("section");
  section.append(el("h3", null, "Alle Gruppen"));
  const rows = state.groups
    .map(g => ({ ...g, ...progress(g.name, buildings) }))
    .sort((a, b) => percent(b.done, b.total) - percent(a.done, a.total) || a.slot - b.slot);
  for (const g of rows) {
    const row = el("div", "ov-group" + (g.name === group ? " me" : ""));
    const track = el("div", "ov-track");
    const fill = el("i");
    fill.style.width = `${percent(g.done, g.total)}%`;
    track.append(fill);
    row.append(el("b", null, g.label), el("span", null, `${percent(g.done, g.total)}%`), track);
    section.append(row);
  }
  const all = [...state.amounts.values()].reduce((sum, a) => sum + (a.amount_cents || 0), 0);
  const sum = el("div", "ov-sum");
  sum.append(el("span", null, "Zusammen gesammelt"), el("span", null, euros(all)));
  section.append(sum);
  return section;
}

/**
 * @param {Object} o
 * @param {string} o.groupId
 * @param {import("./buildings.js").Building[]} o.buildings
 * @param {{from:"server"|"cache", at:number}} o.source  what load() returned
 */
export function showOverview({ groupId, buildings, source }) {
  const root = document.getElementById("overview");
  const at = new Date(source.at);
  const today = at.toDateString() === new Date().toDateString();
  const time = at.toLocaleString("de-DE", today ? { timeStyle: "short" } : { dateStyle: "short", timeStyle: "short" });
  document.getElementById("overview-stand").textContent =
    `Stand ${time} · ${source.from === "cache" ? "keine Verbindung" : "nur zum Ansehen"}`;
  document.getElementById("overview-body").replaceChildren(ownSection(groupId, buildings), allSection(groupId, buildings));
  if (root.classList.contains("hidden")) history.pushState({ overview: true }, "");   // the phone's back button closes it
  root.classList.remove("hidden");
  root.scrollTop = 0;
}

document.getElementById("overview-close").addEventListener("click", () => history.back());
window.addEventListener("popstate", () => document.getElementById("overview").classList.add("hidden"));
