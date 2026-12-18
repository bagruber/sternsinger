// js/groups.js — shared domain constants.

import { state } from "./store.js";

// The groups themselves are data (state.groups, edited on the admin page).
// A group's name is its key in every table and never changes; what people
// read is its label, which the admin can change.
export const groupNames = () => state.groups.map(g => g.name);
/** For a group no longer on the list, the key is all there is to show. */
export const groupLabel = (name) => state.groups.find(g => g.name === name)?.label ?? name;

// Territory colours, admin page only. A group keeps its slot for life, so its
// colour never changes while others come and go. The twelve were searched for
// the largest smallest difference between any two of them under normal colour
// vision (OKLab ΔE ≥ 15.8, the first eight ≥ 22), away from the white of
// unassigned buildings and the grey of uninhabited ones. Not tuned for
// colour-vision deficiency. A thirteenth group starts the list over.
const TERRITORY_COLORS = [
  "#fd0f45", "#fc9a10", "#0d7621", "#0658ab", "#9d03a7", "#f06df9",
  "#932605", "#3cc301", "#865bfe", "#25cfbf", "#b27104", "#4209f7",
];
/** @returns {string|null} null = no such group */
export function groupColor(name) {
  const g = state.groups.find(g => g.name === name);
  return g ? TERRITORY_COLORS[g.slot % TERRITORY_COLORS.length] : null;
}

// Day colours are what the groups read on the street, so these four also stay
// apart for red-green and blue-yellow deficient vision (worst pair ΔE 12.9
// simulated, 24.5 unsimulated), and away from the pale fill of a house still
// to visit and the gold border of a starred one.
export const DAYS = [
  { n: 1, color: "#ef7796", label: "Tag 1" },
  { n: 2, color: "#b21de3", label: "Tag 2" },
  { n: 3, color: "#669d01", label: "Tag 3" },
  { n: 4, color: "#5db3f8", label: "Tag 4" }
];

export const PERIODS = [
  { id: "morning",   label: "Vor Mittag",  short: "VM" },
  { id: "afternoon", label: "Nach Mittag", short: "NM" }
];
