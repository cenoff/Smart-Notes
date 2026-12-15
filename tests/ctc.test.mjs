import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({ entryPoints: ["src/recog/ctc.ts"], bundle: true, format: "esm", platform: "node", write: false });
const c = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

const yml = `PostProcess:
  name: CTCLabelDecode
  character_dict:
  - '!'
  - '"'
  - $
  - ''''
  - а
  - "\\u00df"
  - ' '
`;

test("parseCharacterDict handles plain, single- and double-quoted scalars", () => {
  assert.deepEqual(c.parseCharacterDict(yml), ["!", '"', "$", "'", "а", "ß", " "]);
});

test("parseCharacterDict throws without a dictionary", () => {
  assert.throws(() => c.parseCharacterDict("a: 1\n"));
});

test("decodeCtc collapses repeats, drops blanks and maps the trailing space class", () => {
  const dict = ["a", "b"]; // classes: 0 blank, 1 a, 2 b, 3 space
  const seq = [1, 1, 0, 1, 2, 2, 3, 0, 2];
  const C = 4;
  const scores = new Float32Array(seq.length * C);
  seq.forEach((cls, t) => (scores[t * C + cls] = 0.9));
  const r = c.decodeCtc(scores, seq.length, C, dict);
  assert.equal(r.text, "aab b");
  assert.ok(Math.abs(r.confidence - 0.9) < 1e-6);
});

test("toModelInput pads to at least 640, normalises and fills three equal channels", () => {
  const w = 100;
  const gray = new Float32Array(c.REC_HEIGHT * w).fill(1);
  gray[0] = 0;
  const r = c.toModelInput(gray, w);
  assert.equal(r.width, 640);
  const plane = c.REC_HEIGHT * r.width;
  assert.equal(r.data[0], -1);
  assert.equal(r.data[1], 1);
  assert.equal(r.data[plane], -1);
  assert.equal(r.data[2 * plane + 1], 1);
  assert.equal(r.data[w], 0, "padding stays zero");
});

test("toModelInput widens long lines to 1.5x and caps at the model maximum", () => {
  assert.equal(c.toModelInput(new Float32Array(c.REC_HEIGHT * 800), 800).width, 1200);
  assert.equal(c.toModelInput(new Float32Array(c.REC_HEIGHT * 3000), 3000).width, c.REC_MAX_WIDTH);
});

const S = (x0, x1, y0, y1) => [x0, y0, 0.5, 0, x1, y1, 0.5, 10];

test("groupLines splits two lines and orders strokes left to right", () => {
  const strokes = [S(200, 240, 100, 130), S(50, 90, 104, 132), S(120, 160, 98, 128), S(60, 100, 220, 250), S(150, 190, 224, 252)];
  const lines = c.groupLines(strokes);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0].strokes, [1, 2, 0]);
  assert.deepEqual(lines[1].strokes, [3, 4]);
});

test("groupLines keeps an i-dot and a descender with their line", () => {
  const strokes = [S(50, 80, 100, 130), S(90, 120, 100, 150), S(130, 134, 88, 92), S(150, 180, 100, 130)];
  assert.equal(c.groupLines(strokes).length, 1);
});

// A line of eight letter-sized strokes whose baseline falls `drift` px per px to the right.
const slanted = (y0, drift, n = 8) =>
  Array.from({ length: n }, (_, i) => {
    const x = 50 + i * 70;
    const y = y0 + drift * x;
    return S(x, x + 40, y, y + 30);
  });

test("groupLines follows lines that drift down by more than a line pitch", () => {
  const strokes = [...slanted(40, 0.1), ...slanted(100, 0.1), ...slanted(160, 0.1)];
  const lines = c.groupLines(strokes);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.map((l) => l.strokes.length), [8, 8, 8]);
  assert.deepEqual(lines[1].strokes, [8, 9, 10, 11, 12, 13, 14, 15]);
});

test("baselineSlope recovers the drift of a tilted line and is zero for a level one", () => {
  const tilted = slanted(40, 0.08).map((s) => [...s]);
  assert.ok(Math.abs(c.baselineSlope([...tilted, ...slanted(110, 0.08)]) - 0.08) <= 0.02);
  assert.ok(Math.abs(c.baselineSlope([...slanted(40, 0), ...slanted(110, 0)])) <= 0.01);
  assert.equal(c.baselineSlope([]), 0);
});

test("groupLines reports the page tilt and attaches a late full stop to its own line", () => {
  const strokes = [...slanted(40, 0.1), ...slanted(100, 0.1)];
  const dotX = 50 + 8 * 70;
  strokes.push(S(dotX, dotX + 4, 40 + 0.1 * dotX + 26, 40 + 0.1 * dotX + 30)); // the full stop of line 1
  const lines = c.groupLines(strokes);
  assert.equal(lines.length, 2);
  assert.ok(Math.abs(lines[0].slope - 0.1) <= 0.02);
  assert.equal(lines[0].strokes.length, 9);
});

test("groupLines joins a full stop that sits far below the letters to its line", () => {
  // Letters 20 px tall; the full stop 22 px under the line's centre, well outside the clustering reach.
  const letter = (x, y) => S(x, x + 14, y, y + 20);
  const strokes = [];
  for (let i = 0; i < 8; i++) strokes.push(letter(50 + i * 30, 100), letter(50 + i * 30, 200));
  strokes.push(S(300, 304, 124, 128)); // full stop low on line 1 (letters centre at y=110, dot at 126)
  strokes.push(S(300, 304, 224, 228));
  strokes.push(S(520, 524, 133, 137)); // stray low dot, 25 px under the centre
  const lines = c.groupLines(strokes);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].strokes.length, 8 + 2);
  assert.equal(lines[1].strokes.length, 8 + 1);
});

test("a page of nothing but dots still groups", () => {
  assert.equal(c.groupLines([S(10, 14, 10, 14), S(60, 64, 10, 14)]).length, 1);
});

test("bestPrefix finds how many leading expected lines were written", () => {
  const exp = ["Привет мир", "Завтра в десять", "Борис и Вера", "Шесть щенков"];
  const r = c.bestPrefix(exp, "Привет мир Завтра в десять Борис и вера");
  assert.equal(r.n, 3);
  assert.ok(r.cer < 0.05);
});

test("groupLines on nothing is empty", () => {
  assert.deepEqual(c.groupLines([]), []);
});

test("cer counts edits over the reference length and can ignore case", () => {
  assert.equal(c.cer("Hallo", "Hallo"), 0);
  assert.equal(c.cer("Hallo", "Kallo"), 0.2);
  assert.equal(c.cer("Hallo", "hallo"), 0.2);
  assert.equal(c.cer("Hallo", "hallo", true), 0);
  assert.equal(c.cer("привет мир", "привет  мир"), 0, "whitespace is normalised");
  assert.equal(c.cer("", ""), 0);
  assert.equal(c.cer("", "x"), 1);
  assert.equal(c.cer("abcd", ""), 1);
});
