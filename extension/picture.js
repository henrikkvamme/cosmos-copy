// The picture that goes on the clipboard: one reference with its ID strip, or several references
// in one picture, each with its own strip. Chrome takes one picture at a time on the clipboard.

// Agents shrink a larger picture, and the text in the strip then gets too small to read.
export const MAX_EDGE = 2576;
export const MAX_PARTS = 16;
const GAP = 24;

/**
 * The label of a reference: its id and two check digits (mod 97, as in an IBAN), so the server can
 * reject an id that an agent read wrongly. The label ends with the name of the MCP tool, because the
 * picture is the only instruction that reaches every agent.
 * An own id is "t" and 15 digits. A Cosmos id is digits only.
 */
export function idLabel(id) {
  const [, own, digits] = /^(t?)(\d+)$/.exec(id) ?? [];
  if (!digits || (own ? digits.length !== 15 : digits.length > 19)) return null;
  const check = 98n - ((BigInt(digits) % 97n) * 100n) % 97n;
  return `${own ? "tasteref t" : "cosmos "}${digits}-${String(check).padStart(2, "0")} · call note_references`;
}

const font = (size) => `500 ${size}px ui-monospace, "SF Mono", SFMono-Regular, Menlo, "DejaVu Sans Mono", monospace`;
const measure = new OffscreenCanvas(1, 1).getContext("2d");

// Apps shrink a pasted picture by its long edge, so the text size follows the long edge.
function stripFor(longEdge) {
  const size = Math.max(13, Math.round(longEdge * 0.01));
  return { size, height: Math.round(size * 1.6), margin: size * 0.8 };
}
function labelWidth(label, strip) {
  measure.font = font(strip.size);
  return Math.ceil(measure.measureText(label).width + strip.margin * 2);
}

function drawStrip(ctx, label, strip, x, y, width) {
  ctx.fillStyle = "rgb(13, 13, 14)";
  ctx.fillRect(x, y, width, strip.height);
  ctx.font = font(strip.size);
  ctx.fillStyle = "rgb(209, 209, 209)";
  ctx.textBaseline = "middle";
  ctx.fillText(label, x + strip.margin, y + strip.height / 2);
}

function canvas(width, height) {
  const ctx = new OffscreenCanvas(width, height).getContext("2d");
  ctx.imageSmoothingQuality = "high";
  return ctx;
}

/** One picture. The strip is under it and covers nothing. A picture narrower than its label gets a wider canvas. */
function single({ bitmap, label }) {
  const most = label ? MAX_EDGE - stripFor(MAX_EDGE).height : MAX_EDGE;
  const scale = Math.min(1, MAX_EDGE / bitmap.width, most / bitmap.height);
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const strip = label && stripFor(Math.max(width, height));
  const full = strip ? Math.max(width, labelWidth(label, strip)) : width;
  const ctx = canvas(full, height + (strip?.height ?? 0));
  ctx.drawImage(bitmap, 0, 0, width, height);
  if (strip) drawStrip(ctx, label, strip, 0, height, full);
  return ctx.canvas;
}

/** The places of the pictures in `cols` columns, or null when they do not fit with readable labels. */
function layout(parts, cols, strip) {
  const most = Math.floor((MAX_EDGE - GAP * (cols + 1)) / cols);
  const labels = parts.map((part) => (part.label ? labelWidth(part.label, strip) : 0));
  if (Math.max(...labels) > most) return null;
  const rows = Math.ceil(parts.length / cols);
  const room = MAX_EDGE - GAP * (rows + 1) - strip.height * rows;
  // Smaller until the rows fit in the height.
  for (let shrink = 1; shrink > 0.02; shrink *= 0.94) {
    const sizes = parts.map(({ bitmap }) => {
      const scale = Math.min(1, most / bitmap.width, room / bitmap.height) * shrink;
      return [Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale))];
    });
    const heights = Array.from({ length: rows }, (_, row) => Math.max(...sizes.slice(row * cols, (row + 1) * cols).map(([, h]) => h)));
    if (heights.reduce((sum, h) => sum + h, 0) > room) continue;
    const widths = Array.from({ length: cols }, (_, col) => Math.max(0, ...sizes.flatMap(([w], i) => (i % cols === col ? [w, labels[i]] : []))));
    const places = parts.map((_, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      return {
        x: GAP + widths.slice(0, col).reduce((sum, w) => sum + w + GAP, 0),
        y: GAP + heights.slice(0, row).reduce((sum, h) => sum + h + strip.height + GAP, 0),
        width: sizes[i][0],
        height: sizes[i][1],
        strip: Math.max(sizes[i][0], labels[i]),
      };
    });
    return {
      places,
      width: GAP + widths.reduce((sum, w) => sum + w + GAP, 0),
      height: GAP + heights.reduce((sum, h) => sum + h + strip.height + GAP, 0),
      area: sizes.reduce((sum, [w, h]) => sum + w * h, 0),
    };
  }
  return null;
}

/** Several pictures in one, in the order of the copies, on grey so that the parts are easy to tell apart. */
function combined(parts) {
  // The text size for the largest picture this can be. A smaller result gets text that is large enough.
  const strip = stripFor(MAX_EDGE * 0.75);
  let best;
  for (let cols = 1; cols <= parts.length; cols++) {
    const plan = layout(parts, cols, strip);
    // The largest pictures. Of two plans with about the same size, the one with less empty space.
    const canvasArea = (p) => p.width * p.height;
    if (plan && (!best || plan.area > best.area * 1.05 || (plan.area > best.area * 0.95 && canvasArea(plan) < canvasArea(best)))) best = plan;
  }
  if (!best) throw new Error("Too many pictures for one copy. Start a new one.");
  const ctx = canvas(best.width, best.height);
  ctx.fillStyle = "rgb(110, 110, 115)";
  ctx.fillRect(0, 0, best.width, best.height);
  parts.forEach(({ bitmap, label }, i) => {
    const { x, y, width, height, strip: stripWidth } = best.places[i];
    ctx.drawImage(bitmap, x, y, width, height);
    if (label) drawStrip(ctx, label, strip, x, y + height, stripWidth);
  });
  return ctx.canvas;
}

/** `parts` is a list of { blob, label }. Returns the PNG for the clipboard. */
export async function compose(parts) {
  const loaded = [];
  try {
    for (const { blob, label } of parts) loaded.push({ bitmap: await createImageBitmap(blob), label });
    return await (loaded.length === 1 ? single(loaded[0]) : combined(loaded)).convertToBlob({ type: "image/png" });
  } finally {
    for (const { bitmap } of loaded) bitmap.close();
  }
}

/** A small picture for the popup, as a data URL. */
export async function thumbnail(blob) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, 240 / Math.min(bitmap.width, bitmap.height));
  const width = Math.min(480, Math.max(1, Math.round(bitmap.width * scale)));
  const height = Math.min(480, Math.max(1, Math.round(bitmap.height * scale)));
  const ctx = canvas(width, height);
  ctx.drawImage(bitmap, (width - bitmap.width * scale) / 2, (height - bitmap.height * scale) / 2, bitmap.width * scale, bitmap.height * scale);
  bitmap.close();
  return dataUrl(await ctx.canvas.convertToBlob({ type: "image/webp", quality: 0.8 }));
}

/**
 * The part of a tab capture that shows the element. `area` is in CSS pixels, and `viewport` is the
 * width of the page in the same pixels: the ratio holds the pixel density and the page zoom.
 */
export async function crop(capture, area, viewport) {
  const bitmap = await createImageBitmap(await (await fetch(capture)).blob());
  try {
    const scale = bitmap.width / viewport;
    const left = Math.max(0, Math.round(area.x * scale));
    const top = Math.max(0, Math.round(area.y * scale));
    const width = Math.min(bitmap.width, Math.round((area.x + area.width) * scale)) - left;
    const height = Math.min(bitmap.height, Math.round((area.y + area.height) * scale)) - top;
    if (width < 8 || height < 8) return null;
    const ctx = canvas(width, height);
    ctx.drawImage(bitmap, -left, -top);
    return await ctx.canvas.convertToBlob({ type: "image/png" });
  } finally {
    bitmap.close();
  }
}

export function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
