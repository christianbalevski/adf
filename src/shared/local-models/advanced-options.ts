/** Which llama-server options the owner can set for a model: the daemon checks them, the clients suggest them. */

type Check = (value: string) => boolean

const number = (min: number, max: number, integer: boolean): Check => (value) => {
  const n = Number(value)
  return /^-?\d*\.?\d+$/.test(value) && Number.isFinite(n) && n >= min && n <= max && (!integer || Number.isInteger(n))
}
const int = (min: number, max = 2 ** 31 - 1): Check => number(min, max, true)
const float = (min: number, max: number): Check => number(min, max, false)
const oneOf = (...values: string[]): Check => (value) => values.includes(value)
const flag = oneOf('true', 'false')
const list = (item: Check): Check => (value) => value.split(',').every(item)
const text = (pattern: RegExp): Check => (value) => pattern.test(value)
const jsonObject: Check = (value) => {
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}
const kvTypes = oneOf('f32', 'f16', 'bf16', 'q8_0', 'q4_0', 'q4_1', 'iq4_nl', 'q5_0', 'q5_1')

/**
 * The `advanced` options ADF accepts, by their long name in the pinned build's
 * README. An allowlist, because the engine refuses its whole preset file over
 * one unknown name, and because a new build can add options that open ports,
 * run tools or read files. Options with a path, a URL, an address or a key as
 * their value are left out on purpose; so are the ones ADF sets (MANAGED).
 */
export const ADVANCED_OPTIONS: Readonly<Record<string, Check>> = {
  // CPU
  'threads': int(-1, 1024), 'threads-batch': int(-1, 1024), 'cpu-range': text(/^\d+-\d+$/), 'cpu-range-batch': text(/^\d+-\d+$/),
  'cpu-strict': oneOf('0', '1'), 'prio': int(-1, 3), 'prio-batch': int(0, 3), 'poll': int(0, 100), 'poll-batch': oneOf('0', '1'),
  'numa': oneOf('distribute', 'isolate', 'numactl'),
  // Memory and placement
  'batch-size': int(1, 65536), 'ubatch-size': int(1, 65536), 'swa-full': flag, 'flash-attn': oneOf('on', 'off', 'auto'),
  'kv-offload': flag, 'repack': flag, 'no-host': flag, 'op-offload': flag, 'load-mode': oneOf('auto', 'none', 'mmap', 'mlock', 'mmap+mlock', 'dio'),
  'lazy-mode': oneOf('on', 'auto', 'off'), 'override-tensor': text(/^[^=]+=[\w.]+(,[^=]+=[\w.]+)*$/), 'cpu-moe': flag, 'n-cpu-moe': int(0, 1000),
  'moe-cache-mib': int(0), 'moe-cache-cpu-share': float(0, 1), 'moe-cache-fit': flag, 'n-cpu-ffn': int(0, 1000),
  'split-mode': oneOf('none', 'layer', 'row', 'tensor'), 'tensor-split': list(float(0, 1e6)), 'main-gpu': int(0, 64),
  'fit': oneOf('on', 'off'), 'fit-target': list(int(0)), 'fit-ctx': int(256), 'cache-ram': int(-1), 'check-tensors': flag,
  'ctx-checkpoints': int(0, 10000), 'checkpoint-min-step': int(0), 'kv-unified': flag, 'cache-idle-slots': flag,
  'cache-prompt': flag, 'cache-reuse': int(0), 'context-shift': flag, 'warmup': flag, 'cont-batching': flag, 'slot-prompt-similarity': float(0, 1),
  // Context extension
  'rope-scaling': oneOf('none', 'linear', 'yarn'), 'rope-scale': float(0, 1000), 'rope-freq-base': float(0, 1e9), 'rope-freq-scale': float(0, 1000),
  'yarn-orig-ctx': int(0), 'yarn-ext-factor': float(-1, 1000), 'yarn-attn-factor': float(-1, 1000), 'yarn-beta-slow': float(-1, 1000), 'yarn-beta-fast': float(-1, 1000),
  'override-kv': text(/^[\w.-]+=(int|float|bool|str):[^,]*(,[\w.-]+=(int|float|bool|str):[^,]*)*$/),
  // Sampling
  'seed': int(-1, 2 ** 32 - 1), 'temp': float(0, 100), 'top-k': int(0), 'top-p': float(0, 1), 'min-p': float(0, 1), 'top-n-sigma': float(-1, 100),
  'xtc-probability': float(0, 1), 'xtc-threshold': float(0, 1), 'typical-p': float(0, 1), 'repeat-last-n': int(0), 'repeat-penalty': float(0.01, 100),
  'presence-penalty': float(-100, 100), 'frequency-penalty': float(-100, 100), 'dry-multiplier': float(0, 100), 'dry-base': float(0, 100),
  'dry-allowed-length': int(0), 'dry-penalty-last-n': int(0), 'adaptive-target': float(-1, 1), 'adaptive-decay': float(0, 0.99),
  'dynatemp-range': float(0, 100), 'dynatemp-exp': float(0, 100), 'mirostat': oneOf('0', '1', '2'), 'mirostat-lr': float(0, 100), 'mirostat-ent': float(0, 100),
  'sampler-seq': text(/^[a-z]+$/), 'backend-sampling': flag, 'n-predict': int(-1), 'keep': int(-1),
  // Chat
  'jinja': flag, 'prompt-hints': oneOf('on', 'off'), 'reasoning': oneOf('on', 'off', 'auto'), 'reasoning-format': oneOf('auto', 'none', 'deepseek', 'deepseek-legacy'),
  'reasoning-effort': text(/^[a-z]+$/), 'reasoning-budget': int(-1), 'reasoning-budget-message': text(/./), 'reasoning-preserve': flag,
  'chat-template': text(/^[\w.-]+$/), 'chat-template-kwargs': jsonObject, 'skip-chat-parsing': flag, 'prefill-assistant': flag, 'chat-input-special': flag,
  // Images
  'mmproj-offload': flag, 'image-min-tokens': int(1), 'image-max-tokens': int(1), 'mtmd-batch-max-tokens': int(1),
  // Speculative decoding. The type of a draft head on disk is ADF's; `draft-mtp` is for a head inside the model's own file.
  'spec-type': list(oneOf('draft-mtp', 'ngram-simple', 'ngram-map-k', 'ngram-map-k4v', 'ngram-mod', 'ngram-cache')),
  'spec-draft-n-max': int(1, 1024), 'spec-draft-n-min': int(0, 1024), 'spec-draft-n-ubatch': int(0, 65536), 'spec-draft-p-split': float(0, 1), 'spec-draft-p-min': float(0, 1),
  'spec-draft-sampling': oneOf('greedy', 'probabilistic'), 'spec-draft-backend-sampling': flag, 'spec-draft-ngl': (v) => v === 'auto' || v === 'all' || int(0, 1000)(v),
  'spec-draft-type-k': kvTypes, 'spec-draft-type-v': kvTypes, 'spec-draft-threads': int(-1, 1024), 'spec-draft-threads-batch': int(-1, 1024),
  'spec-ngram-mod-n-min': int(0, 1024), 'spec-ngram-mod-n-max': int(1, 1024), 'spec-ngram-mod-n-match': int(1, 1024),
  'spec-ngram-simple-size-n': int(1, 1024), 'spec-ngram-simple-size-m': int(1, 1024), 'spec-ngram-simple-min-hits': int(1, 1024),
  'spec-ngram-map-k-size-n': int(1, 1024), 'spec-ngram-map-k-size-m': int(1, 1024), 'spec-ngram-map-k-min-hits': int(1, 1024),
  'spec-ngram-map-k4v-size-n': int(1, 1024), 'spec-ngram-map-k4v-size-m': int(1, 1024), 'spec-ngram-map-k4v-min-hits': int(1, 1024),
}

/** The options most often set, which the clients show as empty fields. */
export const COMMON_OPTIONS: readonly { key: string; tip: string }[] = [
  { key: 'temp', tip: 'Randomness of the answer. The temperature of an agent comes first.' },
  { key: 'top-k', tip: 'Chooses from the k most likely tokens. 0 turns it off.' },
  { key: 'top-p', tip: 'Chooses from the most likely tokens that together reach this probability. 1 turns it off. The top-p of an agent comes first.' },
  { key: 'min-p', tip: 'Leaves out tokens below this share of the most likely one. 0 turns it off.' },
  { key: 'repeat-penalty', tip: 'Makes repeated tokens less likely. 1 turns it off.' },
  { key: 'reasoning-budget', tip: 'Tokens the model may think for. -1 is no limit, 0 ends thinking at once.' },
  { key: 'batch-size', tip: 'Tokens of a prompt the engine takes at a time.' },
  { key: 'ubatch-size', tip: 'Tokens computed at a time. More can read prompts faster and uses more memory.' },
  { key: 'threads', tip: 'CPU threads. -1 lets the engine choose.' },
  { key: 'spec-draft-n-max', tip: 'Most tokens drafted at a time with speculative decoding.' },
]

/** The documentation of the options in one engine build. */
export function optionDocsUrl(engineVersion: string): string {
  return `https://github.com/ggml-org/llama.cpp/blob/${/^b\d+$/.test(engineVersion) ? engineVersion : 'master'}/tools/server/README.md`
}
