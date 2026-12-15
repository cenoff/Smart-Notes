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
/** How long the editor stays locked after the pen lifts in "lock-edit" mode. */
const UNLOCK_DELAY_MS = 5000;

const TAP_MAX_TRAVEL_PX = 10;
const TAP_MAX_MS = 350;
const KEYBOARD_WINDOW_MS = 250;
/** Scribble converts ink to text 1-4.5 s after the pen lifts (measured). */
const SCRIBBLE_WINDOW_MS = 7000;

export type GuardMode = "off" | "touch" | "touch+input" | "lock-edit";
export const GUARD_MODES: readonly GuardMode[] = ["off", "touch", "touch+input", "lock-edit"];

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
export const inInk = (t: EventTarget | null): boolean => !!asElement(t)?.closest(".ink-block, .ink-overlay");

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
  private lockedEl: HTMLElement | null = null;
  private lockedValue: string | null = null;
  private unlockTimer = 0;
  private lastKeydown = -Infinity;
  private lastKeyHadCode = false;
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
    this.unlock();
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

  // ---------- editor lock (Scribble experiment) ----------

  private lock(el: HTMLElement): void {
    window.clearTimeout(this.unlockTimer);
    if (this.lockedEl === el) return;
    this.unlock();
    this.lockedEl = el;
    this.lockedValue = el.getAttribute("contenteditable");
    el.setAttribute("contenteditable", "false");
    this.log.write("editor LOCKED (contenteditable=false)");
  }

  private unlock(): void {
    window.clearTimeout(this.unlockTimer);
    const el = this.lockedEl;
    if (!el) return;
    el.setAttribute("contenteditable", this.lockedValue ?? "true");
    this.lockedEl = null;
    this.log.write("editor unlocked");
  }

  private onPointerDown(e: PointerEvent): void {
    const now = performance.now();
    if (e.pointerType === "pen") {
      this.penDown = true;
      this.penId = e.pointerId;
      this.lastPenEvent = now;
      this.latestForce = NaN;
      const content = asElement(e.target)?.closest<HTMLElement>(".cm-content");
      if (this.guard === "lock-edit" && content) this.lock(content);
      this.stroke = {
        t0: now,
        moves: 0,
        coalesced: 0,
        touchMoves: 0,
        touchstartCancelled: false,
        target: describe(e.target),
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
      if (this.lockedEl) this.unlockTimer = window.setTimeout(() => this.unlock(), UNLOCK_DELAY_MS);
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
    if (tap) for (const handler of this.tapHandlers) handler(e);
  }

  // ---------- touch events (stylus extras, palm blocking, Scribble guard) ----------

  private onTouchStart(e: TouchEvent): void {
    const now = performance.now();
    for (const t of Array.from(e.changedTouches) as WebKitTouch[]) {
      if (t.touchType === "stylus") {
        const cancel = this.guard !== "off" || inInk(t.target);
        if (cancel && e.cancelable) e.preventDefault();
        if (this.stroke) this.stroke.touchstartCancelled = cancel && e.cancelable;
        continue;
      }
      const radius = Math.max(t.radiusX, t.radiusY);
      const palm = this.palmReason(now, radius);
      const onPanel = !!asElement(t.target)?.closest(".ink-spike-panel");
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
    // Scribble fires its own synthetic keydown just before beforeinput, so recency alone
    // can't tell it from a keyboard. A real key has a non-empty `code`; Scribble's (to be confirmed) doesn't.
    const fromKeyboard = sinceKey < KEYBOARD_WINDOW_MS && this.lastKeyHadCode;
    const scribbleLike = sincePen < SCRIBBLE_WINDOW_MS && !fromKeyboard;
    const filtering = this.guard === "touch+input" || this.guard === "lock-edit";
    const cancel = filtering && scribbleLike && e.cancelable;
    if (cancel) e.preventDefault();
    this.log.write(
      `beforeinput ${e.inputType || '""'} data=${JSON.stringify(e.data)} cancelable=${e.cancelable} ` +
        `sincePenUp=${fmt(sincePen, 0)}ms sinceKey=${fmt(sinceKey, 0)}ms${cancel ? " -> CANCELLED" : ""}`,
    );
  }

  private onKeydown(e: KeyboardEvent): void {
    const now = performance.now();
    this.lastKeydown = now;
    this.lastKeyHadCode = e.code !== "";
    const sincePen = this.penDown ? 0 : now - this.lastPenUp;
    // Only noteworthy near the pen: shows what Scribble's synthetic keys look like.
    if (sincePen < SCRIBBLE_WINDOW_MS) {
      this.log.write(`keydown code=${e.code || '""'} keyLen=${e.key.length} trusted=${e.isTrusted} sincePenUp=${fmt(sincePen, 0)}ms`);
    }
  }

  private suppressInInk(e: Event, name: string): void {
    if (!inInk(e.target) || !e.cancelable) return;
    e.preventDefault();
    this.log.write(`${name} suppressed on ink`);
  }
}
