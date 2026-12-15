import { baselineSlope, REC_HEIGHT, REC_MAX_WIDTH } from "./ctc";

const STRIDE = 4;
/** Ink thickness in the model's 48px-high picture; PP-OCR trained on pen-like strokes of this weight. */
const PEN_PX = 3.4;
/** Ink weights tried per line; the surest reading wins. */
export const PEN_VARIANTS: readonly number[] = [1.6, 2.4, 3.2];
/** Share of the line's height kept as white margin above, below and beside the ink. */
const MARGIN = 0.05;
/** How far one line's tilt may stray from the page's. */
const SLOPE_SPREAD = 0.03;
const MIN_STROKES_FOR_TILT = 8;

export interface LineImage {
  gray: Float32Array;
  width: number;
  /** For showing the user what the model saw. */
  canvas: HTMLCanvasElement;
}

/** Rotate the line about its centre so its baseline runs level; the model reads upright text. */
function levelled(strokes: readonly (readonly number[])[], pageSlope?: number): readonly (readonly number[])[] {
  // A line's own tilt is only trustworthy when there is enough writing to see it: a single word swings
  // widely. Within a page it may differ from the page's tilt only a little; alone, a short line stays as is.
  const own = baselineSlope(strokes);
  const slope =
    pageSlope === undefined
      ? strokes.length >= MIN_STROKES_FOR_TILT
        ? own
        : 0
      : Math.max(pageSlope - SLOPE_SPREAD, Math.min(pageSlope + SLOPE_SPREAD, own));
  if (slope === 0) return strokes;
  let sx = 0;
  let sy = 0;
  let n = 0;
  for (const s of strokes) {
    for (let i = 0; i + 1 < s.length; i += STRIDE) {
      sx += s[i]!;
      sy += s[i + 1]!;
      n++;
    }
  }
  const cx = sx / n;
  const cy = sy / n;
  const a = -Math.atan(slope);
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  return strokes.map((s) => {
    const out = s.slice();
    for (let i = 0; i + 1 < s.length; i += STRIDE) {
      const dx = s[i]! - cx;
      const dy = s[i + 1]! - cy;
      out[i] = cx + dx * cos - dy * sin;
      out[i + 1] = cy + dx * sin + dy * cos;
    }
    return out;
  });
}

/** Draw one line of handwriting black-on-white at the recogniser's input height. */
export function renderLine(
  rawStrokes: readonly (readonly number[])[],
  penPx = PEN_PX,
  pageSlope?: number,
): LineImage {
  const strokes = levelled(rawStrokes, pageSlope);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const s of strokes) {
    for (let i = 0; i < s.length; i += STRIDE) {
      minX = Math.min(minX, s[i]!);
      maxX = Math.max(maxX, s[i]!);
      minY = Math.min(minY, s[i + 1]!);
      maxY = Math.max(maxY, s[i + 1]!);
    }
  }
  const h = Math.max(maxY - minY, 12);
  const pad = h * MARGIN;
  const boxW = maxX - minX + 2 * pad;
  const boxH = h + 2 * pad;
  const sy = REC_HEIGHT / boxH;
  const natural = Math.ceil(boxW * sy);
  // The model takes at most REC_MAX_WIDTH after the 1.5x padding rule; squeeze very long lines.
  const width = Math.max(8, Math.min(natural, Math.floor(REC_MAX_WIDTH / 1.5)));
  const sx = width / boxW;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = REC_HEIGHT;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, REC_HEIGHT);
  ctx.strokeStyle = "#000";
  ctx.fillStyle = "#000";
  ctx.lineWidth = penPx;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const px = (x: number): number => (x - minX + pad) * sx;
  const py = (y: number): number => (y - minY + pad) * sy;
  for (const s of strokes) {
    if (s.length < STRIDE) continue;
    ctx.beginPath();
    ctx.moveTo(px(s[0]!), py(s[1]!));
    if (s.length === STRIDE) ctx.lineTo(px(s[0]!) + 0.1, py(s[1]!));
    for (let i = STRIDE; i < s.length; i += STRIDE) ctx.lineTo(px(s[i]!), py(s[i + 1]!));
    ctx.stroke();
  }

  const rgba = ctx.getImageData(0, 0, width, REC_HEIGHT).data;
  const gray = new Float32Array(width * REC_HEIGHT);
  for (let i = 0; i < gray.length; i++) gray[i] = rgba[i * 4]! / 255;
  return { gray, width, canvas };
}
