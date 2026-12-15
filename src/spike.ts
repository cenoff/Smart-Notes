/**
 * Device spike, round 2. Answers, on the real iPad:
 *  - Is the Scribble guard (cancel stylus touchstart, optionally beforeinput) enough?
 *  - Where does pen pressure live (PointerEvent is flat; Touch.force?).
 *  - Do finger scroll, finger move/resize and palm rejection coexist with the pen?
 * Everything lands in the on-screen log; "Copy log" exports the whole thing.
 */
import { Notice, type App } from "obsidian";
import { GUARD_MODES, InputArbiter, PALM_GRACE_MS, PALM_RADIUS_PX } from "./input/arbiter";
import { InkLayer } from "./ink/layer";
import { Logger } from "./log";

export class PenSpike {
  private readonly abort = new AbortController();
  private readonly panel: HTMLElement;
  private readonly logger: Logger;
  private readonly arbiter: InputArbiter;
  private readonly layer: InkLayer;

  constructor(app: App) {
    const logEl = createEl("pre", { cls: "ink-spike-log" });
    this.logger = new Logger(logEl);
    this.arbiter = new InputArbiter(this.logger, this.abort.signal);
    this.layer = new InkLayer(app, this.arbiter, this.logger);
    this.panel = this.buildPanel(logEl);
    document.body.append(this.panel);

    this.logger.write(
      `ready. coalesced=${typeof PointerEvent.prototype.getCoalescedEvents === "function"} ` +
        `maxTouch=${navigator.maxTouchPoints} dpr=${window.devicePixelRatio} ` +
        `palmRadius=${PALM_RADIUS_PX}px palmGrace=${PALM_GRACE_MS}ms build=0.0.10`,
    );
  }

  destroy(): void {
    this.abort.abort();
    this.layer.destroy();
    this.arbiter.destroy();
    this.logger.destroy();
    this.panel.remove();
  }

  private buildPanel(logEl: HTMLElement): HTMLElement {
    const panel = createDiv({ cls: "ink-spike-panel" });
    const bar = panel.createDiv({ cls: "ink-spike-bar" });

    bar.createEl("button", { text: "+ Ink block" }).onclick = () => this.layer.add();
    bar.createEl("button", { text: "Delete block" }).onclick = () => this.layer.deleteSelected();

    const inkBtn = bar.createEl("button", { text: "Ink mode: off" });
    inkBtn.onclick = () => inkBtn.setText(`Ink mode: ${this.layer.toggleOverlay() ? "ON" : "off"}`);

    const guardBtn = bar.createEl("button", { text: "Scribble guard: off" });
    guardBtn.onclick = () => {
      const next = GUARD_MODES[(GUARD_MODES.indexOf(this.arbiter.guard) + 1) % GUARD_MODES.length]!;
      this.arbiter.guard = next;
      guardBtn.setText(`Scribble guard: ${next}`);
      this.logger.write(`scribble guard = ${next}`);
    };

    bar.createEl("button", { text: "Clear log" }).onclick = () => this.logger.clear();
    bar.createEl("button", { text: "Copy log" }).onclick = () => {
      void navigator.clipboard.writeText(this.logger.dump());
      new Notice("Log copied");
    };

    panel.append(logEl);
    return panel;
  }
}
