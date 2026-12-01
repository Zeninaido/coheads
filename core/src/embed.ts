// Meaning vectors for the memory search (SC-37): a small multilingual model run on this computer, nothing sent out.
//
// The model (multilingual-e5-small, quantized, ~120MB) is downloaded once into <data>/models on first use; until it is
// there, the memory search falls back to word overlap and says so. It runs on onnxruntime's WebAssembly build, so the
// extension ships no native binaries (Mac and Windows alike). Tests set their own embedder with setEmbedder().
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { moduleDir } from './paths';

export interface Embedder {
  id: string;
  /** Similarity at or above which a document is taken to be about the same thing as a decision. */
  sameTopic: number;
  /** The same, once the project's average is taken away from both (used when the project has enough in it, #72). */
  sameTopicCentered: number;
  embed(texts: string[], kind: 'query' | 'passage'): Promise<Float32Array[]>;
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? s / Math.sqrt(na * nb) : 0;
}

const MODEL = 'Xenova/multilingual-e5-small';
const FILES = ['onnx/model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json'];
const MAX_TOKENS = 512;

let override: Embedder | null | undefined;
/** Tests (and SB_EMBED=off) choose the embedder; null means word overlap only. */
export function setEmbedder(e: Embedder | null | undefined) { override = e; local = undefined; }

let local: Promise<Embedder> | undefined;
let downloading: Promise<void> | undefined;

function modelDir(dataDir: string) { return join(dataDir, 'models', 'multilingual-e5-small'); }
const ready = (dir: string) => FILES.every(f => existsSync(join(dir, f)));

/** Fetch the model files once (to a temporary name, then renamed), in the background. */
function download(dir: string): Promise<void> {
  downloading ??= (async () => {
    for (const f of FILES) {
      const to = join(dir, f);
      if (existsSync(to)) continue;
      const r = await fetch(`https://huggingface.co/${MODEL}/resolve/main/${f}`);
      if (!r.ok) throw new Error(`model download failed: ${f} ${r.status}`);
      mkdirSync(join(to, '..'), { recursive: true });
      writeFileSync(to + '.part', Buffer.from(await r.arrayBuffer()));
      renameSync(to + '.part', to);
    }
  })().catch(e => { downloading = undefined; process.stderr.write(`[embed] ${(e as Error).message}\n`); });
  return downloading;
}

/** Where onnxruntime's .wasm sits: next to the bundle (server/assets) or in node_modules while developing. */
function wasmDir(): string {
  const here = moduleDir(import.meta);
  for (const d of [process.env.SB_ORT_WASM, join(here, 'assets'), join(here, '..', 'node_modules', 'onnxruntime-web', 'dist')]) {
    if (d && existsSync(join(d, 'ort-wasm-simd-threaded.wasm'))) return d;
  }
  throw new Error('onnxruntime wasm not found');
}

async function loadLocal(dir: string): Promise<Embedder> {
  const ort: any = await import('onnxruntime-web');
  const { Tokenizer } = await import('@huggingface/tokenizers');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = pathToFileURL(wasmDir() + '/').href;
  const read = (f: string) => readFileSync(join(dir, f));
  const tok = new Tokenizer(JSON.parse(read('tokenizer.json').toString()), JSON.parse(read('tokenizer_config.json').toString()));
  const session = await ort.InferenceSession.create(read('onnx/model_quantized.onnx'));
  const one = async (text: string) => {
    const ids: number[] = tok.encode(text).ids.slice(0, MAX_TOKENS);
    const n = ids.length;
    const t = (a: BigInt64Array) => new ort.Tensor('int64', a, [1, n]);
    const feeds: Record<string, unknown> = { input_ids: t(BigInt64Array.from(ids, BigInt)), attention_mask: t(new BigInt64Array(n).fill(1n)) };
    if (session.inputNames.includes('token_type_ids')) feeds.token_type_ids = t(new BigInt64Array(n));
    const out = (await session.run(feeds))[session.outputNames[0]];
    const d = out.dims[2];
    const v = new Float32Array(d);
    for (let i = 0; i < n; i++) for (let k = 0; k < d; k++) v[k] += out.data[i * d + k] / n; // mean pooling
    const norm = Math.hypot(...v) || 1;
    return v.map(x => x / norm);
  };
  return {
    id: 'e5-small-q8',
    sameTopic: 0.86,
    sameTopicCentered: 0.15, // eval/search/run_marks.ts (notes as jot writes them): 8 of 9 true marks, none wrong; 0.1 adds a wrong one on real notes (SC-43)
    embed: async (texts, kind) => {
      const out: Float32Array[] = [];
      for (const t of texts) out.push(await one(`${kind === 'query' ? 'query' : 'passage'}: ${t}`));
      return out;
    },
  };
}

/**
 * The embedder to use now, or null (word overlap only) while the model is not on this computer yet.
 * The first call starts the download; it never waits for it.
 */
export async function getEmbedder(dataDir: string): Promise<Embedder | null> {
  if (override !== undefined) return override;
  if (process.env.SB_EMBED === 'off') return null;
  const dir = modelDir(dataDir);
  if (!ready(dir)) { void download(dir); return null; }
  local ??= loadLocal(dir);
  try { return await local; } catch (e) { local = undefined; process.stderr.write(`[embed] ${(e as Error).message}\n`); return null; }
}
