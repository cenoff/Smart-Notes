import type { InputArbiter } from "../input/arbiter";
import { fmt, type Logger } from "../log";
import {
  HoldDetector,
  STRIDE,
  LiveScratch,
  findScratchTargets,
  analyzeShape,
  dumpStroke,
  shapeToStroke,
} from "./gestures";

const MIN_W = 96;
const MIN_H = 64;

type Corner = "nw" | "ne" | "sw" | "se";
const CORNERS: readonly Corner[] = ["nw", "ne", "sw", "se"];

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface InkGesture {
  kind: "ink";
  id: number;
  t0: number;
  pts: number[];
  /** Fires QuickShape when the pen rests. */
  hold: HoldDetector;
  snapped: boolean;
  scratch: LiveScratch;
}

interface TransformGesture {
  kind: "move" | "resize";
  id: number;
  corner: Corner | null;
  x0: number;
  y0: number;
  scrollLeft0: number;
  scrollTop0: number;
  start: Rect;
  cur: Rect;
  latest: { x: number; y: number };
  applied: { dx: number; dy: number };
  t0: number;
  moves: number;
  coalesced: number;
  lastMove: number;
  maxGap: number;
  frames: number;
  frameMs: number;
  frameMax: number;
  raf: number;
}

type Gesture = InkGesture | TransformGesture;

const cornerOf = (t: EventTarget | null): Corner | null => {
  const c = t instanceof Element ? t.closest<HTMLElement>(".ink-handle")?.dataset.corner : undefined;
  return (c as Corner | undefined) ?? null;
};

function resized(start: Rect, corner: Corner, dx: number, dy: number): Rect {
  let { x, y } = start;
  let w: number;
  let h: number;
  if (corner.endsWith("e")) {
    w = Math.max(MIN_W, start.w + dx);
  } else {
    w = Math.max(MIN_W, start.w - dx);
    x = start.x + start.w - w;
  }
  if (corner.startsWith("s")) {
    h = Math.max(MIN_H, start.h + dy);
  } else {
    h = Math.max(MIN_H, start.h - dy);
    y = start.y + start.h - h;
  }
  return { x, y, w, h };
}

/**
 * A handwriting surface living inside the note's scroller, so it scrolls with
 * the text natively. Pen draws; a finger moves/resizes it once it is selected.
 */
export class InkBlock {
  readonly el: HTMLElement;
  selected = false;

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly strokes: number[][] = [];
  private readonly dpr = window.devicePixelRatio || 1;
  private readonly offPenDown: () => void;
  private rect: Rect;
  private gesture: Gesture | null = null;

  constructor(
    private readonly host: HTMLElement,
    rect: Rect,
    private readonly arbiter: InputArbiter,
    private readonly log: Logger,
    readonly id: number,
  ) {
    this.rect = rect;
    this.el = host.createDiv({ cls: "ink-block" });
    this.canvas = this.el.createEl("canvas", { cls: "ink-canvas" });
    this.ctx = this.canvas.getContext("2d")!;
    for (const c of CORNERS) this.el.createDiv({ cls: `ink-handle ink-handle-${c}`, attr: { "data-corner": c } });
    this.layout(rect);

    this.el.addEventListener("pointerdown", (e) => this.onDown(e));
    this.el.addEventListener("pointermove", (e) => this.onMove(e));
    this.el.addEventListener("pointerup", (e) => this.onEnd(e, false));
    this.el.addEventListener("pointercancel", (e) => this.onEnd(e, true));
    this.el.addEventListener("lostpointercapture", (e) => {
      if (this.gesture?.kind === "ink" && e.pointerId === this.gesture.id) this.finishInk("lostcapture");
    });
    this.offPenDown = arbiter.onPenDown(() => this.abortFinger("pen down"));
  }

  setSelected(on: boolean): void {
    this.selected = on;
    this.el.toggleClass("is-selected", on);
  }

  /** Distance between where the block is on screen and where it should be (scroll sanity check). */
  drift(): number {
    if (this.gesture?.kind === "move" || this.gesture?.kind === "resize") return 0;
    const hr = this.host.getBoundingClientRect();
    const r = this.el.getBoundingClientRect();
    const x = r.left - hr.left - this.host.clientLeft + this.host.scrollLeft;
    const y = r.top - hr.top - this.host.clientTop + this.host.scrollTop;
    return Math.hypot(x - this.rect.x, y - this.rect.y);
  }

  /** Erased stroke batches, newest last; `group` marks the first batch of one scratch gesture. */
  private readonly undoStack: { removed: { index: number; stroke: number[] }[]; group: boolean }[] = [];

  /** Remove strokes (highest index first so earlier splices don't shift the rest), remembering them. */
  private eraseStrokes(hit: number[], group: boolean): void {
    const removed = [...hit].sort((a, b) => a - b).map((index) => ({ index, stroke: this.strokes[index]! }));
    for (const index of [...hit].sort((a, b) => b - a)) this.strokes.splice(index, 1);
    this.undoStack.push({ removed, group });
    this.redraw();
  }

  /** Bring back the last scratch's strokes. Returns false when there is nothing to undo. */
  undoErase(): boolean {
    let restored = 0;
    for (let batch = this.undoStack.pop(); batch; batch = this.undoStack.pop()) {
      for (const { index, stroke } of batch.removed) this.strokes.splice(index, 0, stroke);
      restored += batch.removed.length;
      if (batch.group) break;
    }
    if (restored) this.redraw();
    return restored > 0;
  }

  /** Committed strokes, for recognition. */
  getStrokes(): readonly (readonly number[])[] {
    return this.strokes;
  }

  destroy(): void {
    if (this.gesture?.kind === "ink") this.gesture.hold.stop();
    this.offPenDown();
    this.el.remove();
  }

  // ---------- layout ----------

  private layout(r: Rect): void {
    const s = this.el.style;
    s.left = `${r.x}px`;
    s.top = `${r.y}px`;
    s.width = `${r.w}px`;
    s.height = `${r.h}px`;
    this.resizeCanvas(r);
  }

  private resizeCanvas(r: Rect): void {
    const w = Math.round(r.w * this.dpr);
    const h = Math.round(r.h * this.dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.ctx.lineCap = "round";
      this.ctx.lineJoin = "round";
      this.ctx.strokeStyle = "#e0245e";
      this.redraw();
    }
  }

  private snap(v: number): number {
    return Math.round(v * this.dpr) / this.dpr;
  }

  // ---------- pointer routing ----------

  private onDown(e: PointerEvent): void {
    if (e.pointerType === "pen") {
      // One pen only: a new pen-down means any earlier stroke is over, even if its pointerup never reached us.
      if (this.gesture?.kind === "ink") this.finishInk("superseded by next pen-down");
      const corner = cornerOf(e.target);
      if (corner && this.selected) this.beginTransform(e, "resize", corner);
      else this.beginInk(e);
      return;
    }
    if (this.arbiter.isPalmPointer(e.pointerId) || this.gesture || !this.selected) return;
    const corner = cornerOf(e.target);
    this.beginTransform(e, corner ? "resize" : "move", corner);
  }

  private onMove(e: PointerEvent): void {
    const g = this.gesture;
    if (!g || e.pointerId !== g.id) return;
    const batch = e.getCoalescedEvents?.() ?? [];
    const events = batch.length ? batch : [e];

    if (g.kind === "ink") {
      const rect = this.canvas.getBoundingClientRect();
      for (const p of events) this.addPoint(g, p, rect);
      return;
    }
    g.moves++;
    g.coalesced += events.length;
    g.maxGap = Math.max(g.maxGap, e.timeStamp - g.lastMove);
    g.lastMove = e.timeStamp;
    g.latest = { x: e.clientX, y: e.clientY };
    if (!g.raf) g.raf = requestAnimationFrame(() => this.frame(g));
  }

  private onEnd(e: PointerEvent, cancelled: boolean): void {
    const g = this.gesture;
    if (!g || e.pointerId !== g.id) return;
    if (g.kind === "ink") {
      this.finishInk(cancelled ? "pointercancel" : "up");
      return;
    }
    this.gesture = null;
    this.finishTransform(g, cancelled ? "pointercancel" : null);
  }

  // ---------- ink ----------

  private finishInk(why: string): void {
    const g = this.gesture;
    if (g?.kind !== "ink") return;
    this.gesture = null;
    g.hold.stop();
    if (!g.pts.length) return;
    if (g.scratch.erasing) {
      this.log.write(`SCRATCH done in block#${this.id} (${why})`);
      return;
    }

    if (!g.snapped) {
      const { metrics, hit, report } = findScratchTargets(g.pts, this.strokes);
      const note = `turns=${metrics.turns} len/diag=${fmt(metrics.ratio)} diag=${fmt(metrics.diag, 0)}`;
      if (hit) {
        this.eraseStrokes(hit, true);
        this.log.write(`SCRATCH erased ${hit.length} stroke(s) in block#${this.id} (${note}) ${report}`);
        return;
      }
      if (metrics.turns >= 3) this.log.write(`scratch-like but not erasing: ${note}`);
    }
    this.strokes.push(g.pts);
    this.log.write(
      `INK block#${this.id} stroke #${this.strokes.length} points=${g.pts.length / STRIDE} (${why})` +
        (g.snapped ? " [shape]" : ""),
    );
  }

  /** Pen rested after drawing: replace the stroke with the shape it was aiming for. */
  private snapToShape(g: InkGesture): void {
    if (this.gesture !== g || g.snapped || g.scratch.erasing) return;
    const { shape, report } = analyzeShape(g.pts);
    // Raw stroke for offline replay: paste it back and the recognizer can be tuned on real handwriting.
    this.log.write(`STROKE ${dumpStroke(g.pts)}`);
    if (!shape) {
      this.log.write(`HOLD: no shape (${g.pts.length / STRIDE} pts) ${report}`);
      return;
    }
    g.pts = shapeToStroke(shape, g.pts);
    g.snapped = true;
    this.redraw(g.pts);
    this.log.write(`QUICKSHAPE ${shape.kind} (${shape.detail}) ${report}`);
  }

  private beginInk(e: PointerEvent): void {
    if (this.gesture) {
      this.log.write(`INK refused: ${this.gesture.kind} gesture still active (id=${this.gesture.id})`);
      return;
    }
    try {
      this.el.setPointerCapture(e.pointerId);
    } catch (err) {
      this.log.write(`INK setPointerCapture failed: ${String(err)}`);
    }
    const g: InkGesture = {
      kind: "ink",
      id: e.pointerId,
      t0: e.timeStamp,
      pts: [],
      hold: new HoldDetector(() => this.snapToShape(g)),
      snapped: false,
      scratch: new LiveScratch(),
    };
    this.gesture = g;
    this.addPoint(g, e, this.canvas.getBoundingClientRect());
  }

  private addPoint(g: InkGesture, p: PointerEvent, rect: DOMRect): void {
    if (g.snapped) return;
    if (g.scratch.erasing) {
      // Already erasing: keep the pen's trail off the canvas, but let the zig-zag reach more strokes.
      g.pts.push(p.clientX - rect.left, p.clientY - rect.top, 0.5, p.timeStamp - g.t0);
      const hit = g.scratch.update(g.pts, this.strokes, p.timeStamp);
      if (hit) {
        this.eraseStrokes(hit, false);
        this.log.write(`SCRATCH erased ${hit.length} more stroke(s) in block#${this.id} (live)`);
      }
      return;
    }
    g.hold.move(p.clientX, p.clientY);
    const x = p.clientX - rect.left;
    const y = p.clientY - rect.top;
    const pressure = this.arbiter.pressure();
    const n = g.pts.length;
    if (n >= STRIDE) this.segment(g.pts[n - 4]!, g.pts[n - 3]!, x, y, pressure);
    g.pts.push(x, y, pressure, p.timeStamp - g.t0);

    const hit = g.scratch.update(g.pts, this.strokes, p.timeStamp);
    if (hit) {
      this.eraseStrokes(hit, true);
      this.log.write(
        `SCRATCH erased ${hit.length} stroke(s) in block#${this.id} after ${fmt(p.timeStamp - g.t0, 0)}ms (live) ${g.scratch.report}`,
      );
    }
  }

  private segment(x0: number, y0: number, x1: number, y1: number, pressure: number): void {
    this.ctx.lineWidth = 1 + pressure * 3.5;
    this.ctx.beginPath();
    this.ctx.moveTo(x0, y0);
    this.ctx.lineTo(x1, y1);
    this.ctx.stroke();
  }

  private redraw(live?: number[]): void {
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const all = live ? [...this.strokes, live] : this.strokes;
    for (const pts of all) {
      for (let i = STRIDE; i < pts.length; i += STRIDE) {
        this.segment(pts[i - 4]!, pts[i - 3]!, pts[i]!, pts[i + 1]!, pts[i + 2]!);
      }
    }
  }

  // ---------- move / resize ----------

  private beginTransform(e: PointerEvent, kind: "move" | "resize", corner: Corner | null): void {
    if (this.gesture) return;
    this.el.setPointerCapture(e.pointerId);
    const now = performance.now();
    this.gesture = {
      kind,
      id: e.pointerId,
      corner,
      x0: e.clientX,
      y0: e.clientY,
      scrollLeft0: this.host.scrollLeft,
      scrollTop0: this.host.scrollTop,
      start: { ...this.rect },
      cur: { ...this.rect },
      latest: { x: e.clientX, y: e.clientY },
      applied: { dx: 0, dy: 0 },
      t0: now,
      moves: 0,
      coalesced: 0,
      lastMove: e.timeStamp,
      maxGap: 0,
      frames: 0,
      frameMs: 0,
      frameMax: 0,
      raf: 0,
    };
  }

  private frame(g: TransformGesture): void {
    g.raf = 0;
    const t = performance.now();
    // Pointer coordinates are viewport-based; add how far the scroller moved since the gesture began.
    const dx = g.latest.x - g.x0 + (this.host.scrollLeft - g.scrollLeft0);
    const dy = g.latest.y - g.y0 + (this.host.scrollTop - g.scrollTop0);
    g.applied = { dx, dy };

    if (g.kind === "move") {
      const x = Math.max(0, g.start.x + dx);
      const y = Math.max(0, g.start.y + dy);
      g.cur = { ...g.start, x, y };
      this.el.style.transform = `translate3d(${x - g.start.x}px,${y - g.start.y}px,0)`;
    } else {
      g.cur = resized(g.start, g.corner!, dx, dy);
      this.layout(g.cur);
    }
    const ms = performance.now() - t;
    g.frames++;
    g.frameMs += ms;
    g.frameMax = Math.max(g.frameMax, ms);
  }

  private abortFinger(reason: string): void {
    const g = this.gesture;
    if (!g || g.kind === "ink") return;
    this.gesture = null;
    this.finishTransform(g, reason);
  }

  /** `abortReason` null = commit; otherwise revert to where the block started. */
  private finishTransform(g: TransformGesture, abortReason: string | null): void {
    if (g.raf) cancelAnimationFrame(g.raf);
    const dur = performance.now() - g.t0;

    if (abortReason) {
      this.el.style.transform = "";
      this.layout(this.rect);
      this.log.write(`${g.kind.toUpperCase()} aborted (${abortReason}) after ${fmt(dur, 0)}ms, reverted`);
      return;
    }

    this.frame(g);
    const final: Rect = {
      x: this.snap(g.cur.x),
      y: this.snap(g.cur.y),
      w: this.snap(g.cur.w),
      h: this.snap(g.cur.h),
    };
    this.rect = final;
    this.el.style.transform = "";
    this.layout(final);

    const pointerDx = g.latest.x - g.x0;
    const pointerDy = g.latest.y - g.y0;
    this.log.write(
      `${g.kind.toUpperCase()}${g.corner ? `:${g.corner}` : ""} done ${fmt(dur, 0)}ms moves=${g.moves} ` +
        `coalesced=${g.coalesced} pointer=(${fmt(pointerDx)},${fmt(pointerDy)}) ` +
        `scrollComp=(${fmt(g.applied.dx - pointerDx)},${fmt(g.applied.dy - pointerDy)}) ` +
        `final=${fmt(final.x, 2)},${fmt(final.y, 2)} ${fmt(final.w, 2)}x${fmt(final.h, 2)} ` +
        `snapErr=${fmt(Math.hypot(final.x - g.cur.x, final.y - g.cur.y), 3)} ` +
        `frame=${fmt(g.frames ? g.frameMs / g.frames : 0, 2)}ms/max ${fmt(g.frameMax, 2)}ms maxGap=${fmt(g.maxGap, 0)}ms`,
    );
  }
}
