import { groupLines } from "../recog/ctc";
import { STRIDE } from "./gestures";
import { packStrokes, type OverlayInk } from "./persist";

/** Where the export goes: next to the notes, so it syncs like them. */
export const SCRIBBLES_EXPORT_PATH = "Smart Ink/scribbles.json";

export interface LineVerdict {
  textLike: boolean;
  reason: string;
}

/** Handwritten strokes are short; a long, almost straight one is a rule, an underline or a frame. */
const LONG_STROKE_PX = 120;

const no = (reason: string): LineVerdict => ({ textLike: false, reason });

const median = (a: number[]): number => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)] ?? 0;
};

/**
 * Does this group of strokes look like a line of handwriting rather than a drawing, a frame, an
 * underline or a hatching? Deliberately lenient: a doubtful line costs a moment when labelled later,
 * a missed line is lost data. The limits come from the writer's own lines and words (their
 * aspect 1-9, stroke-size ratio 0.3-3.6, ink density 0.05-0.2).
 */
export function classifyLine(strokes: readonly (readonly number[])[]): LineVerdict {
  if (strokes.length < 2) return no("one stroke");
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const sizes: number[] = [];
  const parts: { len: number; chord: number }[] = [];
  for (const s of strokes) {
    let sx0 = Infinity, sx1 = -Infinity, sy0 = Infinity, sy1 = -Infinity, len = 0;
    for (let i = 0; i + 1 < s.length; i += STRIDE) {
      const x = s[i]!, y = s[i + 1]!;
      sx0 = Math.min(sx0, x); sx1 = Math.max(sx1, x); sy0 = Math.min(sy0, y); sy1 = Math.max(sy1, y);
      if (i) len += Math.hypot(x - s[i - STRIDE]!, y - s[i - STRIDE + 1]!);
    }
    minX = Math.min(minX, sx0); maxX = Math.max(maxX, sx1); minY = Math.min(minY, sy0); maxY = Math.max(maxY, sy1);
    sizes.push(Math.max(sx1 - sx0, sy1 - sy0));
    const last = s.length - STRIDE;
    parts.push({ len, chord: Math.hypot(s[last]! - s[0]!, s[last + 1]! - s[1]!) });
  }
  const w = maxX - minX;
  const h = Math.max(maxY - minY, 1);
  const med = Math.max(median(sizes), 1);
  const ink = parts.reduce((a, p) => a + p.len, 0);
  if (w < 40) return no("too small");
  if (w / h < 1.4) return no("not wide enough for a line");
  if (h / med > 5) return no("too tall for a line of writing");
  const straight = parts.filter((p) => p.len > LONG_STROKE_PX && p.chord / p.len > 0.93).reduce((a, p) => a + p.len, 0);
  if (ink > 0 && straight / ink > 0.4) return no("mostly long straight lines (underline, frame, table)");
  if (ink / (w * h) > 0.3) return no("too dense (hatching)");
  return { textLike: true, reason: "ok" };
}

export interface FoundLine {
  index: number;
  strokes: number[][];
  /** Tilt of the writing on the page (dy/dx). */
  slope: number;
  verdict: LineVerdict;
}

/** Split one note's ink into lines and judge each. */
export function findLines(strokes: readonly number[][]): FoundLine[] {
  return groupLines(strokes).map((l, index) => {
    const own = l.strokes.map((i) => strokes[i]!);
    return { index, strokes: own, slope: l.slope, verdict: classifyLine(own) };
  });
}

export interface NoteStats {
  note: string;
  strokes: number;
  lines: number;
  textLines: number;
}

export function summarize(overlays: OverlayInk): { notes: NoteStats[]; strokes: number; lines: number; textLines: number } {
  const notes = Object.keys(overlays)
    .sort()
    .map((note) => {
      const strokes = overlays[note]!;
      const lines = findLines(strokes);
      return { note, strokes: strokes.length, lines: lines.length, textLines: lines.filter((l) => l.verdict.textLike).length };
    })
    .filter((n) => n.strokes > 0);
  const sum = (k: "strokes" | "lines" | "textLines"): number => notes.reduce((a, n) => a + n[k], 0);
  return { notes, strokes: sum("strokes"), lines: sum("lines"), textLines: sum("textLines") };
}

/** The file for training: only lines that look like text, unlabelled (`text` is filled in later). */
export function buildExport(overlays: OverlayInk, exported: string): { body: Record<string, unknown>; count: number } {
  const lines: Record<string, unknown>[] = [];
  for (const note of Object.keys(overlays).sort()) {
    for (const l of findLines(overlays[note]!)) {
      if (!l.verdict.textLike) continue;
      lines.push({ note, line: l.index, slope: Math.round(l.slope * 1000) / 1000, text: null, strokes: packStrokes(l.strokes) });
    }
  }
  return {
    count: lines.length,
    body: {
      format: "smart-ink-lines/1",
      note: "strokes: flat [x, y, pressure, t] per point; page pixels, t in ms from that stroke's own pen-down; text: null until labelled",
      exported,
      count: lines.length,
      lines,
    },
  };
}
