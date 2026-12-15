import { Notice } from "obsidian";
import { packStrokes } from "../ink/persist";
import type { Logger } from "../log";
import type { DatasetStore } from "./dataset";
import { buildQueue, pending, progress, type QueueItem } from "./queue";
import { WORD_GROUPS } from "./words";

const SVG_NS = "http://www.w3.org/2000/svg";
const LABELS = new Map(WORD_GROUPS.map((g) => [g.id, g.label]));

interface LivePath {
  id: number;
  pts: number[];
  path: SVGPathElement;
}

const pathData = (pts: number[]): string => {
  let d = "";
  for (let i = 0; i < pts.length; i += 4) d += `${i ? "L" : "M"}${pts[i]!.toFixed(1)} ${pts[i + 1]!.toFixed(1)}`;
  // A tap with the pen is a full stop: give it a length so the round cap shows as a dot.
  if (pts.length === 4) d += `L${(pts[0]! + 0.1).toFixed(1)} ${pts[1]!.toFixed(1)}`;
  return d;
};

/**
 * Full-screen writing pad for collecting training samples: the app names a word, the pen writes
 * it, "Далее" stores the strokes with the text. Only the pen draws; fingers and palms are ignored.
 */
export class CollectPanel {
  private readonly queue = buildQueue();
  private loaded = false;
  private busy = false;
  private root: HTMLElement | null = null;
  private pad!: HTMLElement;
  private svg!: SVGSVGElement;
  private promptEl!: HTMLElement;
  private captionEl!: HTMLElement;
  private statsEl!: HTMLElement;
  private nextBtn!: HTMLButtonElement;
  private skipBtn!: HTMLButtonElement;
  private clearBtn!: HTMLButtonElement;
  private current: QueueItem | null = null;
  private strokes: number[][] = [];
  private origin = -1;
  private live: LivePath | null = null;

  private penDowns = 0;
  private cancels = 0;

  constructor(
    private readonly store: DatasetStore,
    private readonly log: Logger,
    /** Freeze (true) or release (false) the note's editors: Scribble must not see them behind the pad. */
    private readonly hold: (on: boolean) => void,
  ) {}

  async open(): Promise<void> {
    if (this.root) return;
    if (!this.loaded) {
      await this.store.load();
      this.loaded = true;
      this.log.write(`COLLECT: ${this.store.count} sample(s) on disk, ${this.queue.length} items in the queue`);
    }
    this.hold(true);
    this.build();
    this.showCurrent();
  }

  close(): void {
    if (!this.root) return;
    this.root.remove();
    this.root = null;
    this.live = null;
    this.hold(false);
    this.log.write(`COLLECT closed: ${this.penDowns} pen-down(s), ${this.cancels} cancelled by the system`);
  }

  destroy(): void {
    this.close();
  }

  private build(): void {
    const root = document.body.createDiv({ cls: "ink-collect" });
    this.root = root;
    const bar = root.createDiv({ cls: "ink-collect-bar" });
    this.statsEl = bar.createDiv({ cls: "ink-collect-stats" });
    this.clearBtn = bar.createEl("button", { text: "Очистить" });
    this.clearBtn.onclick = () => this.clearPad();
    this.skipBtn = bar.createEl("button", { text: "Пропустить" });
    this.skipBtn.onclick = () => void this.skip();
    const backBtn = bar.createEl("button", { text: "↶ Назад" });
    backBtn.onclick = () => this.back();
    const exportBtn = bar.createEl("button", { text: "Экспорт" });
    exportBtn.onclick = () => void this.export();
    bar.createEl("button", { text: "✕" }).onclick = () => this.close();
    this.nextBtn = bar.createEl("button", { text: "Далее ▶", cls: "mod-cta" });
    this.nextBtn.onclick = () => void this.accept();

    this.captionEl = root.createDiv({ cls: "ink-collect-caption" });
    this.promptEl = root.createDiv({ cls: "ink-collect-prompt" });
    this.pad = root.createDiv({ cls: "ink-collect-pad" });
    this.svg = document.createElementNS(SVG_NS, "svg");
    this.svg.addClass("ink-collect-svg");
    this.pad.append(this.svg);
    root.createDiv({
      cls: "ink-collect-hint",
      text: "Пиши пером, как в своих заметках: быстро и небрежно. Палец и ладонь не рисуют.",
    });

    this.pad.addEventListener("pointerdown", (e) => this.onDown(e));
    this.pad.addEventListener("pointermove", (e) => this.onMove(e));
    this.pad.addEventListener("pointerup", (e) => this.onEnd(e));
    this.pad.addEventListener("pointercancel", (e) => this.onEnd(e));
  }

  private showCurrent(): void {
    const done = this.store.doneKeys();
    this.current = pending(this.queue, done);
    this.clearPad();
    const p = progress(this.queue, done);
    if (!this.current) {
      this.captionEl.setText("");
      this.promptEl.setText("Готово!");
      this.statsEl.setText(`Записано ${this.store.count}. Нажми «Экспорт».`);
    } else {
      this.captionEl.setText(`${LABELS.get(this.current.group) ?? ""} · круг ${this.current.round}`);
      this.promptEl.setText(this.current.text);
      this.statsEl.setText(`${p.done} из ${p.total}`);
    }
    this.updateButtons();
  }

  private updateButtons(): void {
    const has = this.strokes.length > 0;
    this.nextBtn.disabled = !has || !this.current || this.busy;
    this.clearBtn.disabled = !has;
    this.skipBtn.disabled = !this.current || this.busy;
  }

  private clearPad(): void {
    this.strokes = [];
    this.origin = -1;
    this.live = null;
    this.svg.empty();
    this.updateButtons();
  }

  private onDown(e: PointerEvent): void {
    if (e.pointerType !== "pen" || !this.current) return;
    e.preventDefault();
    this.penDowns++;
    // A new stroke can start before the old one's pointerup arrived: keep what was drawn.
    if (this.live) this.endStroke();
    try {
      this.pad.setPointerCapture(e.pointerId);
    } catch (err) {
      // Not fatal: the stroke is still drawn from this pad's own events.
      this.log.write(`COLLECT setPointerCapture failed: ${String(err)}`);
    }
    if (this.origin < 0) this.origin = e.timeStamp;
    const path = document.createElementNS(SVG_NS, "path");
    path.addClass("ink-collect-path");
    this.svg.append(path);
    this.live = { id: e.pointerId, pts: [], path };
    this.addPoint(this.live, e);
  }

  private onMove(e: PointerEvent): void {
    const s = this.live;
    if (!s || e.pointerType !== "pen") return;
    const batch = e.getCoalescedEvents?.() ?? [];
    for (const p of batch.length ? batch : [e]) this.addPoint(s, p);
  }

  private addPoint(s: LivePath, p: PointerEvent): void {
    const rect = this.pad.getBoundingClientRect();
    s.pts.push(p.clientX - rect.left, p.clientY - rect.top, 0.5, p.timeStamp - this.origin);
    s.path.setAttribute("d", pathData(s.pts));
  }

  /** There is one pen, so any pen up or cancel ends the stroke in progress, whatever its pointer id. */
  private onEnd(e: PointerEvent): void {
    if (e.pointerType !== "pen") return;
    if (e.type === "pointercancel") {
      this.cancels++;
      this.log.write(`COLLECT pen CANCEL (system took the stroke) after ${this.live?.pts.length ?? 0} value(s)`);
    }
    this.endStroke();
  }

  private endStroke(): void {
    const s = this.live;
    if (!s) return;
    this.live = null;
    if (s.pts.length) this.strokes.push(s.pts);
    else s.path.remove();
    this.updateButtons();
  }

  private async accept(): Promise<void> {
    const item = this.current;
    if (!item || !this.strokes.length || this.busy) return;
    this.busy = true;
    this.updateButtons();
    try {
      const rect = this.pad.getBoundingClientRect();
      await this.store.add({
        key: item.key,
        text: item.text,
        group: item.group,
        round: item.round,
        at: Date.now(),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        strokes: packStrokes(this.strokes),
      });
      this.log.write(`COLLECT saved ${JSON.stringify(item.text)} round ${item.round}: ${this.strokes.length} stroke(s), total ${this.store.count}`);
    } catch (err) {
      new Notice(`Не удалось сохранить: ${String(err)}`);
      this.busy = false;
      this.updateButtons();
      return;
    }
    this.busy = false;
    this.showCurrent();
  }

  private async skip(): Promise<void> {
    const item = this.current;
    if (!item || this.busy) return;
    await this.store.add({ key: item.key, text: item.text, group: item.group, round: item.round, at: Date.now(), w: 0, h: 0, skip: true, strokes: [] });
    this.log.write(`COLLECT skipped ${JSON.stringify(item.text)}`);
    this.showCurrent();
  }

  /** Take back the last sample and write it again. */
  private back(): void {
    const last = this.store.undo();
    new Notice(last ? `Отменено: ${last.text}` : "Нечего отменять");
    this.showCurrent();
  }

  private async export(): Promise<void> {
    try {
      const { path, count } = await this.store.export();
      new Notice(`Сохранено ${count} записей: ${path}`);
      this.log.write(`COLLECT exported ${count} sample(s) to ${path}`);
    } catch (err) {
      new Notice(`Экспорт не удался: ${String(err)}`);
    }
  }
}
