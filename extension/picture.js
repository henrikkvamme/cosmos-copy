// The picture that goes on the clipboard: one reference, or several in one picture. Chrome takes one
// picture at a time on the clipboard.

// Agents shrink a larger picture.
export const MAX_EDGE = 2576;
export const MAX_PARTS = 16;
const GAP = 24;

function canvas(width, height) {
  const ctx = new OffscreenCanvas(width, height).getContext("2d");
  ctx.imageSmoothingQuality = "high";
  return ctx;
}

function single(bitmap) {
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const ctx = canvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
  ctx.drawImage(bitmap, 0, 0, ctx.canvas.width, ctx.canvas.height);
  return ctx.canvas;
}

/** The places of the pictures in `cols` columns, or null when they do not fit. */
function layout(bitmaps, cols) {
  const most = Math.floor((MAX_EDGE - GAP * (cols + 1)) / cols);
  const rows = Math.ceil(bitmaps.length / cols);
  const room = MAX_EDGE - GAP * (rows + 1);
  // Smaller until the rows fit in the height.
  for (let shrink = 1; shrink > 0.02; shrink *= 0.94) {
    const sizes = bitmaps.map((bitmap) => {
      const scale = Math.min(1, most / bitmap.width, room / bitmap.height) * shrink;
      return [Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale))];
    });
    const heights = Array.from({ length: rows }, (_, row) => Math.max(...sizes.slice(row * cols, (row + 1) * cols).map(([, h]) => h)));
    if (heights.reduce((sum, h) => sum + h, 0) > room) continue;
    const widths = Array.from({ length: cols }, (_, col) => Math.max(0, ...sizes.filter((_, i) => i % cols === col).map(([w]) => w)));
    return {
      places: sizes.map(([width, height], i) => ({
        x: GAP + widths.slice(0, i % cols).reduce((sum, w) => sum + w + GAP, 0),
        y: GAP + heights.slice(0, Math.floor(i / cols)).reduce((sum, h) => sum + h + GAP, 0),
        width,
        height,
      })),
      width: GAP + widths.reduce((sum, w) => sum + w + GAP, 0),
      height: GAP + heights.reduce((sum, h) => sum + h + GAP, 0),
      area: sizes.reduce((sum, [w, h]) => sum + w * h, 0),
    };
  }
  return null;
}

/** Several pictures in one, in the order of the copies, on grey so that the parts are easy to tell apart. */
function combined(bitmaps) {
  let best;
  for (let cols = 1; cols <= bitmaps.length; cols++) {
    const plan = layout(bitmaps, cols);
    // The largest pictures. Of two plans with about the same size, the one with less empty space.
    const canvasArea = (p) => p.width * p.height;
    if (plan && (!best || plan.area > best.area * 1.05 || (plan.area > best.area * 0.95 && canvasArea(plan) < canvasArea(best)))) best = plan;
  }
  if (!best) throw new Error("Too many pictures for one copy. Start a new one.");
  const ctx = canvas(best.width, best.height);
  ctx.fillStyle = "rgb(110, 110, 115)";
  ctx.fillRect(0, 0, best.width, best.height);
  bitmaps.forEach((bitmap, i) => {
    const { x, y, width, height } = best.places[i];
    ctx.drawImage(bitmap, x, y, width, height);
  });
  return ctx.canvas;
}

/** Returns the PNG for the clipboard, from one picture or more. */
export async function compose(blobs) {
  const bitmaps = [];
  try {
    for (const blob of blobs) bitmaps.push(await createImageBitmap(blob));
    return await (bitmaps.length === 1 ? single(bitmaps[0]) : combined(bitmaps)).convertToBlob({ type: "image/png" });
  } finally {
    for (const bitmap of bitmaps) bitmap.close();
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
