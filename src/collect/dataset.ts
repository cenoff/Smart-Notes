import { packStrokes, unpackStrokes } from "../ink/persist";

/** One written text: the strokes of a pad, with the text they were meant to spell. */
export interface Sample {
  key: string;
  text: string;
  group: string;
  round: number;
  /** Date.now() when it was accepted. */
  at: number;
  /** Size of the pad in CSS pixels, to tell how big the writing was. */
  w: number;
  h: number;
  /** Left out on purpose; kept so the item is not asked again. */
  skip?: true;
  /** Stride 4: x, y, pressure (unused), ms since the first pen-down of the sample. */
  strokes: number[][];
}

/** The part of Obsidian's DataAdapter that is used, so tests can stand in for it. */
export interface FileAdapter {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  append(path: string, data: string): Promise<void>;
  mkdir(path: string): Promise<void>;
}

export const EXPORT_PATH = "Smart Ink/words-dataset.json";

function parse(line: string): Sample | null {
  try {
    const o = JSON.parse(line) as Partial<Sample>;
    if (typeof o.key !== "string" || typeof o.text !== "string") return null;
    const strokes = unpackStrokes(o.strokes);
    if (!o.skip && !strokes.length) return null;
    return {
      key: o.key,
      text: o.text,
      group: typeof o.group === "string" ? o.group : "",
      round: Number(o.round) || 0,
      at: Number(o.at) || 0,
      w: Number(o.w) || 0,
      h: Number(o.h) || 0,
      ...(o.skip ? { skip: true as const } : {}),
      strokes,
    };
  } catch {
    return null;
  }
}

/**
 * Written samples, one JSON per line in the plugin folder: adding one appends a line, so the file
 * is never rewritten while writing (only when the last sample is taken back).
 */
export class DatasetStore {
  private samples: Sample[] = [];
  private onDisk = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly adapter: FileAdapter,
    private readonly path: string,
    private readonly exportPath: string = EXPORT_PATH,
  ) {}

  async load(): Promise<void> {
    this.samples = [];
    this.onDisk = await this.adapter.exists(this.path);
    if (!this.onDisk) return;
    for (const line of (await this.adapter.read(this.path)).split("\n")) {
      const s = line.trim() ? parse(line) : null;
      if (s) this.samples.push(s);
    }
  }

  get count(): number {
    return this.samples.filter((s) => !s.skip).length;
  }

  doneKeys(): Set<string> {
    return new Set(this.samples.map((s) => s.key));
  }

  /** Same sample taken twice: the later one wins. */
  add(sample: Sample): Promise<void> {
    const packed: Sample = { ...sample, strokes: packStrokes(sample.strokes) };
    this.samples = this.samples.filter((s) => s.key !== packed.key);
    this.samples.push(packed);
    return this.enqueue(async () => {
      const line = `${JSON.stringify(packed)}\n`;
      if (this.onDisk) await this.adapter.append(this.path, line);
      else await this.adapter.write(this.path, line);
      this.onDisk = true;
    });
  }

  /** Take back the last sample (or skip); it will be asked for again. */
  undo(): Sample | null {
    const last = this.samples.pop() ?? null;
    if (last) this.enqueue(() => this.adapter.write(this.path, this.samples.map((s) => `${JSON.stringify(s)}\n`).join("")));
    return last;
  }

  /** One JSON file in the vault, for moving to the machine that trains. */
  async export(): Promise<{ path: string; count: number }> {
    await this.chain;
    const samples = this.samples.filter((s) => !s.skip);
    const body = {
      format: "smart-ink-words/1",
      note: "strokes: flat [x, y, pressure, t] per point; pixels of the pad, t in ms from the first pen-down of the sample",
      exported: new Date().toISOString(),
      count: samples.length,
      samples: samples.map(({ text, group, round, w, h, strokes }) => ({ text, group, round, w, h, strokes })),
    };
    const dir = this.exportPath.split("/").slice(0, -1).join("/");
    if (dir && !(await this.adapter.exists(dir))) await this.adapter.mkdir(dir);
    await this.adapter.write(this.exportPath, JSON.stringify(body));
    return { path: this.exportPath, count: samples.length };
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }
}
