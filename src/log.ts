const MAX_LINES = 8000;
const TRIM_LINES = 1000;

/** Bounded in-memory log mirrored to an on-screen tail. Copy exports everything. */
export class Logger {
  private readonly lines: string[] = [];
  private raf = 0;

  constructor(
    private readonly el: HTMLElement,
    private readonly tail = 30,
  ) {}

  write(msg: string): void {
    this.lines.push(`${(performance.now() / 1000).toFixed(3)} ${msg}`);
    if (this.lines.length > MAX_LINES) this.lines.splice(0, TRIM_LINES);
    if (!this.raf) this.raf = requestAnimationFrame(() => this.render());
  }

  dump(): string {
    return this.lines.join("\n");
  }

  clear(): void {
    this.lines.length = 0;
    this.write("log cleared");
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
  }

  private render(): void {
    this.raf = 0;
    this.el.setText(this.lines.slice(-this.tail).join("\n"));
    this.el.scrollTop = this.el.scrollHeight;
  }
}

export const fmt = (v: number, digits = 1): string => (Number.isFinite(v) ? v.toFixed(digits) : "-");
