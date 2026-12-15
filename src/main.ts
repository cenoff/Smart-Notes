import { Plugin } from "obsidian";
import { PenSpike } from "./spike";

export default class SmartInkPlugin extends Plugin {
  private spike: PenSpike | null = null;

  onload(): void {
    this.addCommand({
      id: "toggle-pen-diagnostics",
      name: "Toggle pen diagnostics (spike)",
      callback: () => this.toggleSpike(),
    });
  }

  onunload(): void {
    this.spike?.destroy();
    this.spike = null;
  }

  private toggleSpike(): void {
    if (this.spike) {
      this.spike.destroy();
      this.spike = null;
    } else {
      this.spike = new PenSpike();
    }
  }
}
