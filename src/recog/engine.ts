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
  /** A fine-tuned model (the user's handwriting); `repo` then only supplies the dictionary. */
  vaultPath?: string;
  /** Where to fetch the fine-tuned model when the vault has no copy; cached per device under `cacheKey`. */
  url?: string;
  cacheKey?: string;
}

/** A copy in the vault wins (manual override); otherwise the release asset is downloaded once per device. */
export const USER_MODEL_PATH = "Smart Ink/cyr-medium-user.onnx";
/** Bump the tag and the cache key together when a retrained model is published. */
const USER_MODEL_TAG = "model-1";
export const USER_MODEL_URL = `https://github.com/cenoff/Smart-Notes/releases/download/${USER_MODEL_TAG}/cyr-medium-user.onnx`;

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
  {
    id: "cyr-medium-user",
    label: "Cyrillic medium: мой почерк",
    repo: "metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx",
    mb: 63,
    note: "дообучена на твоём почерке; скачивается с GitHub один раз",
    vaultPath: USER_MODEL_PATH,
    url: USER_MODEL_URL,
    cacheKey: `cyr-medium-user-${USER_MODEL_TAG}.onnx`,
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

  constructor(
    private readonly log: Write,
    /** Reads a file from the vault (for models that are not downloaded). */
    private readonly readVault: (path: string) => Promise<ArrayBuffer | null> = async () => null,
  ) {}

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
    let onnx: ArrayBuffer;
    const local = spec.vaultPath ? await this.readVault(spec.vaultPath) : null;
    if (spec.vaultPath && local) {
      this.log(`model from the vault: ${spec.vaultPath} (${(local.byteLength / 1e6).toFixed(1)} MB)`);
      onnx = local;
    } else if (spec.url && spec.cacheKey) {
      onnx = await download(spec.cacheKey, spec.url, this.log);
    } else {
      onnx = await download(`${spec.id}.onnx`, `${base}/inference.onnx`, this.log);
    }
    // The tuned model keeps the base model's dictionary, so it shares its cached copy.
    const yml = await download(`${spec.vaultPath ? "cyr-medium" : spec.id}.yml`, `${base}/inference.yml`, this.log);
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
