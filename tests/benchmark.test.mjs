import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const b = await build({ entryPoints: ["src/recog/benchmark.ts"], bundle: true, format: "esm", platform: "node", write: false });
const { BENCHMARK_LINES } = await import(`data:text/javascript;base64,${Buffer.from(b.outputFiles[0].text).toString("base64")}`);

test("benchmark lines never contain the '/' separator and stay short enough for one handwritten line", () => {
  for (const l of BENCHMARK_LINES) {
    assert.ok(!l.text.includes("/"), l.text);
    assert.ok(l.text.length <= 56, l.text);
  }
});

test("benchmark covers both languages and the awkward characters", () => {
  const all = BENCHMARK_LINES.map((l) => l.text).join("");
  assert.ok(BENCHMARK_LINES.some((l) => l.lang === "ru") && BENCHMARK_LINES.some((l) => l.lang === "de"));
  for (const ch of "äöüßÄÖÜёщшъьыэюяHKБВ1790") assert.ok(all.includes(ch), `missing ${ch}`);
});
