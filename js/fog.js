// js/fog.js — a pale veil over everything that is not the group's territory.
//
// One canvas above the buildings. It is filled with the veil, then the
// outlines of the group's own buildings are cut out of it, widened by a few
// metres so the street in front of a house stays readable.

const VEIL = "rgba(226, 228, 234, 0.74)";
const PAD = 0.5;   // the canvas reaches half a screen past each edge; it is redrawn when a drag ends

/**
 * @param {L.Map} map
 * @param {() => [number, number][][]} rings  outlines to keep clear, each a list of [lat, lng]
 * @param {number} bufferM  how far around an outline the map stays clear
 */
export function createFog(map, rings, bufferM = 30) {
  const pane = map.createPane("fog");
  pane.style.zIndex = 450;            // above the buildings, below badges and dialogs
  pane.style.pointerEvents = "none";
  // leaflet-zoom-hide: gone during the zoom animation instead of scaling wrongly
  const canvas = L.DomUtil.create("canvas", "leaflet-zoom-hide", pane);

  function draw() {
    const size = map.getSize();
    const origin = map.containerPointToLayerPoint([-size.x * PAD, -size.y * PAD]);
    L.DomUtil.setPosition(canvas, origin);
    canvas.width = Math.round(size.x * (1 + 2 * PAD));    // setting the size also clears
    canvas.height = Math.round(size.y * (1 + 2 * PAD));
    const list = rings();
    if (!list.length) return;                             // no territory yet: no veil
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = VEIL;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const metresPerPx = 156543.03392 * Math.cos(map.getCenter().lat * Math.PI / 180) / 2 ** map.getZoom();
    const px = bufferM / metresPerPx;
    const near = map.getBounds().pad(PAD + 0.2);
    const path = new Path2D();
    for (const ring of list) {
      if (!near.contains(ring[0])) continue;
      ring.forEach((corner, i) => {
        const p = map.latLngToLayerPoint(corner);
        if (i) path.lineTo(p.x - origin.x, p.y - origin.y);
        else path.moveTo(p.x - origin.x, p.y - origin.y);
      });
      path.closePath();
    }
    ctx.globalCompositeOperation = "destination-out";
    ctx.lineJoin = "round";
    ctx.lineWidth = 2 * px;
    ctx.shadowColor = "#000";       // a soft edge instead of a cut line
    ctx.shadowBlur = px * 0.6;
    ctx.fill(path);
    ctx.stroke(path);
  }

  map.on("moveend resize", draw);
  return { refresh: draw };
}
