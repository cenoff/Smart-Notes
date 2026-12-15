import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({ entryPoints: ["src/ink/persist.ts"], bundle: true, format: "esm", platform: "node", write: false });
const p = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

test("packStrokes rounds to a compact form and unpackStrokes reads it back", () => {
  const packed = p.packStrokes([[270.43333, 321.98765, 0.5, 12.7, 269.1, 322.04, 0.12, 20.2]]);
  assert.deepEqual(packed, [[270.4, 322, 0.5, 13, 269.1, 322, 0.12, 20]]);
  assert.deepEqual(p.unpackStrokes(JSON.parse(JSON.stringify(packed))), packed);
});

test("unpackStrokes drops damaged strokes and keeps the good ones", () => {
  const good = [1, 2, 0.5, 0, 3, 4, 0.5, 10];
  const out = p.unpackStrokes([good, [1, 2, 3], [1, 2, "x", 4], [], "nope", [NaN, 1, 2, 3]]);
  assert.deepEqual(out, [good]);
  assert.deepEqual(p.unpackStrokes(null), []);
  assert.deepEqual(p.unpackStrokes({}), []);
});

test("InkStore keeps strokes per path, saves once for a burst and leaves other settings alone", async () => {
  globalThis.window = { setTimeout: (f) => 1, clearTimeout: () => {} };
  let saved = null;
  let writes = 0;
  const host = { loadData: async () => ({ other: 7, overlays: { "a.md": [[1, 2, 0.5, 0], [9]] } }), saveData: async (d) => { saved = d; writes++; } };
  const store = new p.InkStore(host);
  await store.load();
  assert.deepEqual(store.get("a.md"), [[1, 2, 0.5, 0]], "the damaged stroke is dropped on load");
  assert.deepEqual(store.get("b.md"), []);
  store.set("b.md", [[5.55, 6.04, 0.5, 100]]);
  store.set("b.md", [[5.55, 6.04, 0.5, 100], [7, 8, 0.5, 0]]);
  await store.flush();
  await store.flush();
  assert.equal(writes, 1, "a second flush with nothing new writes nothing");
  assert.equal(saved.other, 7);
  assert.equal(saved.overlays["b.md"].length, 2);
  assert.deepEqual(saved.overlays["a.md"], [[1, 2, 0.5, 0]]);
  store.set("b.md", []);
  await store.flush();
  assert.equal("b.md" in saved.overlays, false, "an emptied page is removed, not kept as []");
});
