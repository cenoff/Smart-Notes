import { MarkdownView, Notice, type App } from "obsidian";
import type { InputArbiter } from "../input/arbiter";
import { fmt, type Logger } from "../log";
import { InkBlock } from "./block";
import { InkOverlay } from "./overlay";
import type { InkStore } from "./persist";

const SCROLL_IDLE_MS = 160;

interface ScrollBurst {
  t0: number;
  top0: number;
  events: number;
  maxDrift: number;
}

function findScroller(app: App): HTMLElement | null {
  const view = app.workspace.getActiveViewOfType(MarkdownView);
  if (!view) return null;
  return (
    view.containerEl.querySelector<HTMLElement>(".cm-scroller") ??
    view.containerEl.querySelector<HTMLElement>(".markdown-preview-view")
  );
}

/** Owns the blocks of the active note, selection, and scroll-sanity logging. */
export class InkLayer {
  private blocks: InkBlock[] = [];
  private host: HTMLElement | null = null;
  private selected: InkBlock | null = null;
  private overlay: InkOverlay | null = null;
  private nextId = 1;
  private burst: ScrollBurst | null = null;
  private burstTimer = 0;
  private readonly offTap: () => void;
  private readonly onScroll = (): void => this.trackScroll();

  constructor(
    private readonly app: App,
    private readonly arbiter: InputArbiter,
    private readonly log: Logger,
    private readonly store: InkStore,
  ) {
    this.offTap = arbiter.onTap((e) => this.onTap(e));
  }

  add(): void {
    const host = findScroller(this.app);
    if (!host) {
      new Notice("Open a note in edit or reading view first.");
      return;
    }
    if (host !== this.host) this.rebind(host);

    const width = Math.min(360, host.clientWidth - 48);
    const block = new InkBlock(
      host,
      { x: 24, y: host.scrollTop + 80, w: width, h: 220 },
      this.arbiter,
      this.log,
      this.nextId++,
    );
    this.blocks.push(block);
    this.select(block);
    this.log.write(`block #${block.id} added in ${host.className.split(" ")[0]} (scrollTop=${fmt(host.scrollTop, 0)})`);
  }

  get overlayOn(): boolean {
    return this.overlay !== null;
  }

  /** Toggle the whole-note pen surface. Returns whether it is now on. */
  toggleOverlay(): boolean {
    if (this.overlay) {
      this.overlay.destroy();
      this.overlay = null;
      void this.store.flush();
      this.arbiter.hold(false);
      this.log.write("ink mode OFF");
      return false;
    }
    const host = findScroller(this.app);
    if (!host) {
      new Notice("Open a note in edit or reading view first.");
      return false;
    }
    if (host !== this.host) this.rebind(host);
    // What was written is kept per note, so it comes back after a reload or an update.
    const path = this.app.workspace.getActiveFile()?.path ?? "";
    const overlay = new InkOverlay(host, this.log, () => {
      if (path) this.store.set(path, overlay.getStrokes());
    });
    const saved = path ? this.store.get(path) : [];
    overlay.load(saved);
    this.overlay = overlay;
    this.arbiter.hold(true);
    this.log.write(
      `ink mode ON (editors inert, pen writes on the overlay; finger scrolls)` +
        (path ? ` ${saved.length} saved stroke(s) restored for ${path}` : " (no file: nothing is saved)"),
    );
    return true;
  }

  /** What to recognise: the selected block, else the ink-mode overlay, else the only block. */
  recognitionTarget(): { label: string; strokes: readonly (readonly number[])[] } | null {
    if (this.selected) return { label: `block #${this.selected.id}`, strokes: this.selected.getStrokes() };
    if (this.overlay) return { label: "ink mode overlay", strokes: this.overlay.getStrokes() };
    if (this.blocks.length === 1) return { label: `block #${this.blocks[0]!.id}`, strokes: this.blocks[0]!.getStrokes() };
    return null;
  }

  /** Wipe the ink-mode page (undo brings it back). Returns how many strokes went. */
  clearInk(): number {
    return this.overlay?.clearAll() ?? 0;
  }

  /** Undo the most recent scratch-out wherever it happened. */
  undoErase(): boolean {
    if (this.selected?.undoErase()) return true;
    if (this.overlay?.undoErase()) return true;
    return this.blocks.some((b) => b.undoErase());
  }

  deleteSelected(): void {
    const block = this.selected;
    if (!block) return;
    this.blocks = this.blocks.filter((b) => b !== block);
    this.selected = null;
    block.destroy();
    this.log.write(`block #${block.id} deleted`);
  }

  destroy(): void {
    this.arbiter.hold(false);
    this.offTap();
    this.rebind(null);
  }

  private rebind(host: HTMLElement | null): void {
    this.host?.removeEventListener("scroll", this.onScroll);
    this.overlay?.destroy();
    this.overlay = null;
    for (const b of this.blocks) b.destroy();
    this.blocks = [];
    this.selected = null;
    this.host = host;
    host?.addEventListener("scroll", this.onScroll, { passive: true });
    if (host && getComputedStyle(host).position === "static") host.style.position = "relative";
  }

  private select(block: InkBlock | null): void {
    if (this.selected === block) return;
    this.selected?.setSelected(false);
    this.selected = block;
    block?.setSelected(true);
  }

  private onTap(e: PointerEvent): void {
    const target = e.target instanceof Element ? e.target : null;
    if (!target || target.closest(".ink-spike-panel")) return;
    const block = this.blocks.find((b) => b.el.contains(target)) ?? null;
    this.select(block);
    this.log.write(block ? `tap -> selected block #${block.id}` : "tap outside -> deselected");
  }

  // ---------- scroll sanity ----------

  private trackScroll(): void {
    const host = this.host;
    if (!host) return;
    this.burst ??= { t0: performance.now(), top0: host.scrollTop, events: 0, maxDrift: 0 };
    this.burst.events++;
    for (const b of this.blocks) this.burst.maxDrift = Math.max(this.burst.maxDrift, b.drift());
    window.clearTimeout(this.burstTimer);
    this.burstTimer = window.setTimeout(() => this.endBurst(), SCROLL_IDLE_MS);
  }

  private endBurst(): void {
    const b = this.burst;
    const host = this.host;
    this.burst = null;
    if (!b || !host) return;
    this.log.write(
      `SCROLL ${fmt(b.top0, 0)} -> ${fmt(host.scrollTop, 0)} (d=${fmt(host.scrollTop - b.top0, 0)}) ` +
        `${fmt(performance.now() - b.t0 - SCROLL_IDLE_MS, 0)}ms events=${b.events} ` +
        `maxBlockDrift=${fmt(b.maxDrift, 2)}px`,
    );
  }
}
