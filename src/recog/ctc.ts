/**
 * Pure helpers for PP-OCR style line recognisers: dictionary parsing, input tensor layout and CTC
 * decoding. No DOM, no onnxruntime, so it is unit-testable in node.
 */

/** Height every recogniser input is scaled to. */
export const REC_HEIGHT = 48;
/** The PaddleOCR reference pads lines to at least this width. */
const REC_MIN_WIDTH = 640;
/** The ONNX models are exported with dynamic widths up to this. */
export const REC_MAX_WIDTH = 3200;

/** One YAML scalar from `- value`: plain, 'single' (with '' escapes) or "double" (with \ escapes). */
function yamlScalar(raw: string): string {
  const v = raw.replace(/\s+$/, "");
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1).replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|(.))/g, (_m, u4, u8, x2, c) => {
      if (u4) return String.fromCodePoint(parseInt(u4, 16));
      if (u8) return String.fromCodePoint(parseInt(u8, 16));
      if (x2) return String.fromCodePoint(parseInt(x2, 16));
      const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", " ": " ", '"': '"', "\\": "\\", "/": "/" };
      return map[c as string] ?? (c as string);
    });
  }
  return v;
}

/** The `character_dict` list from a PaddleOCR `inference.yml`. */
export function parseCharacterDict(yml: string): string[] {
  const lines = yml.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*character_dict:\s*$/.test(l));
  if (start < 0) throw new Error("character_dict not found in inference.yml");
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^\s*- (.*)$/.exec(lines[i]!);
    if (!m) {
      if (/^\s*-\s*$/.test(lines[i]!)) {
        out.push(" ");
        continue;
      }
      break;
    }
    out.push(yamlScalar(m[1]!));
  }
  return out;
}

export interface LineInput {
  /** Planar BGR float32, 3 x REC_HEIGHT x width, normalised to [-1, 1]. */
  data: Float32Array;
  width: number;
  /** Width of the actual image before right-padding. */
  contentWidth: number;
}

/**
 * Lay a grayscale line image (height REC_HEIGHT, values 0..1, 1 = white paper) out as the model
 * input: three identical channels, normalised, right-padded with zeros like the PaddleOCR reference.
 */
export function toModelInput(gray: Float32Array, contentWidth: number): LineInput {
  const width = Math.min(REC_MAX_WIDTH, Math.max(REC_MIN_WIDTH, Math.ceil(contentWidth * 1.5)));
  const plane = REC_HEIGHT * width;
  const data = new Float32Array(3 * plane);
  for (let y = 0; y < REC_HEIGHT; y++) {
    for (let x = 0; x < contentWidth && x < width; x++) {
      const v = (gray[y * contentWidth + x]! - 0.5) / 0.5;
      const o = y * width + x;
      data[o] = v;
      data[plane + o] = v;
      data[2 * plane + o] = v;
    }
  }
  return { data, width, contentWidth };
}

export interface Decoded {
  text: string;
  /** Mean best-class probability over the emitted characters (0..1). */
  confidence: number;
}

/**
 * Greedy CTC decode of a [T, C] score matrix. Class 0 is the blank, 1..dict.length map to the
 * dictionary, and anything past it is the space PaddleOCR appends.
 */
export function decodeCtc(scores: ArrayLike<number>, steps: number, classes: number, dict: readonly string[]): Decoded {
  let text = "";
  let sum = 0;
  let count = 0;
  let prev = -1;
  for (let t = 0; t < steps; t++) {
    let best = 0;
    let bestScore = -Infinity;
    for (let c = 0; c < classes; c++) {
      const s = scores[t * classes + c]!;
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    if (best !== prev && best !== 0) {
      text += best - 1 < dict.length ? dict[best - 1]! : " ";
      sum += bestScore;
      count++;
    }
    prev = best;
  }
  return { text, confidence: count ? sum / count : 0 };
}

// ───────────────────────── error rate ─────────────────────────

function editDistance(a: readonly string[], b: readonly string[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/** Character error rate: edits needed to turn `hyp` into `ref`, over the length of `ref`. */
export function cer(ref: string, hyp: string, ignoreCase = false): number {
  const norm = (t: string): string[] => [...(ignoreCase ? t.toLowerCase() : t).replace(/\s+/g, " ").trim()];
  const r = norm(ref);
  if (!r.length) return norm(hyp).length ? 1 : 0;
  return editDistance(r, norm(hyp)) / r.length;
}

// ───────────────────────── stroke → line grouping ─────────────────────────

const STRIDE = 4;

interface StrokeBox {
  index: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  cy: number;
}

export interface TextLine {
  /** Indices into the input stroke list, left to right. */
  strokes: number[];
  /** Tilt of the writing on the whole page (dy/dx); lines are levelled by about this much. */
  slope: number;
  minY: number;
  maxY: number;
}

function boxOf(stroke: readonly number[], index: number): StrokeBox | null {
  if (stroke.length < STRIDE) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < stroke.length; i += STRIDE) {
    minX = Math.min(minX, stroke[i]!);
    maxX = Math.max(maxX, stroke[i]!);
    minY = Math.min(minY, stroke[i + 1]!);
    maxY = Math.max(maxY, stroke[i + 1]!);
  }
  return { index, minX, maxX, minY, maxY, cy: (minY + maxY) / 2 };
}

/** Tilts tried when looking for the writing baseline (dy/dx), about ±17°. */
const MAX_SLOPE = 0.3;
const SLOPE_STEP = 0.01;
const ROW_BIN_PX = 4;

/**
 * Tilt of the writing lines (dy/dx, positive = running down to the right), found like a projection-profile
 * deskew: the tilt at which the ink piles up into the sharpest rows. A hand resting on the screen writes
 * lines that drift by a whole line height over one page width, so this has to be undone before lines are
 * split and before a line is shown to the recogniser.
 */
export function baselineSlope(strokes: readonly (readonly number[])[]): number {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const st of strokes) {
    for (let i = 0; i + 1 < st.length; i += STRIDE) {
      xs.push(st[i]!);
      ys.push(st[i + 1]!);
    }
  }
  const n = xs.length;
  if (n < 8) return 0;
  let best = -Infinity;
  let bestSlope = 0;
  for (let k = -Math.round(MAX_SLOPE / SLOPE_STEP); k <= Math.round(MAX_SLOPE / SLOPE_STEP); k++) {
    const slope = k * SLOPE_STEP;
    let lo = Infinity;
    let hi = -Infinity;
    const proj = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const y = ys[i]! - slope * xs[i]!;
      proj[i] = y;
      if (y < lo) lo = y;
      if (y > hi) hi = y;
    }
    const bins = new Float64Array(Math.ceil((hi - lo) / ROW_BIN_PX) + 1);
    for (let i = 0; i < n; i++) bins[Math.floor((proj[i]! - lo) / ROW_BIN_PX)]!++;
    let score = 0;
    for (const c of bins) score += c * c;
    // Among equally sharp tilts prefer the flatter one.
    score -= Math.abs(slope) * 0.01 * n;
    if (score > best) {
      best = score;
      bestSlope = slope;
    }
  }
  return bestSlope;
}

/**
 * Split handwriting into lines. The page tilt is taken out first; then strokes whose vertical centre lies
 * within about one typical stroke height of the line so far belong to it. Lines come out top to bottom,
 * strokes left to right.
 */
export function groupLines(strokes: readonly (readonly number[])[]): TextLine[] {
  const boxes = strokes.map((s, i) => boxOf(s, i)).filter((b): b is StrokeBox => b !== null);
  if (!boxes.length) return [];
  const heights = boxes.map((b) => b.maxY - b.minY).sort((a, b) => a - b);
  const typical = Math.max(18, heights[Math.floor(heights.length / 2)]!);
  const reach = typical * 0.9;

  // Straighten the centres: a line that drifts down to the right is one line, not several.
  const slope = baselineSlope(strokes);
  for (const b of boxes) b.cy -= slope * ((b.minX + b.maxX) / 2);
  // Full stops, commas and dots sit at the foot of a line, well below the centre of its letters, so they
  // are not clustered by height: they join the nearest line afterwards.
  const small = (b: StrokeBox): boolean => b.maxY - b.minY < typical * 0.4 && b.maxX - b.minX < typical * 0.8;
  const letters = boxes.filter((b) => !small(b));
  const marks = letters.length ? boxes.filter(small) : [];
  const sorted = (letters.length ? letters : boxes).sort((a, b) => a.cy - b.cy);
  const groups: { boxes: StrokeBox[]; meanCy: number }[] = [];
  for (const b of sorted) {
    const g = groups[groups.length - 1];
    if (g && Math.abs(b.cy - g.meanCy) <= reach) {
      g.boxes.push(b);
      g.meanCy = g.boxes.reduce((s, x) => s + x.cy, 0) / g.boxes.length;
    } else {
      groups.push({ boxes: [b], meanCy: b.cy });
    }
  }
  for (const m of marks) {
    let nearest = groups[0]!;
    for (const g of groups) if (Math.abs(g.meanCy - m.cy) < Math.abs(nearest.meanCy - m.cy)) nearest = g;
    if (Math.abs(nearest.meanCy - m.cy) <= typical * 3) nearest.boxes.push(m);
    else groups.push({ boxes: [m], meanCy: m.cy });
  }
  return groups
    .sort((a, b) => a.meanCy - b.meanCy)
    .map((g) => ({
      slope,
      strokes: g.boxes.sort((a, b) => (a.minX + a.maxX) / 2 - (b.minX + b.maxX) / 2).map((b) => b.index),
      minY: Math.min(...g.boxes.map((b) => b.minY)),
      maxY: Math.max(...g.boxes.map((b) => b.maxY)),
    }));
}

/** How many leading expected lines the text read matches best, and the error rate against them. */
export function bestPrefix(expected: readonly string[], read: string): { n: number; cer: number } {
  let best = { n: 1, cer: Infinity };
  for (let n = 1; n <= expected.length; n++) {
    const e = cer(expected.slice(0, n).join(" "), read, true);
    if (e < best.cer) best = { n, cer: e };
  }
  return best;
}
