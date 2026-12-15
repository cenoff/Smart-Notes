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
import { groupLines } from "./recog/ctc";
import { MODELS, Recognizer } from "./recog/engine";
import { renderLine } from "./recog/render";

export class PenSpike {
  private readonly abort = new AbortController();
  private readonly panel: HTMLElement;
  private readonly logger: Logger;
  private readonly arbiter: InputArbiter;
  private readonly layer: InkLayer;
  private readonly recognizer: Recognizer;
  private recognizing = false;

  constructor(app: App) {
    const logEl = createEl("pre", { cls: "ink-spike-log" });
    this.logger = new Logger(logEl);
    this.arbiter = new InputArbiter(this.logger, this.abort.signal);
    this.layer = new InkLayer(app, this.arbiter, this.logger);
    this.recognizer = new Recognizer((line) => this.logger.write(line));
    this.panel = this.buildPanel(logEl);
    document.body.append(this.panel);

    this.logger.write(
      `ready. coalesced=${typeof PointerEvent.prototype.getCoalescedEvents === "function"} ` +
        `maxTouch=${navigator.maxTouchPoints} dpr=${window.devicePixelRatio} ` +
        `palmRadius=${PALM_RADIUS_PX}px palmGrace=${PALM_GRACE_MS}ms build=0.0.11`,
    );
  }

  destroy(): void {
    this.abort.abort();
    this.layer.destroy();
    this.arbiter.destroy();
    void this.recognizer.release();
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

    const results = panel.createDiv({ cls: "ink-recog-results" });
    const recogBar = panel.createDiv({ cls: "ink-spike-bar" });
    const select = recogBar.createEl("select");
    for (const m of MODELS) select.createEl("option", { text: `${m.label} (${m.mb} MB)`, value: m.id });
    select.createEl("option", { text: "Все модели подряд", value: "all" });
    const recogBtn = recogBar.createEl("button", { text: "Recognize" });
    recogBtn.onclick = () => {
      if (this.recognizing) return;
      this.recognizing = true;
      recogBtn.setText("…");
      void this.recognize(select.value, results).finally(() => {
        this.recognizing = false;
        recogBtn.setText("Recognize");
      });
    };

    panel.append(logEl);
    return panel;
  }

  /** Render each handwritten line, run the chosen recogniser(s) and show text plus what the model saw. */
  private async recognize(which: string, results: HTMLElement): Promise<void> {
    const target = this.layer.recognitionTarget();
    if (!target || !target.strokes.length) {
      new Notice("Выбери блок (тап по нему) или включи Ink mode и напиши строку.");
      return;
    }
    results.empty();
    const lines = groupLines(target.strokes).map((l) => renderLine(l.strokes.map((i) => target.strokes[i]!)));
    this.logger.write(`RECOG ${target.label}: ${target.strokes.length} strokes -> ${lines.length} line(s)`);
    const row = results.createDiv({ cls: "ink-recog-previews" });
    for (const l of lines) {
      const c = row.appendChild(l.canvas);
      c.addClass("ink-recog-preview");
    }

    const specs = which === "all" ? MODELS : MODELS.filter((m) => m.id === which);
    for (const spec of specs) {
      try {
        await this.recognizer.use(spec);
        const out = results.createDiv({ cls: "ink-recog-model" });
        out.createDiv({ text: spec.label, cls: "ink-recog-name" });
        for (const [i, line] of lines.entries()) {
          const r = await this.recognizer.recognize(line);
          out.createDiv({ text: r.text || "(пусто)", cls: "ink-recog-text" });
          this.logger.write(
            `RECOG ${spec.id} line ${i + 1}/${lines.length}: ${JSON.stringify(r.text)} conf=${r.confidence.toFixed(3)} ` +
              `${Math.round(r.ms)}ms width=${line.width}px`,
          );
        }
      } catch (err) {
        this.logger.write(`RECOG ${spec.id} FAILED: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
        new Notice(`Распознавание (${spec.label}) не удалось, подробности в логе`);
        await this.recognizer.release();
      }
    }
  }
}
