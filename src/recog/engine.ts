import { REC_HEIGHT, decodeCtc, parseCharacterDict, toModelInput, type Decoded } from "./ctc";
import type { LineImage } from "./render";
import { download } from "./store";

const ORT_VERSION = "1.31.1";
const ORT_WASM_URL = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort-wasm-simd-threaded.wasm`;

export interface ModelSpec {
  id: string;
  label: string;
  repo: string;
  mb: number;
  note: string;
}

export const MODELS: readonly ModelSpec[] = [
  {
    id: "cyr-medium",
    label: "Cyrillic medium",
    repo: "metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx",
    mb: 63,
    note: "ru + латиница (немецкий без ß)",
  },
  {
    id: "cyr-small",
    label: "Cyrillic small",
    repo: "metrika-labs/PP-OCRv6_small_rec_cyrillic_onnx",
    mb: 13,
    note: "то же, но легче и быстрее",
  },
  {
    id: "multi-medium",
    label: "Multilingual medium",
    repo: "PaddlePaddle/PP-OCRv6_medium_rec_onnx",
    mb: 77,
    note: "50 языков, немецкий с ß, без кириллицы",
  },
];

type Ort = typeof import("onnxruntime-web/wasm");
type Write = (line: string) => void;

/** The runtime lives on globalThis so a plugin reload reuses it: a second copy cannot get its memory. */
const SHARED_KEY = "__smartInkOrt";
interface SharedOrt {
  version: string;
  ort: Ort;
}

/** Safari puts the message outside the stack, and the runtime sometimes throws bare numbers or strings. */
export function describeError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}${err.stack ? `\n${err.stack}` : ""}`;
  return `${typeof err}: ${String(err)}`;
}

export interface LineResult extends Decoded {
  ms: number;
}

/** Loads onnxruntime-web (WASM, single thread) and one recogniser at a time. */
export class Recognizer {
  private ort: Ort | null = null;
  private session: { id: string; run: Awaited<ReturnType<Ort["InferenceSession"]["create"]>>; dict: string[] } | null = null;

  constructor(private readonly log: Write) {}

  private async loadOrt(): Promise<Ort> {
    if (this.ort) return this.ort;
    const shared = (globalThis as Record<string, unknown>)[SHARED_KEY] as SharedOrt | undefined;
    if (shared?.version === ORT_VERSION) {
      this.log("ORT reused from the previous plugin load (same WebView)");
      this.ort = shared.ort;
      return shared.ort;
    }
    const t0 = performance.now();
    const ort = await import("onnxruntime-web/wasm");
    this.log(`ORT js loaded in ${Math.round(performance.now() - t0)} ms (v${ORT_VERSION})`);
    const wasm = await download(`ort-wasm-${ORT_VERSION}`, ORT_WASM_URL, this.log);
    const g = globalThis as { SharedArrayBuffer?: unknown; __inkWasmMaxPages?: number };
    this.log(
      `wasm env: crossOriginIsolated=${String(globalThis.crossOriginIsolated)} ` +
        `SharedArrayBuffer=${typeof g.SharedArrayBuffer} deviceMemory=${String((navigator as { deviceMemory?: number }).deviceMemory)}`,
    );
    ort.env.logLevel = "error";
    ort.env.wasm.wasmBinary = new Uint8Array(wasm);
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    (globalThis as Record<string, unknown>)[SHARED_KEY] = { version: ORT_VERSION, ort } satisfies SharedOrt;
    this.ort = ort;
    return ort;
  }

  async use(spec: ModelSpec): Promise<void> {
    if (this.session?.id === spec.id) return;
    await this.release();
    const ort = await this.loadOrt();
    const base = `https://huggingface.co/${spec.repo}/resolve/main`;
    const onnx = await download(`${spec.id}.onnx`, `${base}/inference.onnx`, this.log);
    const yml = await download(`${spec.id}.yml`, `${base}/inference.yml`, this.log);
    const dict = parseCharacterDict(new TextDecoder().decode(yml));
    const t0 = performance.now();
    const run = await ort.InferenceSession.create(new Uint8Array(onnx), {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    });
    this.session = { id: spec.id, run, dict };
    this.log(`wasm shared memory max=${String((globalThis as { __inkWasmMaxPages?: number }).__inkWasmMaxPages)} pages`);
    this.log(`session ${spec.id} ready in ${Math.round(performance.now() - t0)} ms (dict=${dict.length}, input=${run.inputNames[0]})`);
  }

  async recognize(line: LineImage): Promise<LineResult> {
    const s = this.session;
    const ort = this.ort;
    if (!s || !ort) throw new Error("no model loaded");
    const t0 = performance.now();
    const input = toModelInput(line.gray, line.width);
    const tensor = new ort.Tensor("float32", input.data, [1, 3, REC_HEIGHT, input.width]);
    const out = await s.run.run({ [s.run.inputNames[0]!]: tensor });
    const result = out[s.run.outputNames[0]!]!;
    const [, steps, classes] = result.dims as [number, number, number];
    // Classes are blank + dictionary + (usually) a trailing space; anything else means a parse slip.
    if (classes !== s.dict.length + 2 && classes !== s.dict.length + 1) {
      this.log(`WARNING ${s.id}: model has ${classes} classes but dictionary has ${s.dict.length} entries`);
    }
    const decoded = decodeCtc(result.data as Float32Array, steps, classes, s.dict);
    return { ...decoded, ms: performance.now() - t0 };
  }

  async release(): Promise<void> {
    await this.session?.run.release();
    this.session = null;
  }
}
