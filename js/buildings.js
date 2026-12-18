// js/buildings.js — the building polygons and what OSM says about them.
import { facts } from "./store.js";

// OSM building types where nobody opens the door. These start out as "not
// inhabited"; the admin can turn any single building either way.
// Shops, offices, churches, schools stay in: they do donate.
const UNINHABITED_TYPES = new Set([
  "garage", "garages", "carport", "shed", "hut", "roof", "greenhouse",
  "farm_auxiliary", "granary", "slurry_tank", "hangar", "container",
  "service", "transformer_tower", "toilets", "parking", "bridge",
  "ruins", "demolished",
  "industrial", "manufacture", "warehouse",
]);

/**
 * @typedef {Object} Building
 * @property {string} id                OSM way id, e.g. "w12345678"
 * @property {object} feature           the GeoJSON feature
 * @property {string} type              OSM building=* value
 * @property {[number, number]} center  [lat, lng], mean of the outline's corners
 */

/** @type {Building[]} */
let all;
const typeById = new Map();

/** @returns {Promise<Building[]>} */
export async function loadBuildings() {
  if (all) return all;
  const res = await fetch("./data/buildings.geojson");
  if (!res.ok) throw new Error(`buildings.geojson: HTTP ${res.status}`);
  const geojson = await res.json();
  all = geojson.features.map(feature => {
    const ring = feature.geometry.coordinates[0].slice(0, -1);   // last corner repeats the first
    const lat = ring.reduce((s, p) => s + p[1], 0) / ring.length;
    const lng = ring.reduce((s, p) => s + p[0], 0) / ring.length;
    const { id, building: type } = feature.properties;
    typeById.set(id, type);
    return { id, feature, type, center: [lat, lng] };
  });
  return all;
}

/** Whether a group should ring here: the admin's word, else the OSM type. */
export function isInhabited(id) {
  return facts(id).inhabited ?? !UNINHABITED_TYPES.has(typeById.get(id));
}

export const typeOf = (id) => typeById.get(id);
