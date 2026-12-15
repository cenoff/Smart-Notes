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

test("a square left slightly open and with overshoot still snaps to a square", () => {
  const s = stroke([[100, 100], [300, 98], [304, 302], [98, 300], [101, 140]], { jitter: 2.5 });
  const shape = g.recognizeShape(s);
  assert.equal(shape?.kind, "rect", g.analyzeShape(s).report);
  const xs = shape.pts.filter((_, i) => i % 2 === 0);
  const ys = shape.pts.filter((_, i) => i % 2 === 1);
  assert.ok(Math.abs(Math.max(...xs) - Math.min(...xs) - (Math.max(...ys) - Math.min(...ys))) < 1, "perfect square");
});

test("a sloppy rectangle with rounded corners snaps to a rect", () => {
  const rounded = [[110, 100], [290, 100], [300, 110], [300, 190], [290, 200], [110, 200], [100, 190], [100, 110], [110, 100]];
  const s = stroke(rounded, { jitter: 3 });
  assert.equal(g.recognizeShape(s)?.kind, "rect", g.analyzeShape(s).report);
});

test("a circle drawn with a visible gap still snaps to a circle", () => {
  const s = stroke(arc(200, 200, 80, 80, 0, 0.3, Math.PI * 2 - 0.5), { jitter: 2.5 });
  assert.equal(g.recognizeShape(s)?.kind, "circle", g.analyzeShape(s).report);
});

test("a wobbly triangle with overshoot snaps to a triangle", () => {
  const s = stroke([[200, 100], [330, 290], [70, 280], [196, 96], [210, 118]], { jitter: 2.5 });
  assert.equal(g.recognizeShape(s)?.kind, "triangle", g.analyzeShape(s).report);
});

test("a circle is never mistaken for a rectangle and a square never for an ellipse", () => {
  for (let i = 0; i < 20; i++) {
    const c = g.recognizeShape(stroke(arc(300, 300, 70 + i, 70 + i, 0, 0, Math.PI * 2.08), { jitter: 2.5 }));
    assert.ok(c && (c.kind === "circle" || c.kind === "ellipse"), `circle ${i} -> ${c?.kind}`);
    const q = g.recognizeShape(stroke([[100, 100], [220 + i, 98], [222 + i, 220 + i], [98, 222 + i], [101, 99]], { jitter: 2.5 }));
    assert.equal(q?.kind, "rect", `square ${i} -> ${q?.kind}`);
  }
});

/** Closed polygon starting mid-edge, then a curled pen tip at the end (what the iPad log showed). */
function withHook(corners, hook) {
  const [start, ...rest] = corners;
  const mid = [(start[0] + rest[0][0]) / 2, (start[1] + rest[0][1]) / 2];
  const path = [mid, ...rest, start, mid];
  return stroke([...path, ...hook], { jitter: 3.5 });
}

test("triangle with a curled pen tip is still a triangle, not a quad", () => {
  const tri = [[300, 100], [480, 380], [120, 390]];
  const s = withHook(tri, [[318, 134], [330, 150], [324, 170]]);
  const r = g.analyzeShape(s);
  assert.equal(r.shape?.kind, "triangle", r.report);
});

test("big wobbly square with a curled pen tip snaps to a square", () => {
  const sq = [[100, 100], [420, 108], [410, 430], [96, 420]];
  const s = withHook(sq, [[110, 108], [128, 112], [132, 132]]);
  const r = g.analyzeShape(s);
  assert.equal(r.shape?.kind, "rect", r.report);
});

test("a skewed square (corners 80/100 degrees) still becomes a rect", () => {
  const skew = [[100, 100], [380, 100], [410, 340], [130, 340]];
  const r = g.analyzeShape(stroke([...skew, skew[0]], { jitter: 4 }));
  assert.equal(r.shape?.kind, "rect", r.report);
});

test("rectangles of different proportions all snap", () => {
  for (const [w, h] of [[300, 120], [140, 360], [220, 200], [500, 260]]) {
    const pts = [[100, 100], [100 + w, 103], [98 + w, 100 + h], [102, 98 + h], [101, 99]];
    const r = g.analyzeShape(stroke(pts, { jitter: 3 }));
    assert.equal(r.shape?.kind, "rect", `${w}x${h}: ${r.report}`);
  }
});

test("HoldDetector fires after the pen rests and not while it moves", async () => {
  let fired = 0;
  const hold = new g.HoldDetector(() => fired++);
  hold.move(0, 0);
  hold.move(40, 0);
  hold.move(80, 0);
  await new Promise((r) => setTimeout(r, g.HOLD_MS / 2));
  hold.move(81, 1); // within jitter: does not re-arm the timer
  await new Promise((r) => setTimeout(r, g.HOLD_MS / 2 + 60));
  assert.equal(fired, 1);
  hold.move(200, 200);
  hold.stop();
  await new Promise((r) => setTimeout(r, g.HOLD_MS + 60));
  assert.equal(fired, 1, "stop() cancels a pending hold");
});

/** Hand-like polygon: bowed edges, jitter, random start corner, overshoot and a curled pen tip. */
function handPolygon(corners, { bow, hook, startAt }) {
  const pts = [];
  const order = [...corners.slice(startAt), ...corners.slice(0, startAt)];
  for (let e = 0; e < order.length; e++) {
    const [x0, y0] = order[e];
    const [x1, y1] = order[(e + 1) % order.length];
    const L = Math.hypot(x1 - x0, y1 - y0);
    const nx = -(y1 - y0) / L;
    const ny = (x1 - x0) / L;
    const b = bow * L * (rand() > 0 ? 1 : -1) * (0.5 + Math.abs(rand()));
    const steps = Math.round(L / 2);
    for (let k = 0; k < steps; k++) {
      const t = k / steps;
      const off = b * Math.sin(Math.PI * t);
      pts.push([x0 + (x1 - x0) * t + nx * off + rand() * 3.5, y0 + (y1 - y0) * t + ny * off + rand() * 3.5]);
    }
  }
  const [sx, sy] = order[0];
  pts.push([sx + 14, sy + 10]);
  if (hook) {
    const [ex, ey] = pts[pts.length - 1];
    pts.push([ex + 18, ey + 22], [ex + 10, ey + 44], [ex - 14, ey + 52]);
  }
  const out = [];
  pts.forEach(([x, y], i) => out.push(x, y, 0.5, i * 8));
  return out;
}

test("sloppy hand-drawn squares, rectangles and triangles snap to the right shape", () => {
  const shapes = {
    rect: [[[100, 100], [400, 100], [400, 400], [100, 400]], [[100, 100], [560, 100], [560, 330], [100, 330]], [[200, 100], [420, 160], [360, 380], [140, 320]]],
    triangle: [[[300, 100], [520, 420], [90, 430]], [[100, 400], [300, 110], [520, 380]]],
  };
  let checked = 0;
  for (const [kind, list] of Object.entries(shapes)) {
    for (const corners of list) {
      for (const hook of [false, true]) {
        for (let startAt = 0; startAt < corners.length; startAt++) {
          for (const bow of [0.04, 0.09]) {
            const r = g.analyzeShape(handPolygon(corners, { bow, hook, startAt }));
            assert.equal(r.shape?.kind, kind, `${kind} hook=${hook} start=${startAt} bow=${bow}: ${r.report}`);
            checked++;
          }
        }
      }
    }
  }
  assert.ok(checked >= 60);
});

test("dumpStroke is a compact, replayable point list", () => {
  const s = stroke([[0, 0], [300, 0], [300, 300]]);
  const dump = g.dumpStroke(s);
  const points = dump.split(" ").map((p) => p.split(",").map(Number));
  assert.ok(points.length >= 40 && points.length <= 70, `points=${points.length}`);
  assert.ok(points.every((p) => p.length === 2 && p.every(Number.isFinite)));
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

// One long cursive "word" drawn as a single stroke: a scratch over its middle covers well under half of it.
const cursive = stroke([[100, 120], [140, 100], [180, 130], [220, 100], [260, 130], [300, 100], [340, 130], [380, 100], [420, 125]]);

/** What a hand really does: vertical legs, stepping across the area, a few px apart. */
function sweep(x0, x1, y0, y1, step) {
  const pts = [];
  let down = true;
  for (let x = x0; x <= x1; x += step) {
    pts.push([x, down ? y0 : y1], [x + step / 2, down ? y1 : y0]);
    down = !down;
  }
  return stroke(pts, { jitter: 2 });
}

test("a dense scratch over part of a long single-stroke word still erases it", () => {
  const scratch = sweep(200, 290, 90, 140, 7);
  const { hit } = g.findScratchTargets(scratch, [cursive, faraway]);
  assert.deepEqual(hit, [0]);
});

test("LiveScratch erases while the pen is still down, long before pen-up", () => {
  const full = zigzag(90, 175, 88, 116, 12);
  const live = new g.LiveScratch();
  let firstHit = -1;
  const n = full.length / g.STRIDE;
  for (let i = 8; i <= n; i += 2) {
    const hit = live.update(full.slice(0, i * g.STRIDE), [...word, faraway], i * 20);
    if (hit && firstHit < 0) {
      firstHit = i;
      assert.deepEqual(hit, [0, 1, 2]);
    }
  }
  assert.ok(firstHit > 0, "never fired");
  assert.ok(firstHit < n * 0.7, `fired too late: ${firstHit}/${n}`);
  assert.equal(live.erasing, true);
});

test("LiveScratch stays quiet for ordinary strokes over existing ink", () => {
  const live = new g.LiveScratch();
  const wave = stroke([[90, 100], [130, 118], [170, 98], [210, 118]]);
  for (let i = 4; i <= wave.length / g.STRIDE; i += 2) {
    assert.equal(live.update(wave.slice(0, i * g.STRIDE), word, i * 20), null);
  }
  assert.equal(live.erasing, false);
});

// A cursive word with plenty of loops: lots of turns, drawn over earlier ink.
function cursiveWord(x0, y0, letters) {
  const pts = [[x0, y0]];
  let x = x0;
  for (let i = 0; i < letters; i++) {
    pts.push([x + 10, y0 - 22], [x + 16, y0 + 4], [x + 26, y0 - 20], [x + 32, y0 + 2]);
    x += 34;
  }
  return stroke(pts, { jitter: 1.5 });
}

test("writing letters across earlier ink is not a scratch (the false erase from the iPad log)", () => {
  const earlier = [cursiveWord(100, 120, 6), stroke([[110, 90], [112, 140]]), stroke([[180, 88], [178, 140]])];
  const next = cursiveWord(120, 124, 4);
  const { hit } = g.findScratchTargets(next, earlier);
  assert.equal(hit, null);
  const live = new g.LiveScratch();
  for (let i = 6; i <= next.length / g.STRIDE; i += 2) {
    assert.equal(live.update(next.slice(0, i * g.STRIDE), earlier, i * 20), null);
  }
});

test("a short zig-zag letter drawn over an earlier stroke does not erase it", () => {
  const earlier = [stroke([[100, 100], [160, 100]])];
  const letter = stroke([[100, 90], [112, 125], [124, 90], [136, 125], [148, 90], [160, 125]]); // like "ш"
  assert.equal(g.findScratchTargets(letter, earlier).hit, null);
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
