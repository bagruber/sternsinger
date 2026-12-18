// js/brush.js — drag over the map to hit buildings, on touch and with the mouse.
//
//   - one finger or the left mouse button drags a round brush over the map
//   - two fingers, or the space bar held down, move the map instead
//   - below minZoom nothing happens, so a swipe over the whole town can't hit it all
//   - a building is reported once per stroke
//   - a ring shows what the brush covers
//
// The radius is in screen pixels. Zooming in therefore makes the brush finer
// on the ground, zooming out makes it coarser, without touching the setting.
//
// What a hit means (paint, erase, assign) is the caller's business.

import { buildingsNearPoint } from "./map-util.js";

export function setupBrush(map, {
  isActive,        // () => boolean: is a brush tool selected right now?
  onHit,           // (id) => void, once per building per stroke
  onStrokeEnd,     // optional, after each stroke
  layersById,
  minZoom,
  radiusPx,        // () => number
  onZoomBlocked,   // optional, when a stroke is refused for being zoomed out too far
}) {
  const mapEl = map.getContainer();
  const ring = document.createElement("div");
  ring.className = "brush-ring";
  ring.hidden = true;
  mapEl.appendChild(ring);

  let painting = false;
  let panning = false;          // space bar held
  let hitThisStroke = new Set();

  const pointOf = (e) => {
    const r = mapEl.getBoundingClientRect();
    return L.point(e.clientX - r.left, e.clientY - r.top);
  };

  function showRing(point) {
    const r = radiusPx();
    ring.hidden = false;
    ring.style.width = ring.style.height = `${2 * r}px`;
    ring.style.transform = `translate(${point.x - r}px, ${point.y - r}px)`;
  }

  function paintAt(point) {
    for (const id of buildingsNearPoint(map, layersById, point, radiusPx())) {
      if (hitThisStroke.has(id)) continue;
      hitThisStroke.add(id);
      onHit(id);
    }
  }

  function begin(point) {
    if (map.getZoom() < minZoom) { onZoomBlocked?.(); return; }
    painting = true;
    hitThisStroke = new Set();
    paintAt(point);
  }

  function end() {
    if (!painting) return;
    painting = false;
    onStrokeEnd?.();
  }

  function refreshDragPolicy() {
    if (isActive() && !panning) map.dragging.disable();
    else map.dragging.enable();
    if (!isActive()) ring.hidden = true;
  }

  // ─── Touch ───
  mapEl.addEventListener("touchstart", (e) => {
    if (!isActive()) return;
    if (e.touches.length >= 2) { end(); map.dragging.enable(); ring.hidden = true; return; }
    e.preventDefault();
    map.dragging.disable();
    const p = pointOf(e.touches[0]);
    showRing(p);
    begin(p);
  }, { passive: false });

  mapEl.addEventListener("touchmove", (e) => {
    if (!isActive() || e.touches.length >= 2 || !painting) return;
    e.preventDefault();
    const p = pointOf(e.touches[0]);
    showRing(p);
    paintAt(p);
  }, { passive: false });

  const touchEnd = () => { end(); ring.hidden = true; };
  mapEl.addEventListener("touchend", touchEnd);
  mapEl.addEventListener("touchcancel", touchEnd);

  // ─── Mouse ───
  mapEl.addEventListener("mousedown", (e) => {
    if (!isActive() || panning || e.button !== 0) return;
    if (e.target.closest(".leaflet-control")) return;
    begin(pointOf(e));
  });
  mapEl.addEventListener("mousemove", (e) => {
    if (!isActive()) return;
    const p = pointOf(e);
    showRing(p);
    if (painting) paintAt(p);
  });
  mapEl.addEventListener("mouseleave", () => { ring.hidden = true; });
  window.addEventListener("mouseup", end);

  // ─── Space bar: move the map without leaving the brush ───
  window.addEventListener("keydown", (e) => {
    if (e.code !== "Space" || !isActive() || e.target.matches("textarea, select, input:not([type=range])")) return;
    e.preventDefault();
    if (panning) return;
    panning = true;
    end();
    ring.hidden = true;
    refreshDragPolicy();
  });
  window.addEventListener("keyup", (e) => {
    if (e.code !== "Space" || !panning) return;
    panning = false;
    refreshDragPolicy();
  });

  return {
    /** Call after the tool changed, so map dragging matches it. */
    refreshDragPolicy,
  };
}
