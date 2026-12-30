/**
 * The recommended models: current ones whose chat template has tool calls and
 * whose architecture the pinned engine supports, for machines from 8 to 128 GB.
 * ggml-org repositories come first, since their draft heads and projectors lie
 * where the engine finds them.
 */
export interface TestedModel {
  repo: string
  /** Best first, as the engine writes them (without a prefix such as `UD-`). */
  quants: string[]
  /** One factual sentence from the model's own description. */
  description: string
  /**
   * `run`: loaded on the pinned engine and called a tool with it.
   * `metadata`: chosen from its files and description only; nobody at ADF has run it.
   */
  verified: 'run' | 'metadata'
}

export const TESTED_MODELS: TestedModel[] = [
  {
    repo: 'LiquidAI/LFM2.5-1.2B-Instruct-GGUF',
    quants: ['Q8_0', 'Q6_K', 'Q4_K_M'],
    description: 'Text model with 1.2B parameters.',
    // Q4_K_M, on a CPU.
    verified: 'run',
  },
  {
    repo: 'openbmb/MiniCPM5-2B-GGUF',
    quants: ['Q8_0', 'Q4_K_M'],
    description: 'Text model with 2.5B parameters.',
    verified: 'metadata',
  },
  {
    repo: 'unsloth/Qwen3.5-4B-GGUF',
    quants: ['Q8_0', 'Q6_K', 'Q5_K_M', 'Q4_K_M'],
    description: 'Text and image model with 4B parameters.',
    verified: 'metadata',
  },
  {
    repo: 'unsloth/Qwen3.5-9B-GGUF',
    quants: ['Q8_0', 'Q6_K', 'Q5_K_M', 'Q4_K_M'],
    description: 'Text and image model with 9B parameters.',
    verified: 'metadata',
  },
  {
    repo: 'ggml-org/gemma-4-12B-it-GGUF',
    quants: ['Q8_0', 'Q4_0'],
    description: 'Text, image and audio model with 12B parameters.',
    verified: 'metadata',
  },
  {
    repo: 'LiquidAI/LFM2.5-24B-A2B-GGUF',
    quants: ['Q8_0', 'Q6_K', 'Q5_K_M', 'Q4_K_M', 'Q4_0'],
    description: 'Mixture-of-experts text model with 24B parameters, 2B active.',
    verified: 'metadata',
  },
  {
    repo: 'ggml-org/gemma-4-26B-A4B-it-GGUF',
    quants: ['Q8_0', 'Q4_0'],
    description: 'Mixture-of-experts text and image model with 25B parameters, 4B active.',
    verified: 'metadata',
  },
  {
    repo: 'unsloth/Muse-Glimmer-1.5-30B-GGUF',
    quants: ['Q8_0', 'Q6_K_XL', 'Q5_K_XL', 'Q5_K_M', 'Q4_K_XL'],
    description: 'Text and image model with 30B parameters, made for agents and code.',
    verified: 'metadata',
  },
  {
    repo: 'ggml-org/Qwen3.8-27B-GGUF',
    quants: ['Q8_0', 'Q4_K_M'],
    description: 'Text and image model with 27B parameters.',
    verified: 'metadata',
  },
  {
    repo: 'ggml-org/Qwen4-35B-A3B-GGUF',
    quants: ['Q8_0', 'Q4_K_M'],
    description: 'Mixture-of-experts text and image model with 35B parameters, 3B active, and a table that stays on disk.',
    verified: 'metadata',
  },
  {
    repo: 'unsloth/NemoChonk-Nano-95B-A7B-Preview-GGUF',
    quants: ['Q8_K_XL', 'Q4_K_XL', 'Q3_K_XL', 'IQ3_XXS'],
    description: 'Mixture-of-experts text and image model with 95B parameters, 7B active.',
    verified: 'metadata',
  },
  {
    repo: 'unsloth/Qwen3.8-Flash-Next-GGUF',
    quants: ['Q4_K_XL', 'IQ4_XS', 'Q3_K_XL', 'IQ3_XXS'],
    description: 'Mixture-of-experts text and image model with 125B parameters, 6B active, and a table that stays on disk.',
    verified: 'metadata',
  },
]
