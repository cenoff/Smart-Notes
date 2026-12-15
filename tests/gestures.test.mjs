import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["src/ink/gestures.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
const g = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

// Deterministic noise so failures are reproducible.
let seed = 42;
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296 - 0.5) * 2;

/** Polyline of corner points -> densely sampled stroke with hand jitter. */
function stroke(points, { step = 2, jitter = 1.2 } = {}) {
  const out = [];
  let t = 0;
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    const n = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / step));
    for (let k = 0; k < n; k++) {
      const f = k / n;
      out.push(x0 + (x1 - x0) * f + rand() * jitter, y0 + (y1 - y0) * f + rand() * jitter, 0.5, (t += 8));
    }
  }
  const [lx, ly] = points[points.length - 1];
  out.push(lx, ly, 0.5, (t += 8));
  return out;
}

const arc = (cx, cy, a, b, rot, from, to, n = 90) => {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = from + ((to - from) * i) / n;
    const u = a * Math.cos(t);
    const v = b * Math.sin(t);
    pts.push([cx + u * Math.cos(rot) - v * Math.sin(rot), cy + u * Math.sin(rot) + v * Math.cos(rot)]);
  }
  return pts;
};

test("circle with overlapping ends snaps to a circle", () => {
  const s = stroke(arc(200, 200, 80, 80, 0, 0, Math.PI * 2.1));
  const shape = g.recognizeShape(s);
  assert.equal(shape?.kind, "circle", shape?.detail);
});

test("rotated oval snaps to an ellipse, not a circle", () => {
  const s = stroke(arc(200, 200, 120, 55, 0.5, 0, Math.PI * 2.05));
  assert.equal(g.recognizeShape(s)?.kind, "ellipse");
});

test("hand-drawn rectangle snaps to an axis-aligned rect", () => {
  const s = stroke([[100, 100], [300, 104], [298, 220], [102, 218], [101, 98]]);
  const shape = g.recognizeShape(s);
  assert.equal(shape?.kind, "rect", shape?.detail);
  const xs = shape.pts.filter((_, i) => i % 2 === 0);
  assert.ok(Math.max(...xs) - Math.min(...xs) > 180);
});

test("triangle snaps to three corners", () => {
  const s = stroke([[200, 100], [320, 280], [80, 285], [201, 102]]);
  assert.equal(g.recognizeShape(s)?.kind, "triangle");
});

test("slightly wobbly horizontal stroke snaps to an exact horizontal line", () => {
  const s = stroke([[10, 100], [210, 103]], { jitter: 0.8 });
  const shape = g.recognizeShape(s);
  assert.equal(shape?.kind, "line");
  assert.equal(shape.pts[1], shape.pts[3]); // same y: snapped to 0 degrees
});

test("an open arc stays as drawn", () => {
  const s = stroke(arc(200, 200, 80, 80, 0, 0.4, Math.PI * 1.5));
  assert.equal(g.recognizeShape(s), null);
});

test("a tiny dot is never a shape", () => {
  assert.equal(g.recognizeShape(stroke([[10, 10], [14, 12]], { step: 1 })), null);
});

const word = [
  stroke([[100, 100], [112, 96], [118, 112]]),
  stroke([[130, 94], [128, 112], [140, 104]]),
  stroke([[150, 98], [162, 100], [156, 114]]),
];
const faraway = stroke([[400, 400], [440, 410]]);

function zigzag(x0, x1, y0, y1, passes) {
  const pts = [[x0, y0]];
  for (let i = 0; i < passes; i++) pts.push([i % 2 === 0 ? x1 : x0, i % 2 === 0 ? y1 : y0 + 4]);
  return stroke(pts);
}

test("scratching over a word erases exactly that word's strokes", () => {
  const scratch = zigzag(90, 175, 88, 116, 8);
  const { hit } = g.findScratchTargets(scratch, [...word, faraway]);
  assert.deepEqual(hit, [0, 1, 2]);
});

test("a zig-zag on empty paper stays ink (e.g. a handwritten letter)", () => {
  const scratch = zigzag(600, 690, 600, 630, 8);
  const { metrics, hit } = g.findScratchTargets(scratch, [...word, faraway]);
  assert.ok(g.looksLikeScratch(metrics));
  assert.equal(hit, null);
});

test("a normal curve or loop is not a scratch", () => {
  const loop = stroke(arc(200, 200, 60, 60, 0, 0, Math.PI * 2.2));
  assert.equal(g.looksLikeScratch(g.scratchMetrics(loop)), false);
  const wave = stroke([[0, 0], [60, 30], [120, 0], [180, 30]]);
  assert.equal(g.looksLikeScratch(g.scratchMetrics(wave)), false);
});

test("shapeToStroke keeps stride and timing", () => {
  const s = stroke([[10, 100], [210, 103]]);
  const shape = g.recognizeShape(s);
  const out = g.shapeToStroke(shape, s);
  assert.equal(out.length % g.STRIDE, 0);
  assert.equal(out[3], s[3]);
  assert.equal(out[out.length - 1], s[s.length - 1]);
});
