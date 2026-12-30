---
type: guide
description: Run open-weight models on the server's own computer - install, download, memory, options, use from other apps, network traffic, troubleshooting
see_also: settings, creating-agents, memory-management
---

# Local Models

ADF can run open-weight models itself. The daemon installs llama.cpp's
`llama-server` (the **engine**), downloads models from Hugging Face and offers
them to agents as one built-in provider, **Local models**. It needs no account,
no API key and no other program.

The models run on the computer the daemon runs on. When Studio or the terminal
app is connected to a remote server, that is the remote server.

You can do everything in this guide in three places:

| Place | Where |
|-------|-------|
| Studio | **Settings › Local models** |
| Terminal app | `/models` |
| Command line | `adf models` (`adf models help` lists every command) |

The examples use the command line.

## Requirements

| Computer | Runs on |
|----------|---------|
| macOS, Apple silicon | The GPU, through Metal. GPU and CPU share the memory |
| Windows, x64 or ARM64 | A graphics card, through Vulkan, or the CPU |
| Linux, x64 or ARM64 | A graphics card, through Vulkan, or the CPU |

Macs with an Intel processor are not supported. The engine download is 18 to
31 MB.

Memory decides which models run. `adf models` shows how much of it models can
use: the memory of the graphics card, the part of a Mac's memory that Metal
allows, or on a CPU the RAM less a quarter (at least 4 GB). Every model in the
catalog has a label for this computer:

| Label | Meaning |
|-------|---------|
| fits | It runs on the GPU |
| slow | It runs, partly or completely on the CPU |
| too large | There is not enough memory |

The label is an estimate for a context of 32k tokens, or the model's own limit
when that is smaller. Some models, such as Qwen4-35B-A3B, have a lookup table that stays on
disk, so they need less memory than their files take.

An integrated GPU, such as Intel UHD or the graphics of an AMD processor, is
not used by default: a model runs there no faster than on the CPU. `Device`
set to GPU uses it.

## Your first model

```bash
adf models search                     # recommended models, with a label for this computer
adf models download Qwen3.5-9B        # installs the engine too, the first time
adf models use <agent> Qwen3.5-9B
```

`adf models search` without words lists a short set of recommended models.
The list is chosen from what their authors publish: the chat template has tool
calls, which agents need, and the engine supports the architecture. Only
LFM2.5-1.2B was also run with ADF. With words it searches Hugging Face for
GGUF models. `adf models show <repo>` lists the files of a repository.

A repository holds the same model in several sizes, the **quants**. `Q8_0` is
close to the original; `Q4_K_M` takes about half of that memory and loses some
quality. A download without a quant takes the recommended one: the largest that
fits, up to 8 bits. To choose another, write `owner/repo:quant`.

The daemon does the download. `Ctrl+C` stops the progress line, and the download goes on.
`adf models pause <model>` stops it and `adf models download <model>` continues
it. A download that was cut off continues from where it was. In a script,
`adf models download` returns at once; `--wait` waits for the end.

A model loads by itself when an agent sends a request to it. `adf models load`
loads it ahead of time. In Studio and in the terminal app, the model picker of
an agent lists the installed models under **Local models**.

The built-in provider cannot be removed. It counts as a provider that is set up
once a model is installed. `adf models settings enabled=off` turns local models off.

### Models that need a licence

Some repositories are gated. Accept the licence on the model's page at
huggingface.co, create a token there with read access, and store it:

```bash
adf models token          # asks for it without showing it
```

The token goes to the daemon's secret store, and is sent to huggingface.co only.

## Files

Everything is in `local-models` in the daemon's
[user data folder](../daemon/operations.md):

| Path | Content |
|------|---------|
| `models/` | Downloaded models, in the layout of the Hugging Face cache |
| `engine/<version>/` | The engine |
| `models.ini` | The options, as the engine reads them. ADF writes this file again on every change |
| `engine-key` | The key of the engine's server |

To store downloads somewhere else, for example on another disk:

```bash
adf models settings modelsDir=/Volumes/models
```

The models already downloaded stay in the old folder, and ADF no longer lists
them. Move the content of the old folder to the new one to keep them. An empty value
(`modelsDir=`) is the default folder again.

An `.adf` file holds the provider and the model's id, never the model. On another computer the
agent needs the same model there, or another one.

### Use the models of LM Studio

ADF finds LM Studio's models folder and offers it: `adf models` prints the
command, Studio and the terminal app have a button or key. By hand:

```bash
adf models folders add ~/.lmstudio/models
```

ADF reads GGUF files in added folders where they are. It never changes or
deletes them, so LM Studio can go on using them. To delete one, show it in its folder
from the model's menu in Studio. If you uninstall LM Studio,
keep this folder. MLX models in it are not listed.

A model from a folder has its path in the folder as id. A vision
projector (`mmproj…`) or draft head (`mtp-…`) in the same folder is used with it. A
split model needs all its parts there.

## Settings

These apply to all models. Change them with `adf models settings key=value`, or
in Settings › Local models › Settings.

| Setting | Default | Meaning |
|---------|---------|---------|
| `enabled` | on | Off stops the engine, and agents cannot use local models |
| `modelsDir` | `models/` (above) | Where downloads are stored |
| `device` | `auto` | `auto`: the GPU when there is one with its own memory or an Apple one, else the CPU. `gpu`: an integrated GPU too. `cpu`: the CPU only |
| `parallel` | 1 | Requests a model runs at the same time |
| `maxLoaded` | 1 | Models in memory at the same time. When one more is needed, the one unused for longest leaves |
| `idleMinutes` | 30 | Minutes without a request before a model leaves memory. 0 is never |
| `memoryLimitGb` | auto | GB that all loaded models can take together. See [Memory limit](#memory-limit) |
| `port` | 11535 | Port of the engine's server. When it is in use, the engine takes a free one, and agents still find it |

A change that needs the engine to start again, or a model to load again, waits until the
running request has ended. `adf models` says so while it waits.

### Memory limit

```bash
adf models settings memoryLimitGb=64
adf models settings memoryLimitGb=auto     # no limit of your own
```

The limit covers all loaded models with their context, for every parallel request, and
their prompt cache. It can only lower what ADF uses by itself: on a Mac with 128 GB
that is about 96 GB.

- The fit labels, the recommended files and the automatic context follow the limit.
- Before a model loads, idle models leave memory until it fits. The one unused for longest leaves first, and those with **Keep loaded** last. When that does not free enough, none leaves.
- A model that answers a request stays. An agent that needs another model waits until it is done, and its chat says `Waiting for memory…`. `adf models load` does not wait: it says that the memory is in use.
- Agents that wait get their turn in order. An agent that asks later waits too, also when its model is in memory.
- A model that needs more than the limit by itself does not load. Choose a smaller context or quant.

The engine has no limit of its own, so ADF estimates what a model needs before it loads.
On macOS and Linux it then reads what the engine's processes take and counts the larger number.
`adf models` shows the memory in use. In Studio, a ring in the status bar shows it while
the open agent uses a local model: hover or click for each model, the limit and the whole
system. The ring is amber when the models take more than the limit, or the system is short of memory.

The following is not covered:

- A model that another app loads through the engine's server. It counts once it is loaded.
- A prompt cache without a bound (`--set cache-ram=-1`).

### Options of one model

```bash
adf models options <model>                                 # show
adf models options <model> --context 64k --kv-cache q8_0
adf models options <model> --context auto                  # automatic again
adf models options <model> --reset                         # everything automatic
```

| Option | Automatic |
|--------|-----------|
| Context (`--context`) | 64k tokens when that fits the memory, else 32k. Less when the model's own limit is smaller |
| KV cache (`--kv-cache`) | `f16` |
| Speculative decoding (`--speculative`) | On with a draft head in its own file, off with one inside the model ([Speculative decoding](#speculative-decoding)) |
| GPU layers (`--gpu-layers`) | The engine puts as many on the GPU as free memory allows |
| Vision (`--vision`) | On when the model has a vision projector |
| Keep loaded (`--keep-loaded`) | Off: the idle time applies |

`--set name=value` sets another `llama-server` option by its long name, for
example `--set temp=0.6` or `--set top-k=20`; `--unset name` removes it. ADF
accepts options about memory, sampling, chat and speculative decoding. It refuses those with
a setting of their own and those that take a path, an address or a key. The names are
in llama.cpp's [server documentation](https://github.com/ggml-org/llama.cpp/tree/master/tools/server).
In Studio they are in **Options › Advanced**: the common ones are fields, where empty
is the engine's default, and **Add** sets any other. A temperature or top-p in the
agent's own configuration is used before that of the model.

A loaded model loads again with its new options on the next request.

## Context

The context is everything one request holds: the agent's instructions, its tool
definitions, the conversation and the answer. A larger context takes more memory, also
while it is empty.

An agent needs more of it than a chat window. The instructions and tool
definitions of a new agent take about 12,000 to 14,000 tokens in every request, and tool
results such as files and web pages are long. 32k is the practical minimum. To
work with less, turn off tools the agent does not need
([Tools](tools.md#enabling-and-disabling-tools)).

ADF compacts a loop before its context is full, without a threshold of your
own at about three quarters of it. With a small context it does so more often
([Memory Management](memory-management.md)). `/context` in the terminal app
shows what fills the context of a loop.

When a model does not fit with 32k, set the KV cache to `q8_0`, or take a
smaller quant.

## KV cache

The KV cache is the part of memory that holds the context. Its type sets the
precision:

| Type | Memory | Effect |
|------|--------|--------|
| `f16` | 100% | The default |
| `q8_0` | about 53% | Little difference in most models |
| `q4_0` | about 28% | Answers can get worse |

The engine keeps the last contexts, so the next turn of a conversation reads
only what is new. Finished prompts can also stay in RAM: up to a sixteenth of it, from 256 MB
to 8 GB. `--set cache-ram=<MiB>` changes this for a model, and 0 turns it off.

## Speculative decoding

A small draft head proposes the next tokens and the model checks them together.
The answer is the same. It is often written faster, and on some computers slower. A draft head belongs to its model:
when a repository has one, ADF downloads it with the model and uses it.
`adf models show <repo>` says so.

`adf models benchmark <model>` measures the speed, and with a draft head also the speed
without it. When it is slower on your computer, turn it off with `--speculative off`.

Some models have the draft head inside their own file. Once such a model is on the
computer, **Speculative decoding** in its options shows **Automatic (off)**. Turn it on
there or with `--speculative on`, and run the benchmark. It is off by default because the
engine can stop or hang with the built-in head of some models, among them Qwen4 with
`parallel` above 1. If that happens, turn it off, or set `parallel` to 1 or
`--set spec-draft-n-max=1`.

A model without a draft head shows **No draft head**. It can draft from the text it already has, which
helps when it repeats long parts, such as code: `--set spec-type=ngram-mod`.

## Several agents

With the defaults, one request runs at a time and the others wait. Two settings change this:

- `parallel=2` lets one model answer two requests at the same time. Each request
  has its complete context, so the KV cache takes twice the memory.
  The model does not need to be downloaded again.
- `maxLoaded=2` keeps two models in memory. With a GPU, the engine still
  unloads a model when less than 1 GB would stay free.

`memoryLimitGb` covers both: more parallel requests or models leave less for the
context ([Memory limit](#memory-limit)).

Agents that share a computer work best on the same model: with
`maxLoaded` at 1, two agents on two models load their model again at every change of
turn.

## Use the models in other apps

While it runs, the engine has an OpenAI-compatible API on the daemon's computer. It listens
on 127.0.0.1 only and asks for a key.

```bash
adf models engine start
adf models engine key       # prints the address and the key
```

Enter the address, for example `http://127.0.0.1:11535/v1`, as the base URL and the key as the
API key. The model names are the ids from `adf models`. The key stays the same
after a restart. It is shown only on the daemon's own computer. Agents get it by themselves.

The engine starts with the first request of an agent, a download or a load, and
does not start by itself for another app.

The emergency stop (**Kill** in Studio) stops the engine too. It starts again
at the next use.

## Update the engine

Each ADF release is made for one build of llama.cpp. ADF does not look for
newer ones by itself.

```bash
adf models engine update
```

This checks GitHub and installs the newest build, which can run newer models. It asks first when
that build is not the one this ADF release was tested with. ADF checks the download against the checksum GitHub
publishes. When the new build does not start, or does not load a model that
loaded with the one before, ADF goes back to the one before and says so.

## Network traffic

Prompts and answers stay on the daemon's computer. Local models use the network for this only:

| Host | When |
|------|------|
| `github.com` and its download host | Installing or updating the engine |
| `api.github.com` | `adf models engine update` and **Check** in Studio |
| `huggingface.co` and its download hosts | The recommended list, searches, the files of a repository, and downloads |

Showing the installed models and the engine's state uses none of them. The hosts are in [Network traffic](../NETWORK.md) too.

## Limits

- GGUF models only. MLX, safetensors and other formats do not run.
- Chat models only, without embedding, speech or image generation models.
- No Macs with an Intel processor.
- On Windows and Linux, NVIDIA cards run through Vulkan, not CUDA.
- An agent needs a model with tool calls ([requirement](settings.md#provider-types)). The features column of a search
  shows `tools`.

## Troubleshooting

| Problem | What to do |
|---------|------------|
| A model does not load | Set a smaller context or the KV cache to `q8_0`, or take a smaller quant. `adf models engine log` shows the engine's own messages |
| "The request has … tokens and the context of … is …" | Set a larger context for the model |
| Answers are slow | `adf models` shows the speed and what the engine runs on. Take a model labelled **fits**, a smaller quant, or a mixture-of-experts model (`A3B` or similar in the name) |
| The first answer takes long | The model was loading and reading the agent's instructions. Set **Keep loaded** for it, or `idleMinutes` to 0 |
| The graphics card is not used | Update its driver, which brings Vulkan, then stop and start the engine. `adf models` names the cards it found |
| A download says the repository needs access | See [Models that need a licence](#models-that-need-a-licence) |
| A download stopped | Run `adf models download` with the same model: it continues |
| "The engine stopped … times in a row" | `adf models engine log` shows why. `adf models engine start` tries again at once |
| Another app cannot connect | The engine runs only after its first use: `adf models engine start`. Check the address with `adf models engine key`: the port differs when 11535 was in use |
| An agent says its model is not on this computer | The file came from another computer, or the model was deleted. Download the model, or give the agent another one |

## Other local servers

Ollama, LM Studio, vLLM and other servers with an OpenAI-compatible API still work
as providers: see [Local model requirements](../cli/models-and-providers.md#local-model-requirements).
