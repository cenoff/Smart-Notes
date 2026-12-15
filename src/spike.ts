/**
 * Device spike, round 2. Answers, on the real iPad:
 *  - Is the Scribble guard (cancel stylus touchstart, optionally beforeinput) enough?
 *  - Where does pen pressure live (PointerEvent is flat; Touch.force?).
 *  - Do finger scroll, finger move/resize and palm rejection coexist with the pen?
 * Everything lands in the on-screen log; "Copy log" exports the whole thing.
 */
import { Notice, type App } from "obsidian";
import { GUARD_MODES, InputArbiter, PALM_GRACE_MS, PALM_RADIUS_PX } from "./input/arbiter";
import { dumpStroke } from "./ink/gestures";
import { CollectPanel } from "./collect/panel";
import { DatasetStore } from "./collect/dataset";
import { InkLayer } from "./ink/layer";
import type { InkStore } from "./ink/persist";
import { fmt, Logger } from "./log";
import { BENCHMARK_LINES } from "./recog/benchmark";
import { bestPrefix, cer, groupLines } from "./recog/ctc";
import { MODELS, Recognizer, USER_MODEL_PATH, describeError } from "./recog/engine";
import { PEN_VARIANTS, renderLine } from "./recog/render";

export class PenSpike {
  private readonly abort = new AbortController();
  private readonly panel: HTMLElement;
  private readonly logger: Logger;
  private readonly arbiter: InputArbiter;
  private readonly layer: InkLayer;
  private readonly recognizer: Recognizer;
  private readonly collect: CollectPanel;
  private readonly app: App;
  private recognizing = false;

  constructor(app: App, store: InkStore, dataDir: string) {
    const logEl = createEl("pre", { cls: "ink-spike-log is-collapsed" });
    this.logger = new Logger(logEl);
    this.logger.setVisible(false);
    this.arbiter = new InputArbiter(this.logger, this.abort.signal);
    this.layer = new InkLayer(app, this.arbiter, this.logger, store);
    this.app = app;
    this.recognizer = new Recognizer(
      (line) => this.logger.write(line),
      async (path) => ((await app.vault.adapter.exists(path)) ? app.vault.adapter.readBinary(path) : null),
    );
    this.collect = new CollectPanel(
      new DatasetStore(app.vault.adapter, `${dataDir}/words-dataset.jsonl`),
      this.logger,
      // Ink mode keeps the editors frozen on its own: closing the pad must not thaw them under it.
      (on) => {
        if (on) this.arbiter.hold(true);
        else if (!this.layer.overlayOn) this.arbiter.hold(false);
      },
    );
    this.panel = this.buildPanel(logEl);
    document.body.append(this.panel);

    this.logger.write(
      `ready. coalesced=${typeof PointerEvent.prototype.getCoalescedEvents === "function"} ` +
        `maxTouch=${navigator.maxTouchPoints} dpr=${window.devicePixelRatio} ` +
        `palmRadius=${PALM_RADIUS_PX}px palmGrace=${PALM_GRACE_MS}ms build=0.0.20`,
    );
  }

  destroy(): void {
    this.abort.abort();
    this.collect.destroy();
    this.layer.destroy();
    this.arbiter.destroy();
    void this.recognizer.release();
    this.logger.destroy();
    this.panel.remove();
  }

  private buildPanel(logEl: HTMLElement): HTMLElement {
    const panel = createDiv({ cls: "ink-spike-panel" });
    const bar = panel.createDiv({ cls: "ink-spike-bar" });

    bar.createEl("button", { text: "Сбор слов", cls: "mod-cta" }).onclick = () => void this.collect.open();
    bar.createEl("button", { text: "+ Ink block" }).onclick = () => this.layer.add();
    bar.createEl("button", { text: "Delete block" }).onclick = () => this.layer.deleteSelected();

    bar.createEl("button", { text: "Undo erase" }).onclick = () => {
      const ok = this.layer.undoErase();
      this.logger.write(ok ? "UNDO erase: strokes restored" : "UNDO erase: nothing to restore");
    };

    bar.createEl("button", { text: "Clear ink" }).onclick = () => {
      const n = this.layer.clearInk();
      this.logger.write(n ? `CLEAR ink: ${n} stroke(s) removed (Undo erase brings them back)` : "CLEAR ink: nothing on the ink-mode page");
      if (!n) new Notice("Включи Ink mode: чистится его страница.");
    };

    const inkBtn = bar.createEl("button", { text: "Ink mode: off" });
    inkBtn.onclick = () => inkBtn.setText(`Ink mode: ${this.layer.toggleOverlay() ? "ON" : "off"}`);

    const guardBtn = bar.createEl("button", { text: "Scribble guard: off" });
    guardBtn.onclick = () => {
      const next = GUARD_MODES[(GUARD_MODES.indexOf(this.arbiter.guard) + 1) % GUARD_MODES.length]!;
      this.arbiter.guard = next;
      guardBtn.setText(`Scribble guard: ${next}`);
      this.logger.write(`scribble guard = ${next}`);
    };

    const logBtn = bar.createEl("button", { text: "Log: off" });
    logBtn.onclick = () => {
      const show = logEl.hasClass("is-collapsed");
      logEl.toggleClass("is-collapsed", !show);
      this.logger.setVisible(show);
      logBtn.setText(show ? "Log: on" : "Log: off");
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
    // When the tuned model is in the vault it is the one to use by default.
    void this.app.vault.adapter.exists(USER_MODEL_PATH).then((ok) => {
      if (ok) select.value = "cyr-medium-user";
    });
    const expected = recogBar.createEl("input", { type: "text", placeholder: "эталон: что написано (строки через /)" });
    expected.addClass("ink-recog-expected");
    const copyBtn = recogBar.createEl("button", { text: "Списывание" });
    const recogBtn = recogBar.createEl("button", { text: "Recognize" });

    // Copy-by-hand prompt: the whole text as a scrolling list, the current line highlighted.
    const prompt = panel.createDiv({ cls: "ink-recog-prompt" });
    prompt.hide();
    const promptButtons = prompt.createDiv({ cls: "ink-recog-prompt-buttons" });
    const prevBtn = promptButtons.createEl("button", { text: "▲" });
    const nextBtn = promptButtons.createEl("button", { text: "▼" });
    const closeBtn = promptButtons.createEl("button", { text: "✕" });
    const promptList = prompt.createDiv({ cls: "ink-recog-prompt-list" });
    const promptLines = BENCHMARK_LINES.map((l, i) => {
      const row = promptList.createDiv({ cls: "ink-recog-prompt-line", text: `${i + 1}. ${l.text}` });
      row.onclick = () => select_(i);
      return row;
    });
    let promptIndex = 0;
    const select_ = (i: number): void => {
      promptIndex = (i + BENCHMARK_LINES.length) % BENCHMARK_LINES.length;
      promptLines.forEach((row, k) => row.toggleClass("is-current", k === promptIndex));
      promptLines[promptIndex]!.scrollIntoView({ block: "nearest" });
    };
    prevBtn.onclick = () => select_(promptIndex - 1);
    nextBtn.onclick = () => select_(promptIndex + 1);
    closeBtn.onclick = () => prompt.hide();
    copyBtn.onclick = () => {
      expected.value = BENCHMARK_LINES.map((l) => l.text).join(" / ");
      prompt.show();
      select_(0);
      this.logger.write(`BENCHMARK: ${BENCHMARK_LINES.length} lines to copy; expected text filled in`);
    };

    recogBtn.onclick = () => {
      if (this.recognizing) return;
      this.recognizing = true;
      recogBtn.setText("…");
      void this.recognize(select.value, results, expected.value).finally(() => {
        this.recognizing = false;
        recogBtn.setText("Recognize");
      });
    };

    panel.append(logEl);
    return panel;
  }

  /**
   * Render each handwritten line at three ink weights, run the chosen recogniser(s) and show text plus
   * what the model saw. With an expected text the character error rate goes into the log, so models
   * and settings can be compared on the user's own handwriting.
   */
  private async recognize(which: string, results: HTMLElement, expectedRaw: string): Promise<void> {
    const target = this.layer.recognitionTarget();
    if (!target || !target.strokes.length) {
      new Notice("Выбери блок (тап по нему) или включи Ink mode и напиши строку.");
      return;
    }
    results.empty();
    const groups = groupLines(target.strokes);
    const lineStrokes = groups.map((l) => l.strokes.map((i) => target.strokes[i]!));
    const variants = lineStrokes.map((strokes, i) =>
      PEN_VARIANTS.map((px) => renderLine(strokes, px, groups[i]!.slope)),
    );
    const expected = expectedRaw
      .split("/")
      .map((t) => t.trim())
      .filter((t) => t.length);
    this.logger.write(
      `RECOG ${target.label}: ${target.strokes.length} strokes -> ${lineStrokes.length} line(s), page tilt ${fmt(
        (groups[0]?.slope ?? 0) * 100,
      )}%` + (expected.length ? `, expected text has ${expected.length} lines` : ""),
    );
    // The raw ink, so a line can be replayed offline against any model or rendering setting.
    lineStrokes.forEach((strokes, i) =>
      this.logger.write(`INKLINE ${i + 1}: ${strokes.map((s) => dumpStroke([...s], 40)).join(" | ")}`),
    );

    const row = results.createDiv({ cls: "ink-recog-previews" });
    for (const v of variants) {
      const c = row.appendChild(v[1]!.canvas);
      c.addClass("ink-recog-preview");
    }

    const specs = which === "all" ? MODELS.filter((m) => !m.vaultPath) : MODELS.filter((m) => m.id === which);
    for (const spec of specs) {
      try {
        await this.recognizer.use(spec);
        const out = results.createDiv({ cls: "ink-recog-model" });
        out.createDiv({ text: spec.label, cls: "ink-recog-name" });
        const joined: string[][] = PEN_VARIANTS.map(() => []);
        const bestTexts: string[] = [];
        for (const [i, v] of variants.entries()) {
          let best: { text: string; confidence: number; px: number; ms: number } | null = null;
          const all: string[] = [];
          for (const [k, image] of v.entries()) {
            const r = await this.recognizer.recognize(image);
            const px = PEN_VARIANTS[k]!;
            all.push(`pen${px}: ${JSON.stringify(r.text)} conf=${r.confidence.toFixed(3)}`);
            joined[k]!.push(r.text);
            if (!best || r.confidence > best.confidence) best = { text: r.text, confidence: r.confidence, px, ms: r.ms };
          }
          out.createDiv({ text: best!.text || "(пусто)", cls: "ink-recog-text" });
          bestTexts.push(best!.text);
          this.logger.write(
            `RECOG ${spec.id} line ${i + 1}/${variants.length} width=${v[1]!.width}px ${Math.round(best!.ms)}ms | ${all.join(" | ")}`,
          );
        }
        if (expected.length) {
          // Copying usually stops part-way down the list, and a line can be split or merged wrongly, so the
          // text read is compared with the first n expected lines for every n and the closest n is kept.
          // Whole-text error rate does not depend on lines being split the same way as the expected text.
          const best = bestPrefix(expected, bestTexts.join(" "));
          const truth = expected.slice(0, best.n).join(" ");
          const perPen = PEN_VARIANTS.map((px, k) => `pen${px}=${cer(truth, joined[k]!.join(" "), true).toFixed(3)}`);
          this.logger.write(
            `TOTAL ${spec.id} cer(best-conf)=${best.cer.toFixed(3)} ${perPen.join(" ")} ` +
              `[${lineStrokes.length} lines read, matches the first ${best.n} of ${expected.length} expected]`,
          );
          if (best.n === lineStrokes.length) {
            const per = bestTexts.map((t, i) => cer(expected[i]!, t, true).toFixed(2));
            this.logger.write(`PERLINE ${spec.id} cer: ${per.join(" ")}`);
          } else {
            this.logger.write(`PERLINE ${spec.id} skipped: ${lineStrokes.length} lines read but ${best.n} expected lines match best`);
          }
        }
      } catch (err) {
        this.logger.write(`RECOG ${spec.id} FAILED: ${describeError(err)}`);
        new Notice(`Распознавание (${spec.label}) не удалось. Если повторяется, полностью перезапусти Obsidian (смахни приложение).`);
        await this.recognizer.release();
      }
    }
  }
}
