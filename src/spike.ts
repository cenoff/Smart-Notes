/**
 * Phase 0 device spike: answers the questions that decide the architecture.
 *  1. Does the iPad WebView report pointerType "pen" with pressure/tilt/coalesced events?
 *  2. Can preventDefault stop iPadOS Scribble from typing into the editor?
 *  3. Does the pen survive touch-action "pan-y" (finger scroll) or get cancelled?
 *  4. Is palm rejection by pointerType enough?
 * Everything is reported in an on-screen panel, so Web Inspector isn't required.
 */

import { Notice } from "obsidian";

type TouchAction = "none" | "pan-y";

interface StrokeStats {
  moves: number;
  coalesced: number;
  minP: number;
  maxP: number;
  t0: number;
}

const MAX_LOG_LINES = 16;

export class PenSpike {
  private readonly lines: string[] = [];
  private readonly panel: HTMLElement;
  private readonly logEl: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly abort = new AbortController();

  private blockScribble = false;
  private canvasOn = false;
  private touchAction: TouchAction = "none";

  private penId: number | null = null;
  private stats: StrokeStats | null = null;
  private last: { x: number; y: number } | null = null;
  private palmIgnored = 0;

  constructor() {
    this.canvas = createEl("canvas", { cls: "ink-spike-canvas" });
    this.ctx = this.canvas.getContext("2d")!;
    this.logEl = createEl("pre", { cls: "ink-spike-log" });
    this.panel = this.buildPanel();
    document.body.append(this.canvas, this.panel);
    this.canvas.hide();
    this.resizeCanvas();
    this.bind();
    this.write(
      `ready. PointerEvent=${"PointerEvent" in window} ` +
        `coalesced=${typeof PointerEvent.prototype.getCoalescedEvents === "function"} ` +
        `maxTouch=${navigator.maxTouchPoints} dpr=${window.devicePixelRatio}`,
    );
  }

  destroy(): void {
    this.abort.abort();
    this.canvas.remove();
    this.panel.remove();
  }

  // ---------- UI ----------

  private buildPanel(): HTMLElement {
    const panel = createDiv({ cls: "ink-spike-panel" });
    const bar = panel.createDiv({ cls: "ink-spike-bar" });

    const scribbleBtn = bar.createEl("button", { text: "Scribble guard: OFF" });
    scribbleBtn.onclick = () => {
      this.blockScribble = !this.blockScribble;
      scribbleBtn.setText(`Scribble guard: ${this.blockScribble ? "ON" : "OFF"}`);
      this.write(`scribble guard ${this.blockScribble ? "ON" : "OFF"}`);
    };

    const canvasBtn = bar.createEl("button", { text: "Canvas: OFF" });
    canvasBtn.onclick = () => {
      this.canvasOn = !this.canvasOn;
      this.canvas.toggle(this.canvasOn);
      canvasBtn.setText(`Canvas: ${this.canvasOn ? "ON" : "OFF"}`);
      this.write(`canvas ${this.canvasOn ? "ON" : "OFF"}`);
    };

    const actionBtn = bar.createEl("button", { text: "touch-action: none" });
    actionBtn.onclick = () => {
      this.touchAction = this.touchAction === "none" ? "pan-y" : "none";
      this.canvas.style.touchAction = this.touchAction;
      actionBtn.setText(`touch-action: ${this.touchAction}`);
      this.write(`canvas touch-action ${this.touchAction}`);
    };

    const clearBtn = bar.createEl("button", { text: "Clear" });
    clearBtn.onclick = () => this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

    const copyBtn = bar.createEl("button", { text: "Copy log" });
    copyBtn.onclick = () => {
      void navigator.clipboard.writeText(this.lines.join("\n"));
      new Notice("Log copied");
    };

    panel.append(this.logEl);
    this.canvas.style.touchAction = this.touchAction;
    return panel;
  }

  private write(msg: string): void {
    this.lines.push(`${(performance.now() / 1000).toFixed(2)} ${msg}`);
    this.logEl.setText(this.lines.slice(-MAX_LOG_LINES).join("\n"));
  }

  private resizeCanvas(): void {
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = window.innerWidth * dpr;
    this.canvas.height = window.innerHeight * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.ctx.lineCap = "round";
    this.ctx.strokeStyle = "#e0245e";
  }

  // ---------- Events ----------

  private bind(): void {
    const opts = { capture: true, signal: this.abort.signal };
    const on = <K extends keyof DocumentEventMap>(
      type: K,
      fn: (e: DocumentEventMap[K]) => void,
      passive = true,
    ) => document.addEventListener(type, fn as EventListener, { ...opts, passive });

    on("pointerdown", (e) => this.onDown(e));
    on("pointermove", (e) => this.onMove(e));
    on("pointerup", (e) => this.onEnd(e, "up"));
    on("pointercancel", (e) => this.onEnd(e, "CANCEL"));
    on("touchstart", (e) => this.onTouchStart(e), false);
    on("beforeinput", (e) => {
      this.write(`beforeinput ${e.inputType} data=${JSON.stringify(e.data)}`);
    });
    on("compositionstart", () => this.write("compositionstart"));
    window.addEventListener("resize", () => this.resizeCanvas(), { signal: this.abort.signal });
  }

  private inPanel(e: Event): boolean {
    return e.target instanceof Node && this.panel.contains(e.target);
  }

  private onDown(e: PointerEvent): void {
    if (this.inPanel(e)) return;
    if (e.pointerType !== "pen") {
      if (this.penId !== null) {
        this.palmIgnored++;
        this.write(`palm ignored (${e.pointerType}) #${this.palmIgnored}`);
      } else {
        this.write(`down ${e.pointerType} id=${e.pointerId}`);
      }
      return;
    }
    this.penId = e.pointerId;
    this.stats = { moves: 0, coalesced: 0, minP: e.pressure, maxP: e.pressure, t0: e.timeStamp };
    this.last = { x: e.clientX, y: e.clientY };
    const target = e.target as HTMLElement;
    this.write(
      `down PEN p=${e.pressure.toFixed(2)} tilt=${e.tiltX}/${e.tiltY} twist=${e.twist} ` +
        `size=${e.width}x${e.height} on ${target.tagName}.${String(target.className).slice(0, 40)}`,
    );
    if (this.blockScribble) e.preventDefault();
    if (this.canvasOn) this.canvas.setPointerCapture(e.pointerId);
  }

  private onMove(e: PointerEvent): void {
    if (e.pointerId !== this.penId || !this.stats) return;
    const events = e.getCoalescedEvents?.() ?? [];
    const batch = events.length ? events : [e];
    this.stats.moves++;
    this.stats.coalesced += batch.length;
    for (const p of batch) {
      this.stats.minP = Math.min(this.stats.minP, p.pressure);
      this.stats.maxP = Math.max(this.stats.maxP, p.pressure);
      if (this.canvasOn && this.last) this.segment(this.last, p);
      this.last = { x: p.clientX, y: p.clientY };
    }
  }

  private segment(from: { x: number; y: number }, to: PointerEvent): void {
    this.ctx.lineWidth = 0.6 + to.pressure * 5;
    this.ctx.beginPath();
    this.ctx.moveTo(from.x, from.y);
    this.ctx.lineTo(to.clientX, to.clientY);
    this.ctx.stroke();
  }

  private onEnd(e: PointerEvent, kind: string): void {
    if (e.pointerId !== this.penId || !this.stats) return;
    const s = this.stats;
    this.write(
      `${kind} PEN moves=${s.moves} coalesced=${s.coalesced} ` +
        `p=${s.minP.toFixed(2)}..${s.maxP.toFixed(2)} ${(e.timeStamp - s.t0).toFixed(0)}ms`,
    );
    this.penId = null;
    this.stats = null;
    this.last = null;
  }

  private onTouchStart(e: TouchEvent): void {
    if (this.inPanel(e)) return;
    // WebKit-only: Touch.touchType is "direct" (finger) or "stylus" (Pencil).
    const types = Array.from(e.changedTouches, (t) => (t as Touch & { touchType?: string }).touchType ?? "?");
    const stylus = types.includes("stylus");
    this.write(`touchstart [${types.join(",")}] cancelable=${e.cancelable}`);
    if (stylus && this.blockScribble && e.cancelable) {
      e.preventDefault();
      this.write("  -> preventDefault on stylus touchstart");
    }
  }
}
