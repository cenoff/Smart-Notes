import { fmt, type Logger } from "../log";

/**
 * Contact radius (CSS px) above which a direct touch is a palm. Measured on the iPad Pro:
 * fingers read 21..31, palms 62..83 (and iPadOS cancels those touches itself).
 */
export const PALM_RADIUS_PX = 48;
/** Direct touches this soon after the pen lifts are the resting hand, not a finger. */
export const PALM_GRACE_MS = 400;
/** A pen that has been silent this long while "down" lost its pointerup; reset it. */
const PEN_STALE_MS = 1200;
/** How long editors stay frozen after the pen lifts in "freeze" mode (Scribble lands 0.5-4.5 s later). */
const FREEZE_HOLD_MS = 8000;

const TAP_MAX_TRAVEL_PX = 10;
const TAP_MAX_MS = 350;
/** Scribble converts ink to text 1-4.5 s after the pen lifts (measured). */
const SCRIBBLE_WINDOW_MS = 7000;

/**
 * off:          nothing.
 * touch:        cancel the stylus touchstart over the note.
 * cancel-input: touch + cancel every beforeinput shortly after the pen lifts.
 * freeze:       cancel-input + blur the editor and mark every contenteditable `inert`
 *               (no hit-testing, no focus, no Scribble target) until a finger taps or the
 *               pen has been idle for FREEZE_HOLD_MS. Ink mode holds it until switched off.
 */
export type GuardMode = "off" | "touch" | "cancel-input" | "freeze";
export const GUARD_MODES: readonly GuardMode[] = ["off", "touch", "cancel-input", "freeze"];

/** WebKit-only extras on Touch. */
type WebKitTouch = Touch & { touchType?: string; altitudeAngle?: number; azimuthAngle?: number };

interface Range {
  min: number;
  max: number;
  n: number;
}
const newRange = (): Range => ({ min: Infinity, max: -Infinity, n: 0 });
const addTo = (r: Range, v: number): void => {
  if (!Number.isFinite(v)) return;
  r.min = Math.min(r.min, v);
  r.max = Math.max(r.max, v);
  r.n++;
};
const show = (r: Range): string => (r.n ? `${fmt(r.min, 2)}..${fmt(r.max, 2)}` : "n/a");

interface PenStroke {
  t0: number;
  moves: number;
  coalesced: number;
  touchMoves: number;
  touchstartCancelled: boolean;
  target: string;
  pressure: Range;
  force: Range;
  altitude: Range;
  azimuth: Range;
}

interface Finger {
  t0: number;
  x0: number;
  y0: number;
  travel: number;
  radius: number;
  size: string;
  concurrent: number;
  palm: string | null;
}

const asElement = (t: EventTarget | null): Element | null => (t instanceof Element ? t : null);
const describe = (t: EventTarget | null): string => {
  const el = asElement(t);
  return el ? `${el.tagName}.${String(el.className).split(" ")[0] ?? ""}${inInk(el) ? "[ink]" : ""}` : "?";
};
export const inInk = (t: EventTarget | null): boolean => !!asElement(t)?.closest(".ink-block, .ink-overlay, .ink-collect-pad");

/**
 * The single owner of "who is touching the screen and should it count":
 * routes stylus vs finger vs palm, keeps Scribble and the callout menu away
 * from drawings, and reports every decision to the log.
 */
export class InputArbiter {
  guard: GuardMode = "off";
  penDown = false;

  private penId: number | null = null;
  private stroke: PenStroke | null = null;
  private lastPenUp = -Infinity;
  private lastPenEvent = -Infinity;
  private readonly frozen = new Set<HTMLElement>();
  private held = false;
  private thawTimer = 0;
  private lastKeydown = -Infinity;
  private latestForce = NaN;
  private forceScale = 1;

  private readonly fingers = new Map<number, Finger>();
  private readonly palmPointers = new Set<number>();
  private readonly penDownHandlers = new Set<() => void>();
  private readonly tapHandlers = new Set<(e: PointerEvent) => void>();

  constructor(
    private readonly log: Logger,
    signal: AbortSignal,
  ) {
    const listen = <K extends keyof DocumentEventMap>(
      type: K,
      fn: (e: DocumentEventMap[K]) => void,
      passive = true,
    ): void => document.addEventListener(type, fn as EventListener, { capture: true, passive, signal });

    listen("pointerdown", (e) => this.onPointerDown(e));
    listen("pointermove", (e) => this.onPointerMove(e));
    listen("pointerup", (e) => this.onPointerEnd(e, "up"));
    listen("pointercancel", (e) => this.onPointerEnd(e, "CANCEL"));
    listen("touchstart", (e) => this.onTouchStart(e), false);
    listen("touchmove", (e) => this.onTouchMove(e));
    listen("touchcancel", (e) => this.onTouchCancel(e));
    listen("beforeinput", (e) => this.onBeforeInput(e), false);
    listen("keydown", (e) => this.onKeydown(e));
    listen("selectstart", (e) => this.suppressInInk(e, "selectstart"), false);
    listen("contextmenu", (e) => this.suppressInInk(e, "contextmenu"), false);
  }

  destroy(): void {
    this.held = false;
    this.thaw("destroy");
  }

  onPenDown(fn: () => void): () => void {
    this.penDownHandlers.add(fn);
    return () => this.penDownHandlers.delete(fn);
  }

  onTap(fn: (e: PointerEvent) => void): () => void {
    this.tapHandlers.add(fn);
    return () => this.tapHandlers.delete(fn);
  }

  isPalmPointer(pointerId: number): boolean {
    return this.palmPointers.has(pointerId);
  }

  /** Normalised 0..1 pressure for the stroke in progress. */
  pressure(): number {
    const s = this.stroke;
    const forceWorks = !!s && s.force.n > 2 && s.force.max - s.force.min > 0.02;
    return forceWorks ? Math.min(1, Math.max(0, this.latestForce / this.forceScale)) : 0.5;
  }

  // ---------- pointer events ----------

  /** Why a finger-type touch counts as the resting hand right now, or null if it is a real finger. */
  private palmReason(now: number, radius: number): string | null {
    if (this.penDown && now - this.lastPenEvent > PEN_STALE_MS) {
      this.log.write(`pen state stale (${fmt(now - this.lastPenEvent, 0)}ms silent), reset`);
      this.penDown = false;
      this.penId = null;
      this.stroke = null;
    }
    if (this.penDown) return "pen-down";
    if (now - this.lastPenUp < PALM_GRACE_MS) return "after-pen";
    if (radius > PALM_RADIUS_PX) return `radius>${PALM_RADIUS_PX}`;
    return null;
  }

  // ---------- freeze (Scribble experiment) ----------

  /** While held, editors stay frozen until released (ink mode). */
  hold(on: boolean): void {
    this.held = on;
    if (on) this.freeze();
    else this.thaw("ink mode off");
  }

  /** Blur whatever is focused and make every contenteditable inert, so Scribble has no target. */
  private freeze(): void {
    window.clearTimeout(this.thawTimer);
    const active = document.activeElement;
    let locked = 0;
    for (const el of document.querySelectorAll<HTMLElement>('[contenteditable]:not([contenteditable="false"])')) {
      if (this.frozen.has(el) || inInk(el)) continue;
      this.frozen.add(el);
      el.setAttribute("inert", "");
      locked++;
    }
    if (active instanceof HTMLElement && active !== document.body) active.blur();
    if (locked) this.log.write(`FREEZE inert=${locked} blurred=${describe(active)}`);
  }

  private thaw(why: string): void {
    window.clearTimeout(this.thawTimer);
    if (!this.frozen.size) return;
    for (const el of this.frozen) el.removeAttribute("inert");
    this.log.write(`thaw ${this.frozen.size} editable(s) (${why})`);
    this.frozen.clear();
  }

  private onPointerDown(e: PointerEvent): void {
    const now = performance.now();
    if (e.pointerType === "pen") {
      this.penDown = true;
      this.penId = e.pointerId;
      this.lastPenEvent = now;
      this.latestForce = NaN;
      window.clearTimeout(this.thawTimer);
      // Pen on an ink surface always freezes the editors: Scribble must never get a target there.
      if (this.guard === "freeze" || this.held || inInk(e.target)) this.freeze();
      this.stroke = {
        t0: now,
        moves: 0,
        coalesced: 0,
        touchMoves: 0,
        touchstartCancelled: false,
        target: `${describe(e.target)} active=${describe(document.activeElement)}`,
        pressure: newRange(),
        force: newRange(),
        altitude: newRange(),
        azimuth: newRange(),
      };
      addTo(this.stroke.pressure, e.pressure);
      for (const handler of this.penDownHandlers) handler();
      return;
    }

    const radius = Math.max(e.width, e.height) / 2;
    const palm = this.palmReason(now, radius);
    if (palm) this.palmPointers.add(e.pointerId);
    this.fingers.set(e.pointerId, {
      t0: now,
      x0: e.clientX,
      y0: e.clientY,
      travel: 0,
      radius,
      size: `${fmt(e.width)}x${fmt(e.height)}`,
      concurrent: 0,
      palm,
    });
    for (const f of this.fingers.values()) f.concurrent = Math.max(f.concurrent, this.fingers.size);
    if (palm) {
      this.log.write(
        `PALM ${e.pointerType} rejected r=${fmt(radius)} size=${fmt(e.width)}x${fmt(e.height)} reason=${palm}`,
      );
    }
  }

  private onPointerMove(e: PointerEvent): void {
    if (e.pointerId === this.penId && this.stroke) {
      this.lastPenEvent = performance.now();
      const batch = e.getCoalescedEvents?.() ?? [];
      const events = batch.length ? batch : [e];
      this.stroke.moves++;
      this.stroke.coalesced += events.length;
      for (const p of events) addTo(this.stroke.pressure, p.pressure);
      return;
    }
    const f = this.fingers.get(e.pointerId);
    if (f) f.travel = Math.max(f.travel, Math.hypot(e.clientX - f.x0, e.clientY - f.y0));
  }

  private onPointerEnd(e: PointerEvent, kind: "up" | "CANCEL"): void {
    const now = performance.now();
    if (e.pointerId === this.penId && this.stroke) {
      const s = this.stroke;
      this.log.write(
        `PEN ${kind} ${fmt(now - s.t0, 0)}ms moves=${s.moves} coalesced=${s.coalesced} ` +
          `ptrPressure=${show(s.pressure)} force=${show(s.force)} alt=${show(s.altitude)} ` +
          `az=${show(s.azimuth)} touchMoves=${s.touchMoves} cancelledTouchstart=${s.touchstartCancelled} on=${s.target}`,
      );
      this.penDown = false;
      this.penId = null;
      this.stroke = null;
      this.lastPenUp = now;
      if (this.frozen.size && !this.held) this.thawTimer = window.setTimeout(() => this.thaw("pen idle"), FREEZE_HOLD_MS);
      return;
    }

    const f = this.fingers.get(e.pointerId);
    if (!f) return;
    this.fingers.delete(e.pointerId);
    const palm = this.palmPointers.delete(e.pointerId);
    const tap = kind === "up" && !palm && f.travel < TAP_MAX_TRAVEL_PX && now - f.t0 < TAP_MAX_MS;
    // CANCEL on a finger normally means native scroll took the gesture.
    this.log.write(
      `${e.pointerType} ${kind} ${fmt(now - f.t0, 0)}ms travel=${fmt(f.travel)} r=${fmt(f.radius)} ` +
        `size=${f.size} concurrent=${f.concurrent} ${palm ? `PALM(${f.palm})` : tap ? "TAP" : "finger"}`,
    );
    if (tap) {
      if (!this.held) this.thaw("finger tap");
      for (const handler of this.tapHandlers) handler(e);
    }
  }

  // ---------- touch events (stylus extras, palm blocking, Scribble guard) ----------

  private onTouchStart(e: TouchEvent): void {
    const now = performance.now();
    for (const t of Array.from(e.changedTouches) as WebKitTouch[]) {
      if (t.touchType === "stylus") {
        const overNote = !!asElement(t.target)?.closest(".cm-editor, .markdown-preview-view");
        const cancel = inInk(t.target) || (this.guard !== "off" && overNote);
        if (cancel && e.cancelable) e.preventDefault();
        if (this.stroke) this.stroke.touchstartCancelled = cancel && e.cancelable;
        continue;
      }
      const radius = Math.max(t.radiusX, t.radiusY);
      const palm = this.palmReason(now, radius);
      const onPanel = !!asElement(t.target)?.closest(".ink-spike-panel, .ink-collect-bar");
      // Calibration data: every finger touch, with what it would have been judged.
      this.log.write(
        `finger touchstart r=${fmt(radius)}(${t.radiusX.toFixed(0)}x${t.radiusY.toFixed(0)}) ` +
          `force=${fmt(t.force, 2)} ` +
          `${palm ? (onPanel ? `palm(${palm}) but on panel, allowed` : `BLOCKED(${palm})`) : "ok"}`,
      );
      if (!palm || onPanel) continue;
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
    }
  }

  private onTouchMove(e: TouchEvent): void {
    if (!this.stroke) return;
    for (const t of Array.from(e.changedTouches) as WebKitTouch[]) {
      if (t.touchType !== "stylus") continue;
      this.stroke.touchMoves++;
      this.latestForce = t.force;
      this.forceScale = Math.max(this.forceScale, t.force);
      addTo(this.stroke.force, t.force);
      addTo(this.stroke.altitude, t.altitudeAngle ?? NaN);
      addTo(this.stroke.azimuth, t.azimuthAngle ?? NaN);
    }
  }

  private onTouchCancel(e: TouchEvent): void {
    const types = Array.from(e.changedTouches, (t) => (t as WebKitTouch).touchType ?? "?");
    this.log.write(`touchcancel [${types.join(",")}] (iPadOS withdrew the touch)`);
  }

  // ---------- Scribble / callout diagnostics ----------

  private onBeforeInput(e: InputEvent): void {
    const now = performance.now();
    const sincePen = this.penDown ? 0 : now - this.lastPenUp;
    const sinceKey = now - this.lastKeydown;
    // Aggressive on purpose: keyboard heuristics proved unreliable (Scribble emits odd keydowns),
    // and nobody types on the iPad's own keyboard seconds after a Pencil stroke in this spike.
    const filtering = this.guard === "cancel-input" || this.guard === "freeze" || this.held || this.frozen.size > 0;
    const cancel = filtering && sincePen < SCRIBBLE_WINDOW_MS && e.cancelable;
    if (cancel) e.preventDefault();
    this.log.write(
      `beforeinput ${e.inputType || '""'} data=${JSON.stringify(e.data)} cancelable=${e.cancelable} ` +
        `sincePenUp=${fmt(sincePen, 0)}ms sinceKey=${fmt(sinceKey, 0)}ms on=${describe(e.target)} ` +
        `active=${describe(document.activeElement)}${cancel ? " -> CANCELLED" : ""}`,
    );
  }

  private onKeydown(e: KeyboardEvent): void {
    const now = performance.now();
    this.lastKeydown = now;
    const sincePen = this.penDown ? 0 : now - this.lastPenUp;
    if (sincePen < SCRIBBLE_WINDOW_MS) {
      // Fields may be missing: some keydowns near Scribble input are not real KeyboardEvents.
      this.log.write(
        `keydown ${e.constructor?.name} code=${JSON.stringify(e.code)} key=${e.key === undefined ? "undef" : `len${e.key.length}`} ` +
          `trusted=${e.isTrusted} sincePenUp=${fmt(sincePen, 0)}ms`,
      );
    }
  }

  private suppressInInk(e: Event, name: string): void {
    if (!inInk(e.target) || !e.cancelable) return;
    e.preventDefault();
    this.log.write(`${name} suppressed on ink`);
  }
}
