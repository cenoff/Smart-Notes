import { App, Plugin, PluginSettingTab, Setting } from "obsidian";
import { InkStore } from "./ink/persist";
import { PenSpike } from "./spike";

export default class SmartInkPlugin extends Plugin {
  private spike: PenSpike | null = null;
  private readonly store = new InkStore(this);

  async onload(): Promise<void> {
    await this.store.load();
    // iPadOS can stop the app without warning once it is in the background: write before that.
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "hidden") void this.store.flush();
    });
    this.addCommand({
      id: "toggle-pen-diagnostics",
      name: "Toggle pen diagnostics (spike)",
      callback: () => this.toggleSpike(),
    });
    this.addRibbonIcon("pencil", "Smart Ink: pen diagnostics", () => this.toggleSpike());
    this.addSettingTab(new SmartInkSettingTab(this.app, this));
  }

  onunload(): void {
    this.spike?.destroy();
    this.spike = null;
    void this.store.flush();
  }

  get diagnosticsOn(): boolean {
    return this.spike !== null;
  }

  toggleSpike(): void {
    if (this.spike) {
      this.spike.destroy();
      this.spike = null;
    } else {
      this.spike = new PenSpike(this.app, this.store, this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`);
    }
  }
}

class SmartInkSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: SmartInkPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Pen diagnostics")
      .setDesc(
        "Shows a panel with Apple Pencil events at the bottom of the screen. " +
          "Close this window after turning it on, then write over a note.",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.diagnosticsOn).onChange(() => this.plugin.toggleSpike()),
      );
  }
}
