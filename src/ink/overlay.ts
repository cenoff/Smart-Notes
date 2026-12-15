import { fmt, type Logger } from "../log";
import { HoldDetector, LiveScratch, STRIDE, analyzeShape, dumpStroke, findScratchTargets, shapeToStroke } from "./gestures";

const SVG_NS = "http://www.w3.org/2000/svg";

interface Stroke {
  pts: number[];
  path: SVGPathElement;
}

interface LiveStroke extends Stroke {
  id: number;
  t0: number;
  hold: HoldDetector;
  snapped: boolean;
  scratch: LiveScratch;
  /** Time origin of the pen (PointerEvent.timeStamp). */
  origin: number;
}

const pathData = (pts: number[]): string => {
  let d = "";
  for (let i = 0; i < pts.length; i += STRIDE) d += `${i ? "L" : "M"}${pts[i]!.toFixed(1)} ${pts[i + 1]!.toFixed(1)}`;
  return d;
};

/**
 * A non-editable transparent surface laid over the whole note, so the pen never lands on
 * contenteditable text (the thing Scribble hooks into). A finger still scrolls natively because
 * the overlay lives inside the scroller. Supports the same scratch-out and hold-to-snap gestures
 * as ink blocks.
 */
export class InkOverlay {
  private readonly el: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly strokes: Stroke[] = [];
  private live: LiveStroke | null = null;

  constructor(
    private readonly host: HTMLElement,
    private readonly log: Logger,
    /** Called after the set of strokes changed (drawn, erased, restored, cleared). */
    private readonly onChange: () => void = () => {},
  ) {
    this.el = host.createDiv({ cls: "ink-overlay" });
    this.svg = document.createElementNS(SVG_NS, "svg");
    this.svg.addClass("ink-overlay-svg");
    this.el.append(this.svg);
    this.fit();

    this.el.addEventListener("pointerdown", (e) => this.onDown(e));
    this.el.addEventListener("pointermove", (e) => this.onMove(e));
    this.el.addEventListener("pointerup", (e) => this.onEnd(e));
    this.el.addEventListener("pointercancel", (e) => this.onEnd(e));
  }

  private readonly undoStack: { removed: { index: number; item: Stroke }[]; group: boolean }[] = [];

  /** Remove strokes from the picture, remembering them so the scratch can be undone. */
  private eraseStrokes(hit: number[], group: boolean): void {
    const removed = [...hit].sort((a, b) => a - b).map((index) => ({ index, item: this.strokes[index]! }));
    for (const index of [...hit].sort((a, b) => b - a)) this.strokes.splice(index, 1)[0]!.path.remove();
    this.undoStack.push({ removed, group });
    this.onChange();
  }

  /** Draw strokes that were saved earlier. */
  load(saved: readonly (readonly number[])[]): void {
    for (const pts of saved) {
      const path = document.createElementNS(SVG_NS, "path");
      path.addClass("ink-overlay-path");
      path.setAttribute("d", pathData([...pts]));
      this.svg.append(path);
      this.strokes.push({ pts: [...pts], path });
    }
  }

  /** Remove everything; one undo brings it all back. */
  clearAll(): number {
    const n = this.strokes.length;
    if (n) this.eraseStrokes(this.strokes.map((_, i) => i), true);
    return n;
  }

  /** Bring back the last scratch's strokes. Returns false when there is nothing to undo. */
  undoErase(): boolean {
    let restored = 0;
    for (let batch = this.undoStack.pop(); batch; batch = this.undoStack.pop()) {
      for (const { index, item } of batch.removed) {
        this.strokes.splice(index, 0, item);
        this.svg.append(item.path);
      }
      restored += batch.removed.length;
      if (batch.group) break;
    }
    if (restored) this.onChange();
    return restored > 0;
  }

  /** Committed strokes, for recognition. */
  getStrokes(): readonly (readonly number[])[] {
    return this.strokes.map((s) => s.pts);
  }

  destroy(): void {
    this.live?.hold.stop();
    this.el.remove();
  }

  /** Cover the full scrollable content, not just the viewport. */
  private fit(): void {
    this.el.style.width = `${this.host.scrollWidth}px`;
    this.el.style.height = `${this.host.scrollHeight}px`;
  }

  private onDown(e: PointerEvent): void {
    if (e.pointerType !== "pen") return;
    if (this.live) this.finish("superseded by next pen-down");
    this.fit();
    this.el.setPointerCapture(e.pointerId);

    const path = document.createElementNS(SVG_NS, "path");
    path.addClass("ink-overlay-path");
    this.svg.append(path);
    const live: LiveStroke = {
      id: e.pointerId,
      pts: [],
      path,
      t0: performance.now(),
      origin: e.timeStamp,
      snapped: false,
      scratch: new LiveScratch(),
      hold: new HoldDetector(() => this.snapToShape(live)),
    };
    this.live = live;
    this.addPoint(live, e, this.el.getBoundingClientRect());
  }

  private onMove(e: PointerEvent): void {
    const s = this.live;
    if (!s || e.pointerId !== s.id) return;
    const rect = this.el.getBoundingClientRect();
    const batch = e.getCoalescedEvents?.() ?? [];
    for (const p of batch.length ? batch : [e]) this.addPoint(s, p, rect);
  }

  private addPoint(s: LiveStroke, p: PointerEvent, rect: DOMRect): void {
    if (s.snapped) return;
    s.pts.push(p.clientX - rect.left, p.clientY - rect.top, 0.5, p.timeStamp - s.origin);
    if (!s.scratch.erasing) {
      s.path.setAttribute("d", pathData(s.pts));
      s.hold.move(p.clientX, p.clientY);
    }
    const wasErasing = s.scratch.erasing;
    const hit = s.scratch.update(
      s.pts,
      this.strokes.map((x) => x.pts),
      p.timeStamp,
    );
    if (hit) {
      this.eraseStrokes(hit, !wasErasing);
      s.path.remove();
      this.log.write(`SCRATCH erased ${hit.length} overlay stroke(s) (live, ${fmt(p.timeStamp - s.origin, 0)}ms) ${s.scratch.report}`);
    }
  }

  private onEnd(e: PointerEvent): void {
    if (this.live && e.pointerId === this.live.id) this.finish("up");
  }

  /** Pen rested after drawing: replace the stroke with the shape it was aiming for. */
  private snapToShape(s: LiveStroke): void {
    if (this.live !== s || s.snapped || s.scratch.erasing) return;
    const { shape, report } = analyzeShape(s.pts);
    this.log.write(`STROKE ${dumpStroke(s.pts)}`);
    if (!shape) {
      this.log.write(`HOLD: no shape (${s.pts.length / STRIDE} pts) ${report}`);
      return;
    }
    s.pts = shapeToStroke(shape, s.pts);
    s.snapped = true;
    s.path.setAttribute("d", pathData(s.pts));
    this.log.write(`QUICKSHAPE ${shape.kind} (${shape.detail}) ${report}`);
  }

  private finish(why: string): void {
    const s = this.live;
    if (!s) return;
    this.live = null;
    s.hold.stop();
    if (!s.pts.length || s.scratch.erasing) {
      s.path.remove();
      return;
    }

    if (!s.snapped) {
      const { metrics, hit, report } = findScratchTargets(
        s.pts,
        this.strokes.map((x) => x.pts),
      );
      if (hit) {
        this.eraseStrokes(hit, true);
        s.path.remove();
        this.log.write(
          `SCRATCH erased ${hit.length} overlay stroke(s) (turns=${metrics.turns} len/diag=${fmt(metrics.ratio)}) ${report}`,
        );
        return;
      }
    }
    this.strokes.push({ pts: s.pts, path: s.path });
    this.onChange();
    this.log.write(
      `OVERLAY stroke #${this.strokes.length} points=${s.pts.length / STRIDE} ${fmt(performance.now() - s.t0, 0)}ms ` +
        `(${why})${s.snapped ? " [shape]" : ""}`,
    );
  }
}
