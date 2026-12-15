import { fmt, type Logger } from "../log";

const SVG_NS = "http://www.w3.org/2000/svg";

interface Stroke {
  id: number;
  path: SVGPathElement;
  d: string;
  points: number;
  t0: number;
}

/**
 * Experiment: a non-editable transparent surface laid over the whole note, so the pen
 * never lands on contenteditable text (the thing Scribble hooks into). A finger still
 * scrolls natively because the overlay lives inside the scroller.
 */
export class InkOverlay {
  private readonly el: HTMLElement;
  private readonly svg: SVGSVGElement;
  private stroke: Stroke | null = null;
  private strokes = 0;

  constructor(
    private readonly host: HTMLElement,
    private readonly log: Logger,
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

  destroy(): void {
    this.el.remove();
  }

  /** Cover the full scrollable content, not just the viewport. */
  private fit(): void {
    this.el.style.width = `${this.host.scrollWidth}px`;
    this.el.style.height = `${this.host.scrollHeight}px`;
  }

  private point(e: PointerEvent, rect: DOMRect): string {
    return `${(e.clientX - rect.left).toFixed(2)} ${(e.clientY - rect.top).toFixed(2)}`;
  }

  private onDown(e: PointerEvent): void {
    if (e.pointerType !== "pen") return;
    if (this.stroke) this.finish("superseded by next pen-down");
    this.fit();
    this.el.setPointerCapture(e.pointerId);
    const path = document.createElementNS(SVG_NS, "path");
    path.addClass("ink-overlay-path");
    this.svg.append(path);
    const d = `M ${this.point(e, this.el.getBoundingClientRect())}`;
    path.setAttribute("d", d);
    this.stroke = { id: e.pointerId, path, d, points: 1, t0: performance.now() };
  }

  private onMove(e: PointerEvent): void {
    const s = this.stroke;
    if (!s || e.pointerId !== s.id) return;
    const rect = this.el.getBoundingClientRect();
    const batch = e.getCoalescedEvents?.() ?? [];
    for (const p of batch.length ? batch : [e]) {
      s.d += ` L ${this.point(p, rect)}`;
      s.points++;
    }
    s.path.setAttribute("d", s.d);
  }

  private onEnd(e: PointerEvent): void {
    if (this.stroke && e.pointerId === this.stroke.id) this.finish("up");
  }

  private finish(why: string): void {
    const s = this.stroke;
    if (!s) return;
    this.stroke = null;
    this.strokes++;
    this.log.write(
      `OVERLAY stroke #${this.strokes} points=${s.points} ${fmt(performance.now() - s.t0, 0)}ms (${why}) ` +
        `size=${this.el.style.width}x${this.el.style.height}`,
    );
  }
}
