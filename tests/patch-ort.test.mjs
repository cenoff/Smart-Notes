import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { patchOrt } from "../scripts/patch-ort.mjs";

test("patchOrt rewrites the single 4 GB shared-memory allocation in the real bundle", () => {
  const src = readFileSync("node_modules/onnxruntime-web/dist/ort.wasm.bundle.min.mjs", "utf8");
  const out = patchOrt(src);
  assert.ok(out.includes("globalThis.__inkSharedMemory(256)"));
  assert.ok(!out.includes("initial:256,maximum:65536,shared:!0"));
});

test("patchOrt fails loudly if onnxruntime-web changes shape", () => {
  assert.throws(() => patchOrt("nothing to patch"), /onnxruntime-web changed/);
});

test("the helper steps the maximum down until a memory is accepted", () => {
  const helperOnly = patchOrt("x=new WebAssembly.Memory({initial:256,maximum:65536,shared:!0})").split("x=")[0];
  const attempts = [];
  const realMemory = globalThis.WebAssembly.Memory;
  globalThis.WebAssembly.Memory = function (d) {
    attempts.push(d.maximum);
    if (d.maximum > 16384) throw new RangeError("too big");
    return { maximum: d.maximum };
  };
  try {
    new Function(helperOnly)();
    const mem = globalThis.__inkSharedMemory(256);
    assert.deepEqual(attempts, [65536, 32768, 16384]);
    assert.equal(mem.maximum, 16384);
    assert.equal(globalThis.__inkWasmMaxPages, 16384);
  } finally {
    globalThis.WebAssembly.Memory = realMemory;
  }
});
