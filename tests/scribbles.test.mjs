import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({ entryPoints: ["src/ink/scribbles.ts"], bundle: true, format: "esm", platform: "node", write: false });
const s = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

/** A small zigzag squiggle, like a handwritten letter, as stride-4 points. */
function squiggle(x, y, w = 22, h = 30, turns = 2) {
  const pts = [];
  for (let i = 0; i <= turns * 4; i++) {
    const t = i / (turns * 4);
    pts.push(x + t * w, y + (i % 2 ? h : 0) * (0.4 + 0.6 * Math.sin(t * 9) ** 2), 0.5, i * 8);
  }
  return pts;
}
const row = (y, n = 14, step = 26) => Array.from({ length: n }, (_, i) => squiggle(60 + i * step, y));
const line = (x0, y0, x1, y1) => [x0, y0, 0.5, 0, (x0 + x1) / 2, (y0 + y1) / 2, 0.5, 20, x1, y1, 0.5, 40];

test("a row of small strokes is text", () => {
  assert.equal(s.classifyLine(row(100)).textLike, true);
});

test("drawings, frames, underlines and hatching are not text", () => {
  const circle = Array.from({ length: 40 }, (_, i) => [200 + 80 * Math.cos(i / 6.3), 200 + 80 * Math.sin(i / 6.3), 0.5, i * 5]).flat();
  assert.match(s.classifyLine([circle]).reason, /one stroke/);
  assert.match(s.classifyLine([line(50, 300, 500, 300), line(50, 320, 500, 320)]).reason, /straight/);
  const table = [line(50, 100, 600, 100), line(50, 160, 600, 160), line(50, 220, 600, 220), line(50, 100, 50, 220), line(600, 100, 600, 220), ...row(130, 3)];
  assert.equal(s.classifyLine(table).textLike, false);
  const blob = [squiggle(100, 100, 40, 40), squiggle(110, 110, 40, 40), squiggle(105, 95, 40, 40)];
  assert.match(s.classifyLine(blob).reason, /wide|small/);
  const hatch = Array.from({ length: 10 }, (_, i) => squiggle(100 + i * 6, 100, 60, 60, 30));
  assert.match(s.classifyLine(hatch).reason, /dense|tall/);
});

test("a page is split into lines and each is judged", () => {
  const found = s.findLines([...row(100), ...row(190)]);
  assert.equal(found.length, 2);
  assert.ok(found.every((l) => l.verdict.textLike));
  assert.equal(found[0].strokes.length, 14);
});

test("summarize and export only count lines that look like text, per note", () => {
  const overlays = {
    "a.md": [...row(100), ...row(190)],
    "b.md": [line(50, 300, 500, 300), line(50, 320, 500, 320)],
    "empty.md": [],
  };
  const sum = s.summarize(overlays);
  assert.deepEqual(sum.notes.map((n) => n.note), ["a.md", "b.md"]);
  assert.equal(sum.textLines, 2);
  const { body, count } = s.buildExport(overlays, "2026-12-15T00:00:00Z");
  assert.equal(count, 2);
  assert.equal(body.format, "smart-ink-lines/1");
  assert.deepEqual(body.lines.map((l) => [l.note, l.line, l.text]), [["a.md", 0, null], ["a.md", 1, null]]);
  assert.ok(body.lines[0].strokes.every((st) => st.length % 4 === 0));
  assert.equal(JSON.parse(JSON.stringify(body)).count, 2);
});
