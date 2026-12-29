/**
 * Model architectures llama.cpp b13663 runs as chat models: the names in its
 * src/llama-arch.cpp without those for embedding, speech, OCR, diffusion,
 * decisions and draft heads. Search leaves out all others. Update it together
 * with the pinned engine build.
 */
const NAMES = `
afmoe aion apertus arcee arctic arwkv7 baichuan bailingmoe bailingmoe2 bailingmoe3 beam bienenelfe1 bitnet bloom
chameleon chatglm clover_moe codeshell cogvlm cohere2 cohere2moe command-r dbrx deci deepseek deepseek2 deepseek32
deepseek4 deepseek41 domynedge dots1 dots3note ergo ernie4_5 ernie4_5-moe exaone exaone-moe exaone4 falcon falcon-h1
flint gemma gemma2 gemma3 gemma3n gemma4 glm-dsa glm4 glm4moe glm5-next gpt-oss gpt2 gptj gptneox granite granite_swa
granitehybrid granitemoe graniteswitch grok grovemoe hrm_text hunyuan-dense hunyuan-moe hunyuan_vl hy_v3 hy_v4
hy_v4_flash inkling2 inkling2_loop internlm2 jais jais2 jamba k2-horizon kimi-k3 kimi-k31 kimi-linear kolibri1 laguna
lfm2 lfm2moe lfm3 limite llama llama4 maincoder maion-coder mamba mamba2 maple mellum metis16 mimo2 minicpm minicpm3
minicpm5_moe minimax-01 minimax-m2 minimax-m3 mistral-large4 mistral3 mistral4 mpt muse-glimmer muse-spark nanbeige
nemochonk nemotron nemotron_h nemotron_h_moe olmo olmo2 olmoe openelm orion pangu-embedded phi2 phi3 phimoe plamo
plamo2 plamo3 plm quark qwen qwen2 qwen2moe qwen2vl qwen3 qwen35 qwen35moe qwen3moe qwen3next qwen3vl qwen3vlmoe
qwen4exp raon1 refact ricursive rwkv6 rwkv6qwen2 rwkv7 sensenova_u1 seed_oss smallthinker smollm3 spark2_5 stablelm
starcoder starcoder2 step35 talkie xing4_0 xverse zaya1
`
export const CHAT_ARCHITECTURES: ReadonlySet<string> = new Set(NAMES.split(/\s+/).filter(Boolean))

/** The others of that file, which stay hidden after an update to a newer engine too. */
const OTHER_NAMES = `
bert clef clef-omni clef2 cohere_asr_v2 deepseek2-ocr dream eurobert gemma-embedding gemma-embedding2 jina-bert-v2
jina-bert-v3 kokoro llada llada-moe llama-embed modern-bert moshi neo-bert nomic-bert nomic-bert-moe paddleocr
pockettts qwen3tts rnd1 t5 t5encoder tiny-voca vllm-decision2 wavtokenizer-dec zonos3
`
export const OTHER_ARCHITECTURES: ReadonlySet<string> = new Set(OTHER_NAMES.split(/\s+/).filter(Boolean))

/** What Hugging Face reports when it read a sidecar in place of the model. */
export const SIDECAR_ARCHITECTURES: ReadonlySet<string> = new Set(['clip', 'dflash', 'eagle3', 'gemma4-assistant'])
