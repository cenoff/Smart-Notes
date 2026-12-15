/**
 * Pure pen-gesture logic (no DOM): scratch-out erase and QuickShape snapping.
 * Strokes are flat arrays of [x, y, pressure, t, x, y, pressure, t, ...].
 */

export const STRIDE = 4;

/** Scratch-out: a dense zig-zag with at least this many direction reversals. */
export const SCRATCH_MIN_TURNS = 5;
export const SCRATCH_MIN_DIAG_PX = 40;
/** Path length over bounding-box diagonal; a circle is ~2.2, a zig-zag is far above. */
export const SCRATCH_MIN_LEN_RATIO = 3.8;
const SCRATCH_PAD_PX = 10;
/** Share of a stroke that has to lie inside the scratch's box at all. */
const SCRATCH_MIN_INSIDE = 0.25;
/** Of those points, the share that must lie right next to the scratch's own path (a dense mesh). */
const SCRATCH_MIN_NEAR = 0.75;
/** "Right next to" in px: about 0.7 of the gap between zig-zag legs, within these limits. */
const SCRATCH_NEAR_MIN_PX = 10;
const SCRATCH_NEAR_MAX_PX = 24;
/** Live erase re-checks the growing stroke at most this often. */
const SCRATCH_LIVE_INTERVAL_MS = 60;

/** QuickShape: pen held still this long after drawing snaps the stroke to a shape. */
export const HOLD_MS = 500;
export const HOLD_JITTER_PX = 6;

const LINE_SNAP_DEG = 4;
const RECT_SNAP_DEG = 10;
const SQUARE_ASPECT = 0.12;
const CIRCLE_ASPECT = 0.12;
/** Errors are RMS distance from the stroke to the fitted shape, divided by shape size (perimeter / 2π). */
const ELLIPSE_MAX_ERR = 0.15;
const POLYGON_MAX_ERR = 0.14;
const QUAD_MAX_ERR = 0.04;
/** The worst share of points ignored when scoring polygons, so a stray hook doesn't sink the fit. */
const ERROR_TRIM_SHARE = 0.15;
/** Start-to-end gap as a share of stroke length: how open a shape may be and still count as closed. */
const ELLIPSE_MAX_GAP = 0.3;
const POLYGON_MAX_GAP = 0.35;
/** Ramer–Douglas–Peucker tolerances to try (share of bounding-box diagonal), strictest first. */
const RDP_TOLERANCES = [0.04, 0.06, 0.09, 0.13];
/** Shares of the stroke's length we try cutting off each end, to drop a curled pen tip or overshoot. */
const END_TRIMS = [0, 0.05, 0.1, 0.15];
const TRIM_PENALTY = 0.25;

/** Fires `onHold` once the pen has rested (within the jitter radius) for HOLD_MS. */
export class HoldDetector {
  private anchor: Pt | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly onHold: () => void) {}

  /** Feed every pen position; re-arms the timer whenever the pen moves beyond the jitter radius. */
  move(x: number, y: number): void {
    if (this.anchor && Math.hypot(x - this.anchor.x, y - this.anchor.y) <= HOLD_JITTER_PX) return;
    this.anchor = { x, y };
    clearTimeout(this.timer);
    this.timer = setTimeout(this.onHold, HOLD_MS);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

interface Pt {
  x: number;
  y: number;
}

export interface Shape {
  kind: "line" | "circle" | "ellipse" | "rect" | "triangle" | "quad";
  /** x, y pairs. */
  pts: number[];
  detail: string;
}

export interface ScratchMetrics {
  turns: number;
  ratio: number;
  diag: number;
}

const dist = (a: Pt, b: Pt): number => Math.hypot(a.x - b.x, a.y - b.y);

function toPoints(pts: number[]): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i + 1 < pts.length; i += STRIDE) out.push({ x: pts[i]!, y: pts[i + 1]! });
  return out;
}

function bounds(P: Pt[]): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of P) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  return { minX, minY, maxX, maxY };
}

function pathLength(P: Pt[]): number {
  let len = 0;
  for (let i = 1; i < P.length; i++) len += dist(P[i - 1]!, P[i]!);
  return len;
}

/** Evenly spaced points along the path. */
function resample(P: Pt[], step: number): Pt[] {
  if (P.length < 2) return P.slice();
  const out: Pt[] = [P[0]!];
  let carry = 0;
  let prev = P[0]!;
  for (let i = 1; i < P.length; i++) {
    const cur = P[i]!;
    let d = dist(prev, cur);
    while (carry + d >= step) {
      const t = (step - carry) / d;
      prev = { x: prev.x + (cur.x - prev.x) * t, y: prev.y + (cur.y - prev.y) * t };
      out.push(prev);
      d = dist(prev, cur);
      carry = 0;
    }
    carry += d;
    prev = cur;
  }
  const last = P[P.length - 1]!;
  if (dist(out[out.length - 1]!, last) > step * 0.3) out.push(last);
  return out;
}

// ───────────────────────── scratch-out ─────────────────────────

export function scratchMetrics(pts: number[]): ScratchMetrics {
  const P = resample(toPoints(pts), 4);
  const b = bounds(P);
  const diag = P.length ? Math.hypot(b.maxX - b.minX, b.maxY - b.minY) : 0;
  const len = pathLength(P);

  const WINDOW = 3;
  let turns = 0;
  let ref: Pt | null = null;
  for (let i = WINDOW; i < P.length; i++) {
    const dx = P[i]!.x - P[i - WINDOW]!.x;
    const dy = P[i]!.y - P[i - WINDOW]!.y;
    const m = Math.hypot(dx, dy);
    if (m < 6) continue;
    const dir = { x: dx / m, y: dy / m };
    if (!ref) {
      ref = dir;
    } else if (dir.x * ref.x + dir.y * ref.y < -0.5) {
      turns++;
      ref = dir;
    }
  }
  return { turns, ratio: diag > 0 ? len / diag : 0, diag };
}

export const looksLikeScratch = (m: ScratchMetrics): boolean =>
  m.turns >= SCRATCH_MIN_TURNS && m.diag >= SCRATCH_MIN_DIAG_PX && m.ratio >= SCRATCH_MIN_LEN_RATIO;

/**
 * Indices of existing strokes the scratch covers, or null when the new stroke is not a scratch,
 * or nothing lies under it (so a zig-zag letter like "ш" on empty paper stays ink).
 */
export function findScratchTargets(
  scratch: number[],
  strokes: readonly number[][],
): { metrics: ScratchMetrics; hit: number[] | null; report: string } {
  const metrics = scratchMetrics(scratch);
  if (!looksLikeScratch(metrics)) return { metrics, hit: null, report: "" };

  const b = bounds(toPoints(scratch));
  const x0 = b.minX - SCRATCH_PAD_PX;
  const y0 = b.minY - SCRATCH_PAD_PX;
  const x1 = b.maxX + SCRATCH_PAD_PX;
  const y1 = b.maxY + SCRATCH_PAD_PX;

  // A real scratch is a dense mesh: the legs of the zig-zag are only a few px apart, so whatever it
  // erases has its points hugging the scratch's own path. Letters merely crossing old ink do not.
  const S = resample(toPoints(scratch), 4);
  const spacing = Math.max(b.maxX - b.minX, b.maxY - b.minY) / (metrics.turns + 1);
  const near = Math.min(SCRATCH_NEAR_MAX_PX, Math.max(SCRATCH_NEAR_MIN_PX, spacing * 0.7));

  const hit: number[] = [];
  const notes: string[] = [];
  strokes.forEach((stroke, index) => {
    const P = resample(toPoints(stroke), 4);
    if (!P.length) return;
    const inside = P.filter((p) => p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1);
    const insideShare = inside.length / P.length;
    if (insideShare < SCRATCH_MIN_INSIDE) return;
    const close = inside.filter((p) => S.some((q) => Math.abs(q.x - p.x) <= near && Math.abs(q.y - p.y) <= near && dist(p, q) <= near));
    const nearShare = close.length / inside.length;
    notes.push(`#${index}:in=${insideShare.toFixed(2)},near=${nearShare.toFixed(2)}`);
    if (nearShare >= SCRATCH_MIN_NEAR) hit.push(index);
  });
  const report = `D=${near.toFixed(0)}px ${notes.join(" ")}`;
  return { metrics, hit: hit.length ? hit : null, report };
}

/**
 * Erases while the pen is still scratching instead of waiting for pen-up: once the growing stroke
 * is a scratch that covers something, those strokes go at once, and anything the zig-zag reaches
 * afterwards goes too.
 */
export class LiveScratch {
  erasing = false;
  /** Why the last erase fired (for the on-screen log). */
  report = "";
  private last = -Infinity;

  /** Indices (into `strokes`) to erase right now, or null when nothing changed. `now` is in ms. */
  update(pts: number[], strokes: readonly number[][], now: number): number[] | null {
    if (now - this.last < SCRATCH_LIVE_INTERVAL_MS || !strokes.length) return null;
    this.last = now;
    const { metrics, hit, report } = findScratchTargets(pts, strokes);
    if (!hit) return null;
    this.report = `turns=${metrics.turns} len/diag=${metrics.ratio.toFixed(1)} ${report}`;
    this.erasing = true;
    return hit;
  }
}

// ───────────────────────── QuickShape ─────────────────────────

function perpDistance(p: Pt, a: Pt, b: Pt): number {
  const len = dist(a, b);
  if (len < 1e-6) return dist(p, a);
  return Math.abs((b.x - a.x) * (a.y - p.y) - (a.x - p.x) * (b.y - a.y)) / len;
}

function segmentDistance(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-9) return dist(p, a);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function rdp(P: Pt[], eps: number): Pt[] {
  if (P.length < 3) return P.slice();
  const a = P[0]!;
  const b = P[P.length - 1]!;
  let index = 0;
  let max = 0;
  for (let i = 1; i < P.length - 1; i++) {
    const d = perpDistance(P[i]!, a, b);
    if (d > max) {
      max = d;
      index = i;
    }
  }
  if (max <= eps) return [a, b];
  return rdp(P.slice(0, index + 1), eps).slice(0, -1).concat(rdp(P.slice(index), eps));
}

/** Drop vertices that are (nearly) in line with their neighbours or too close to them. */
function cleanPolygon(V: Pt[], minEdge: number): Pt[] {
  const poly = V.slice();
  let changed = true;
  while (changed && poly.length > 3) {
    changed = false;
    for (let i = 0; i < poly.length; i++) {
      const prev = poly[(i + poly.length - 1) % poly.length]!;
      const cur = poly[i]!;
      const next = poly[(i + 1) % poly.length]!;
      const a = Math.atan2(cur.y - prev.y, cur.x - prev.x);
      const b = Math.atan2(next.y - cur.y, next.x - cur.x);
      let turn = Math.abs(b - a);
      if (turn > Math.PI) turn = 2 * Math.PI - turn;
      if (turn < (15 * Math.PI) / 180 || dist(prev, cur) < minEdge) {
        poly.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return poly;
}

const flat = (P: Pt[]): number[] => P.flatMap((p) => [p.x, p.y]);

/** Robust RMS distance from the stroke to a closed polygon, relative to the polygon's size. */
function polygonError(P: Pt[], poly: Pt[]): number {
  let perimeter = 0;
  for (let i = 0; i < poly.length; i++) perimeter += dist(poly[i]!, poly[(i + 1) % poly.length]!);
  const d2 = P.map((p) => {
    let d = Infinity;
    for (let i = 0; i < poly.length; i++) d = Math.min(d, segmentDistance(p, poly[i]!, poly[(i + 1) % poly.length]!));
    return d * d;
  }).sort((x, y) => x - y);
  const keep = Math.max(1, Math.floor(d2.length * (1 - ERROR_TRIM_SHARE)));
  let sum = 0;
  for (let i = 0; i < keep; i++) sum += d2[i]!;
  return Math.sqrt(sum / keep) / (perimeter / (2 * Math.PI));
}

interface Candidate {
  shape: Shape;
  err: number;
}

function fitEllipse(P: Pt[]): Candidate | null {
  const n = P.length;
  const cx = P.reduce((s, p) => s + p.x, 0) / n;
  const cy = P.reduce((s, p) => s + p.y, 0) / n;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const p of P) {
    sxx += (p.x - cx) ** 2;
    syy += (p.y - cy) ** 2;
    sxy += (p.x - cx) * (p.y - cy);
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const c = Math.cos(theta);
  const s = Math.sin(theta);

  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  const uv = P.map((p) => {
    const u = (p.x - cx) * c + (p.y - cy) * s;
    const v = -(p.x - cx) * s + (p.y - cy) * c;
    uMin = Math.min(uMin, u);
    uMax = Math.max(uMax, u);
    vMin = Math.min(vMin, v);
    vMax = Math.max(vMax, v);
    return { u, v };
  });
  const a = (uMax - uMin) / 2;
  const b = (vMax - vMin) / 2;
  if (a < 6 || b < 6) return null;
  const uc = (uMax + uMin) / 2;
  const vc = (vMax + vMin) / 2;

  let err = 0;
  for (const { u, v } of uv) err += (Math.hypot((u - uc) / a, (v - vc) / b) - 1) ** 2;
  const rms = Math.sqrt(err / n);

  const ox = cx + uc * c - vc * s;
  const oy = cy + uc * s + vc * c;
  const circle = Math.abs(a - b) / Math.max(a, b) < CIRCLE_ASPECT;
  const ra = circle ? (a + b) / 2 : a;
  const rb = circle ? (a + b) / 2 : b;
  const out: Pt[] = [];
  const STEPS = 72;
  for (let i = 0; i <= STEPS; i++) {
    const t = (i / STEPS) * 2 * Math.PI;
    const u = ra * Math.cos(t);
    const v = rb * Math.sin(t);
    out.push({ x: ox + u * c - v * s, y: oy + u * s + v * c });
  }
  return {
    err: rms,
    shape: {
      kind: circle ? "circle" : "ellipse",
      pts: flat(out),
      detail: `rms=${rms.toFixed(3)} a=${ra.toFixed(0)} b=${rb.toFixed(0)}`,
    },
  };
}

/** Interior angle at V[i] in degrees. */
function cornerAngle(V: Pt[], i: number): number {
  const a = V[(i + V.length - 1) % V.length]!;
  const b = V[i]!;
  const c = V[(i + 1) % V.length]!;
  const v1 = { x: a.x - b.x, y: a.y - b.y };
  const v2 = { x: c.x - b.x, y: c.y - b.y };
  const cos = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) || 1);
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
}

/** A rectangle's corners are all near 90°; a triangle with a phantom vertex mid-edge has one near 180°. */
const RECT_ANGLE_RANGE: [number, number] = [55, 125];

/** Opposite sides of a rectangle are parallel. Rounds off a triangle whose corner was split in two. */
const RECT_PARALLEL_DEG = 30;

function oppositeSidesParallel(V: Pt[]): boolean {
  const dir = (a: Pt, b: Pt): number => Math.atan2(b.y - a.y, b.x - a.x);
  const diff = (p: number, q: number): number => {
    const d = Math.abs(((p - q) * 180) / Math.PI) % 180;
    return Math.min(d, 180 - d);
  };
  return (
    diff(dir(V[0]!, V[1]!), dir(V[3]!, V[2]!)) <= RECT_PARALLEL_DEG &&
    diff(dir(V[1]!, V[2]!), dir(V[0]!, V[3]!)) <= RECT_PARALLEL_DEG
  );
}

/** Best rectangle for a stroke whose corner detection found four vertices V. */
function fitRect(P: Pt[], V: Pt[]): Pt[] {
  // Orientation: length-weighted circular mean of the edge directions folded into one quarter turn.
  let sin4 = 0;
  let cos4 = 0;
  for (let i = 0; i < 4; i++) {
    const a = V[i]!;
    const b = V[(i + 1) % 4]!;
    const theta = Math.atan2(b.y - a.y, b.x - a.x);
    const len = dist(a, b);
    sin4 += len * Math.sin(4 * theta);
    cos4 += len * Math.cos(4 * theta);
  }
  let alpha = Math.atan2(sin4, cos4) / 4;
  const deg = (((alpha * 180) / Math.PI) % 90 + 90) % 90;
  if (Math.min(deg, 90 - deg) < RECT_SNAP_DEG) alpha = 0;

  const e1 = { x: Math.cos(alpha), y: Math.sin(alpha) };
  const e2 = { x: -Math.sin(alpha), y: Math.cos(alpha) };
  const us = P.map((p) => p.x * e1.x + p.y * e1.y).sort((x, y) => x - y);
  const vs = P.map((p) => p.x * e2.x + p.y * e2.y).sort((x, y) => x - y);
  // 2% / 98% percentiles instead of min/max: one overshooting tip must not stretch the box.
  const lo = Math.floor(P.length * 0.02);
  const hi = Math.min(P.length - 1, Math.ceil(P.length * 0.98) - 1);
  let u0 = us[lo]!;
  let u1 = us[hi]!;
  let v0 = vs[lo]!;
  let v1 = vs[hi]!;

  const w = u1 - u0;
  const h = v1 - v0;
  if (Math.abs(w - h) / Math.max(w, h) < SQUARE_ASPECT) {
    const side = (w + h) / 2;
    const um = (u0 + u1) / 2;
    const vm = (v0 + v1) / 2;
    u0 = um - side / 2;
    u1 = um + side / 2;
    v0 = vm - side / 2;
    v1 = vm + side / 2;
  }
  const at = (u: number, v: number): Pt => ({ x: u * e1.x + v * e2.x, y: u * e1.y + v * e2.y });
  return [at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)];
}

function fitLine(P: Pt[], len: number, diag: number): Shape | null {
  const a = P[0]!;
  const b = P[P.length - 1]!;
  const chord = dist(a, b);
  if (chord < 20 || len / chord > 1.12) return null;
  let maxDev = 0;
  for (const p of P) maxDev = Math.max(maxDev, perpDistance(p, a, b));
  if (maxDev > Math.max(6, 0.07 * diag)) return null;

  let angle = Math.atan2(b.y - a.y, b.x - a.x);
  const step = Math.PI / 4;
  const snapped = Math.round(angle / step) * step;
  if (Math.abs(angle - snapped) < (LINE_SNAP_DEG * Math.PI) / 180) angle = snapped;
  const end = { x: a.x + chord * Math.cos(angle), y: a.y + chord * Math.sin(angle) };
  return { kind: "line", pts: flat([a, end]), detail: `len=${chord.toFixed(0)} dev=${maxDev.toFixed(1)}` };
}

/** Cut `head` / `tail` (shares of path length) off the ends of a resampled stroke. */
function trimEnds(P: Pt[], head: number, tail: number): Pt[] {
  if (!head && !tail) return P;
  const total = pathLength(P);
  const from = head * total;
  const to = total - tail * total;
  const out: Pt[] = [];
  let run = 0;
  for (let i = 0; i < P.length; i++) {
    if (i > 0) run += dist(P[i - 1]!, P[i]!);
    if (run >= from && run <= to) out.push(P[i]!);
  }
  return out;
}

/** Shape candidates for one (already trimmed) stroke. */
function fitCandidates(P: Pt[]): { candidates: Candidate[]; notes: string[] } {
  const b = bounds(P);
  const diag = Math.hypot(b.maxX - b.minX, b.maxY - b.minY);
  const len = pathLength(P);
  const gap = dist(P[0]!, P[P.length - 1]!) / len;
  const notes: string[] = [`gap=${gap.toFixed(2)}`];
  const candidates: Candidate[] = [];

  if (gap <= ELLIPSE_MAX_GAP) {
    const e = fitEllipse(P);
    if (e) {
      notes.push(`ellipseErr=${e.err.toFixed(3)}`);
      if (e.err <= ELLIPSE_MAX_ERR) candidates.push(e);
    }
  }

  if (gap <= POLYGON_MAX_GAP) {
    let rectBest: Candidate | null = null;
    let triBest: Candidate | null = null;
    let quadBest: Candidate | null = null;
    const counts: number[] = [];
    // RDP pins its first point as a vertex. Starting at the stroke's own start puts a fake corner
    // mid-edge whenever the pen began there, so also start at the point farthest from the centre.
    const cx = P.reduce((sum, p) => sum + p.x, 0) / P.length;
    const cy = P.reduce((sum, p) => sum + p.y, 0) / P.length;
    let far = 0;
    for (let i = 1; i < P.length; i++) {
      if (Math.hypot(P[i]!.x - cx, P[i]!.y - cy) > Math.hypot(P[far]!.x - cx, P[far]!.y - cy)) far = i;
    }
    const rotated = [...P.slice(far), ...P.slice(0, far)];
    const variants = [P, rotated].map((path) => [...path, path[0]!]);
    for (const [tol, closed] of RDP_TOLERANCES.flatMap((t) => variants.map((v) => [t, v] as const))) {
      const V = cleanPolygon(rdp(closed, tol * diag).slice(0, -1), 0.08 * diag);
      counts.push(V.length);
      if (V.length === 4) {
        const rectangular = oppositeSidesParallel(V) && V.every((_, i) => {
          const angle = cornerAngle(V, i);
          return angle >= RECT_ANGLE_RANGE[0] && angle <= RECT_ANGLE_RANGE[1];
        });
        const rect = fitRect(P, V);
        const err = polygonError(P, rect);
        if (rectangular && (!rectBest || err < rectBest.err)) {
          rectBest = { err, shape: { kind: "rect", pts: flat([...rect, rect[0]!]), detail: `err=${err.toFixed(3)}` } };
        }
        const qErr = polygonError(P, V);
        if (!quadBest || qErr < quadBest.err) {
          quadBest = { err: qErr, shape: { kind: "quad", pts: flat([...V, V[0]!]), detail: `err=${qErr.toFixed(3)}` } };
        }
      } else if (V.length === 3) {
        const err = polygonError(P, V);
        if (!triBest || err < triBest.err) {
          triBest = { err, shape: { kind: "triangle", pts: flat([...V, V[0]!]), detail: `err=${err.toFixed(3)}` } };
        }
      }
    }
    notes.push(
      `corners@tol=[${counts.join(",")}]`,
      `rectErr=${rectBest ? rectBest.err.toFixed(3) : "-"}`,
      `triErr=${triBest ? triBest.err.toFixed(3) : "-"}`,
      `quadErr=${quadBest ? quadBest.err.toFixed(3) : "-"}`,
    );
    const rectOk = !!rectBest && rectBest.err <= POLYGON_MAX_ERR;
    const triOk = !!triBest && triBest.err <= POLYGON_MAX_ERR;
    if (rectOk) candidates.push(rectBest!);
    if (triOk) candidates.push(triBest!);
    // A free quadrilateral always fits at least as well as a triangle (it has one more corner to
    // spend), so it is a last resort: only when neither a rectangle nor a triangle explains the stroke.
    if (!rectOk && !triOk && quadBest && quadBest.err <= QUAD_MAX_ERR) candidates.push(quadBest);
  }
  return { candidates, notes };
}

export interface ShapeAnalysis {
  shape: Shape | null;
  /** Why it did or didn't snap; goes to the on-screen log for tuning. */
  report: string;
}

/** Recognise a held stroke as a line, circle/ellipse, rectangle/square, triangle or quadrilateral. */
export function analyzeShape(pts: number[]): ShapeAnalysis {
  const P = resample(toPoints(pts), 3);
  if (P.length < 8) return { shape: null, report: "too short" };
  const b = bounds(P);
  const diag = Math.hypot(b.maxX - b.minX, b.maxY - b.minY);
  if (diag < 24) return { shape: null, report: `too small diag=${diag.toFixed(0)}` };

  const line = fitLine(P, pathLength(P), diag);
  if (line) return { shape: line, report: "line" };

  let best: { cand: Candidate; score: number; trim: string; notes: string[] } | null = null;
  let untrimmedNotes: string[] = [];
  for (const head of END_TRIMS) {
    for (const tail of END_TRIMS) {
      const T = trimEnds(P, head, tail);
      if (T.length < 8) continue;
      const { candidates, notes } = fitCandidates(T);
      if (!head && !tail) untrimmedNotes = notes;
      for (const cand of candidates) {
        const score = cand.err + TRIM_PENALTY * (head + tail);
        if (!best || score < best.score) best = { cand, score, trim: `${head}/${tail}`, notes };
      }
    }
  }

  if (!best) return { shape: null, report: `${untrimmedNotes.join(" ")} (no fit even with end-trimming)` };
  return { shape: best.cand.shape, report: `trim=${best.trim} ${best.notes.join(" ")}` };
}

export const recognizeShape = (pts: number[]): Shape | null => analyzeShape(pts).shape;

/** Turn a recognised shape back into a stroke, keeping the original pressure and timing. */
export function shapeToStroke(shape: Shape, original: number[]): number[] {
  const count = shape.pts.length / 2;
  const n = original.length / STRIDE;
  let pressure = 0.5;
  if (n) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += original[i * STRIDE + 2]!;
    pressure = sum / n;
  }
  const t0 = original[3] ?? 0;
  const t1 = original[original.length - 1] ?? t0;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(shape.pts[i * 2]!, shape.pts[i * 2 + 1]!, pressure, t0 + ((t1 - t0) * i) / Math.max(1, count - 1));
  }
  return out;
}

/** Compact, replayable dump of a stroke for the log: ~`max` evenly spaced integer points. */
export function dumpStroke(pts: number[], max = 60): string {
  const P = resample(toPoints(pts), Math.max(3, pathLength(toPoints(pts)) / max));
  return P.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`).join(" ");
}
