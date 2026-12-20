// js/sharepic.js — a picture of the half day or the day, for the group's chat.
//
// Drawn on a canvas from the group's own data. The map part shows building
// outlines only, no map tiles: tiles from another server would lock the
// canvas against being exported.

const W = 1080, H = 1350;
const PAPER = "#f6f3ec", INK = "#1c1e26", SOFT = "#77746b", OPEN = "#dbd6ca", EARLIER = "#a39e92";
const MAP = { x: 60, y: 596, w: 960, h: 610 };
const FONT = '"Atkinson Hyperlegible Next", sans-serif';
// The altar server with the candle, top right beside the group's name.
const FIGURE = { h: 300, w: 300 * 704 / 739, y: 46 };

/** The drawing, or null where it cannot be fetched: the picture works without it. */
const loadFigure = () => new Promise(resolve => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => resolve(null);
  img.src = new URL("../assets/ministrant.svg", import.meta.url);
});

/**
 * @typedef {Object} Sharepic
 * @property {string} title      the group
 * @property {string} kicker     e.g. "Tag 2 · Mittag"
 * @property {string} date       written out, e.g. "Samstag, 3. Januar"
 * @property {{value:string, label:string}[]} figures  three of them
 * @property {string} color      colour of the day
 * @property {string} nowLabel   legend text for the houses of this picture, e.g. "heute"
 * @property {{ring:[number, number][], visited:boolean, now:boolean}[]} houses
 *   ring as [lng, lat]; now = visited in the time this picture is about
 */

/** @param {Sharepic} d  @returns {Promise<HTMLCanvasElement>} */
export async function drawSharepic(d) {
  // Canvas text falls back silently if the web fonts are not in yet.
  const [figure] = await Promise.all([loadFigure(), document.fonts.load(`800 96px ${FONT}`).catch(() => {})]);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext("2d");
  c.fillStyle = PAPER;
  c.fillRect(0, 0, W, H);

  c.fillStyle = d.color;
  c.fillRect(60, 72, 96, 12);
  c.textBaseline = "alphabetic";
  c.fillStyle = SOFT;
  c.font = `500 30px ${FONT}`;
  c.fillText(`Sternsinger · ${d.kicker}`, 60, 132);
  c.fillText(d.date, 60, 172);

  const figureX = W - 60 - FIGURE.w;
  if (figure) c.drawImage(figure, figureX, FIGURE.y, FIGURE.w, FIGURE.h);

  c.fillStyle = INK;
  const room = (figure ? figureX - 24 : W - 60) - 60;
  let size = 104;
  do { c.font = `800 ${size}px ${FONT}`; size -= 4; } while (c.measureText(d.title).width > room && size > 40);
  c.fillText(d.title, 60, 290);

  // One size for all three, set by the widest of them.
  let s = 92;
  do { s -= 4; c.font = `800 ${s}px ${FONT}`; } while (d.figures.some(f => c.measureText(f.value).width > 300) && s > 36);
  d.figures.forEach((f, i) => {
    const x = 60 + i * 330;
    c.fillStyle = INK;
    c.font = `800 ${s}px ${FONT}`;
    c.fillText(f.value, x, 440);
    c.fillStyle = SOFT;
    c.font = `500 30px ${FONT}`;
    c.fillText(f.label, x, 488);
  });

  c.strokeStyle = INK;
  c.lineWidth = 3;
  c.beginPath();
  c.moveTo(60, 540);
  c.lineTo(W - 60, 540);
  c.stroke();

  // The territory, fitted into the map box. Metres east and south, so shapes keep their proportions.
  const all = d.houses.flatMap(h => h.ring);
  if (all.length) {
    const lat = all.reduce((s, p) => s + p[1], 0) / all.length;
    const k = Math.cos(lat * Math.PI / 180);
    const xs = all.map(p => p[0] * k), ys = all.map(p => -p[1]);
    const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    const scale = Math.min(MAP.w / (maxX - minX || 1), MAP.h / (maxY - minY || 1));
    const ox = MAP.x + (MAP.w - (maxX - minX) * scale) / 2, oy = MAP.y + (MAP.h - (maxY - minY) * scale) / 2;
    const trace = (ring) => {
      c.beginPath();
      ring.forEach((p, i) => {
        const x = ox + (p[0] * k - minX) * scale, y = oy + (-p[1] - minY) * scale;
        if (i) c.lineTo(x, y); else c.moveTo(x, y);
      });
      c.closePath();
    };
    // open first, earlier visits over them, this picture's houses on top
    for (const h of d.houses) if (!h.now) { trace(h.ring); c.fillStyle = h.visited ? EARLIER : OPEN; c.fill(); }
    c.fillStyle = d.color;
    c.strokeStyle = INK;
    c.lineWidth = 1.5;
    for (const h of d.houses) if (h.now) { trace(h.ring); c.fill(); c.stroke(); }
  }

  // legend
  let x = 60;
  const key = (fill, label, stroke) => {
    c.fillStyle = fill;
    c.fillRect(x, H - 86, 26, 26);
    if (stroke) { c.strokeStyle = INK; c.lineWidth = 1.5; c.strokeRect(x, H - 86, 26, 26); }
    c.fillStyle = SOFT;
    c.font = `500 26px ${FONT}`;
    c.fillText(label, x + 38, H - 64);
    x += 38 + c.measureText(label).width + 44;
  };
  key(d.color, d.nowLabel, true);
  if (d.houses.some(h => h.visited && !h.now)) key(EARLIER, "davor", false);
  key(OPEN, "noch offen", false);
  c.textAlign = "right";
  c.fillStyle = "#a8a498";
  c.font = `400 20px ${FONT}`;
  c.fillText("Gebäude © OpenStreetMap-Mitwirkende", W - 60, H - 30);
  return canvas;
}

/** @returns {Promise<File>} */
export async function pictureFile(canvas, filename) {
  const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  return new File([blob], filename, { type: "image/png" });
}

/**
 * Hand the picture to the phone's share sheet (WhatsApp is in it), or save it
 * where sharing files is not possible. Takes the finished file: Safari only
 * opens the share sheet straight from the tap, with nothing awaited before.
 * @param {File} file
 * @returns {Promise<"shared"|"cancelled"|"saved">}
 */
export async function sharePicture(file) {
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return "shared";
    } catch (e) {
      if (e.name === "AbortError") return "cancelled";
      throw e;
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  URL.revokeObjectURL(a.href);
  return "saved";
}
