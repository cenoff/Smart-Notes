import { STRIDE } from "./gestures";

/** Ink-mode strokes per note path, as kept in the plugin's data file. */
export type OverlayInk = Record<string, number[][]>;

/** Shortest form that still replays the stroke: pixels to 0.1, pressure to 0.01, time to whole ms. */
export function packStrokes(strokes: readonly (readonly number[])[]): number[][] {
  return strokes.map((s) => {
    const out: number[] = [];
    for (let i = 0; i + STRIDE - 1 < s.length; i += STRIDE) {
      out.push(
        Math.round(s[i]! * 10) / 10,
        Math.round(s[i + 1]! * 10) / 10,
        Math.round(s[i + 2]! * 100) / 100,
        Math.round(s[i + 3]!),
      );
    }
    return out;
  });
}

/** Read strokes back, dropping anything that is not a finite number run of whole points. */
export function unpackStrokes(raw: unknown): number[][] {
  if (!Array.isArray(raw)) return [];
  const out: number[][] = [];
  for (const s of raw) {
    if (!Array.isArray(s) || !s.length || s.length % STRIDE !== 0) continue;
    if (!s.every((v) => typeof v === "number" && Number.isFinite(v))) continue;
    out.push(s as number[]);
  }
  return out;
}

interface DataHost {
  loadData(): Promise<unknown>;
  saveData(data: unknown): Promise<void>;
}

const SAVE_DELAY_MS = 700;

/**
 * What the user wrote in ink mode, kept in the plugin's data file so that it survives reloads and
 * updates. Writes are batched; `flush` writes at once (plugin unload, app going to the background).
 */
export class InkStore {
  private root: Record<string, unknown> = {};
  private overlays: OverlayInk = {};
  private timer = 0;
  private dirty = false;

  constructor(private readonly host: DataHost) {}

  async load(): Promise<void> {
    const data = await this.host.loadData();
    this.root = data && typeof data === "object" ? { ...(data as Record<string, unknown>) } : {};
    const raw = this.root.overlays;
    this.overlays = {};
    if (raw && typeof raw === "object") {
      for (const [path, strokes] of Object.entries(raw as Record<string, unknown>)) {
        const ok = unpackStrokes(strokes);
        if (ok.length) this.overlays[path] = ok;
      }
    }
  }

  /** Everything written in ink mode, per note. Read-only use: it is the live data. */
  all(): Readonly<OverlayInk> {
    return this.overlays;
  }

  get(path: string): number[][] {
    return this.overlays[path] ?? [];
  }

  set(path: string, strokes: readonly (readonly number[])[]): void {
    if (strokes.length) this.overlays[path] = packStrokes(strokes);
    else delete this.overlays[path];
    this.dirty = true;
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.flush(), SAVE_DELAY_MS);
  }

  async flush(): Promise<void> {
    window.clearTimeout(this.timer);
    if (!this.dirty) return;
    this.dirty = false;
    this.root.overlays = this.overlays;
    await this.host.saveData(this.root);
  }
}
