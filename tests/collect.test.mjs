import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

async function load(entry) {
  const b = await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", write: false });
  return import(`data:text/javascript;base64,${Buffer.from(b.outputFiles[0].text).toString("base64")}`);
}
const { WORD_GROUPS } = await load("src/collect/words.ts");
const q = await load("src/collect/queue.ts");
const d = await load("src/collect/dataset.ts");

test("every text in the word list is unique and the groups are filled", () => {
  const all = WORD_GROUPS.flatMap((g) => g.items);
  assert.equal(new Set(all).size, all.length);
  assert.ok(WORD_GROUPS.every((g) => g.items.length && g.repeats >= 1));
  const punct = WORD_GROUPS.find((g) => g.id === "punctuation");
  assert.ok(punct.repeats < 3, "punctuation takes fewer rounds than the words");
  for (const mark of [",", ".", "?", "!", ":", ";", "«", "(", "-", "—", "..."]) {
    assert.ok(punct.items.some((t) => t.includes(mark)), `punctuation covers ${mark}`);
  }
});

test("the queue repeats each text once per round of its group, in a stable mixed order", () => {
  const queue = q.buildQueue();
  const expected = WORD_GROUPS.reduce((n, g) => n + g.items.length * g.repeats, 0);
  assert.equal(queue.length, expected);
  assert.equal(new Set(queue.map((x) => x.key)).size, queue.length);
  assert.deepEqual(queue, q.buildQueue(), "same order on every launch");
  const first = queue.slice(0, 30).map((x) => x.round);
  assert.ok(first.every((r) => r === 1), "round 1 comes before round 2");
  const rounds = (id) => new Set(queue.filter((x) => x.group === id).map((x) => x.round));
  assert.deepEqual([...rounds("punctuation")].sort(), [1, 2]);
  assert.deepEqual([...rounds("german")].sort(), [1, 2, 3]);
  const groupsInRound1 = queue.filter((x) => x.round === 1).slice(0, 20).map((x) => x.group);
  assert.ok(new Set(groupsInRound1).size > 3, "groups are mixed, not written one block at a time");
});

test("pending and progress follow what is done, whatever the order of the list", () => {
  const queue = q.buildQueue();
  const done = new Set([queue[0].key, queue[1].key, queue[5].key]);
  assert.equal(q.pending(queue, done).key, queue[2].key);
  assert.deepEqual(q.progress(queue, done), { done: 3, total: queue.length });
  assert.equal(q.pending(queue, new Set(queue.map((x) => x.key))), null);
  assert.deepEqual(q.progress(queue, new Set(["9|nothing"])), { done: 0, total: queue.length });
});

function memoryAdapter() {
  const files = new Map();
  const dirs = new Set();
  const log = [];
  return {
    files, dirs, log,
    exists: async (p) => files.has(p) || dirs.has(p),
    read: async (p) => files.get(p),
    write: async (p, s) => { log.push("write"); files.set(p, s); },
    append: async (p, s) => { log.push("append"); files.set(p, (files.get(p) ?? "") + s); },
    mkdir: async (p) => { dirs.add(p); },
  };
}
const sample = (text, extra = {}) => ({
  key: `1|${text}`, text, group: "common", round: 1, at: 1, w: 800, h: 300,
  strokes: [[10.123, 20.456, 0.5, 0, 12, 22, 0.5, 15.4]], ...extra,
});

test("DatasetStore writes the first sample, appends the rest and reads them back", async () => {
  const a = memoryAdapter();
  const s = new d.DatasetStore(a, "p/data.jsonl");
  await s.load();
  await s.add(sample("что"));
  await s.add(sample("как"));
  assert.deepEqual(a.log, ["write", "append"]);
  assert.equal(a.files.get("p/data.jsonl").trim().split("\n").length, 2);
  const again = new d.DatasetStore(a, "p/data.jsonl");
  await again.load();
  assert.equal(again.count, 2);
  assert.deepEqual([...again.doneKeys()].sort(), ["1|как", "1|что"]);
});

test("a damaged line is skipped on load and the same item taken twice keeps the later one", async () => {
  const a = memoryAdapter();
  a.files.set("p/data.jsonl", `${JSON.stringify(sample("что"))}\nnot json\n${JSON.stringify({ key: "1|x", text: "x", strokes: [[1, 2]] })}\n`);
  const s = new d.DatasetStore(a, "p/data.jsonl");
  await s.load();
  assert.equal(s.count, 1);
  await s.add(sample("что", { strokes: [[1, 2, 0.5, 0]] }));
  assert.equal(s.count, 1);
});

test("undo takes back the last sample and rewrites the file; skipped items stay out of the export", async () => {
  const a = memoryAdapter();
  const s = new d.DatasetStore(a, "p/data.jsonl", "Out/words.json");
  await s.load();
  await s.add(sample("что"));
  await s.add(sample("как", { skip: true, strokes: [] }));
  await s.add(sample("или"));
  assert.equal(s.undo().text, "или");
  const out = await s.export();
  assert.deepEqual(out, { path: "Out/words.json", count: 1 });
  assert.ok(a.dirs.has("Out"), "the folder is created");
  const body = JSON.parse(a.files.get("Out/words.json"));
  assert.equal(body.format, "smart-ink-words/1");
  assert.deepEqual(body.samples.map((x) => x.text), ["что"]);
  assert.deepEqual(body.samples[0].strokes, [[10.1, 20.5, 0.5, 0, 12, 22, 0.5, 15]]);
  assert.ok(a.files.get("p/data.jsonl").split("\n").filter(Boolean).length === 2, "file holds the 2 remaining records");
  assert.deepEqual([...s.doneKeys()].sort(), ["1|как", "1|что"], "a skip counts as done until taken back");
});
