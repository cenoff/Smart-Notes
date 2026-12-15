import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import { InkStore } from "./ink/persist";
import { SCRIBBLES_EXPORT_PATH, buildExport, summarize } from "./ink/scribbles";
import { PenSpike } from "./spike";

export default class SmartInkPlugin extends Plugin {
  private spike: PenSpike | null = null;
  readonly store = new InkStore(this);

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

    this.displayScribbles(containerEl);
  }

  /** What is written in ink mode and where, and the export of the lines that look like text. */
  private displayScribbles(el: HTMLElement): void {
    new Setting(el).setName("Каракули для обучения").setHeading();
    const box = el.createDiv();
    const render = (): void => {
      box.empty();
      const s = summarize(this.plugin.store.all());
      box.createEl("p", {
        text:
          `Всё, что написано в Ink mode, хранится по заметкам. Сейчас: ${s.strokes} штрихов, ${s.lines} строк, ` +
          `из них похожи на текст: ${s.textLines}. Экспортируются только они.`,
      });
      if (s.notes.length) {
        const list = box.createEl("ul");
        for (const n of s.notes.slice(0, 30)) {
          list.createEl("li", { text: `${n.note}: ${n.textLines} строк текста из ${n.lines} (${n.strokes} штрихов)` });
        }
        if (s.notes.length > 30) list.createEl("li", { text: `… и ещё заметок: ${s.notes.length - 30}` });
      }
      new Setting(box)
        .setName("Экспорт")
        .setDesc(`Записывает ${SCRIBBLES_EXPORT_PATH} в хранилище. Подписей пока нет: их добавим при разборе.`)
        .addButton((b) => b.setButtonText("Обновить").onClick(render))
        .addButton((b) =>
          b
            .setButtonText("Экспортировать")
            .setCta()
            .onClick(async () => {
              const { body, count } = buildExport(this.plugin.store.all(), new Date().toISOString());
              if (!count) {
                new Notice("Нет строк, похожих на текст.");
                return;
              }
              const adapter = this.app.vault.adapter;
              const dir = SCRIBBLES_EXPORT_PATH.split("/").slice(0, -1).join("/");
              if (dir && !(await adapter.exists(dir))) await adapter.mkdir(dir);
              await adapter.write(SCRIBBLES_EXPORT_PATH, JSON.stringify(body));
              new Notice(`Сохранено ${count} строк: ${SCRIBBLES_EXPORT_PATH}`);
            }),
        );
    };
    render();
  }
}
