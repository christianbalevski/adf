# Models and providers

An agent needs a model provider: a model that ADF runs on the daemon's
computer, an API key, another local model server, or a Claude, ChatGPT or Grok
subscription signed in on the daemon.

## Local models

ADF downloads open-weight models and runs them itself. `/models` opens them in
the terminal app:

| Tab | What it does |
|---|---|
| **Installed** | The models on the daemon's computer. `Enter` gives one to the selected agent › loop, `Space` loads or unloads it, `e` opens its options, `p` pauses or continues a download, `b` measures its speed, `d` deletes it (asks) |
| **Find** | Recommended models, each with a label that says whether it fits. Type to search Hugging Face. `Enter` lists the files, and `Enter` on a file downloads it |
| **Engine** | The engine, the computer and the folders. `s` starts or stops the engine, `u` updates it, `e` opens the settings, `f` adds LM Studio's folder when there is one |

`←` and `→` change the tab. `/models <words>` opens a search. One-shot: `adf
models` ([commands](reference.md)). The guide is
[Local Models](../guides/local-models.md).

## API keys and local servers

`/provider add` (or the welcome's "Connect a model", or the palette) lists
every provider Studio knows: Local models first (it opens `/models`), then
subscriptions (they open the sign-in dialog), APIs (Anthropic, OpenAI, OpenRouter, Gemini, Groq, …), local
servers (Ollama, LM Studio, …) and any OpenAI-compatible URL. `/` filters.
The form asks for a name, the base URL when needed, the API key (as dots,
with where to get one) and an optional default model.

The key is sent to the daemon, which keeps it in its secret store: the OS
keychain, or the owner's passphrase file where there is none. It is not
written to the settings file, and the daemon does not return it (it reports
only "has a key"). When that store is locked, the identity dialog opens first.

| Command | Action |
|---|---|
| `/provider add [preset]` | Add one |
| `/provider list` | Runtime › Providers: every provider and which agents use it |
| `/provider remove <id>` | Remove it and its key (asks). Local models is built in and stays |

Desktop Studio and the terminal app use the same daemon's provider settings
and secret store. Browser Studio uses those settings too; see
[Studio backend](../guides/studio-backend.md).

One-shot: `adf providers` (providers and which agent resolves to which).

## Local model requirements

These apply to a server you run yourself. ADF's own [local models](#local-models)
need no server.

You can use any local server that implements the OpenAI-compatible chat API,
including Ollama and LM Studio. Start the server, load a model, then choose
its preset or **OpenAI-compatible** in `/provider add`. Enter the server's
API base URL and the model ID it serves. The presets use
`http://localhost:11434/v1` for Ollama and `http://localhost:1234/v1` for
LM Studio. An API key is needed only if the server requires authentication.
The URL must be reachable from the daemon; `localhost` means the daemon's
computer.

Both the server and the selected model must support native tool (function)
calling for the agent to use tools. Supporting ordinary chat alone is not
enough: ADF sends tool definitions and expects structured tool calls, with
no text-based fallback. Choose a model with tool-calling support and enable
that support in the server if needed.

Vision is optional. Text and tool work do not require it. To understand
images or screenshots, both the model and the server must support image
input, and you must enable images in the agent's model settings
(`model.multimodal.image`). ADF does not detect model capabilities; see
[Media when changing models](#media-when-changing-models).

## Subscriptions

Agents on a subscription need the **daemon** to be signed in. Desktop Studio,
the terminal app and Browser Studio share that daemon's ChatGPT and Grok
sign-ins. Claude uses the sign-in of Claude Code installed on the daemon's machine.

| In the app | One-shot | How |
|---|---|---|
| `/login chatgpt` | `adf auth login chatgpt` | Opens your browser; the URL is shown too (`c` copies it) in case it does not open |
| `/login grok` | `adf auth login grok` | Shows a device code and URL; approve in any browser |
| `/login claude` | `adf auth login claude` | Runs `claude auth login`, which opens your browser; the URL is shown too. Paste the code if the page shows one |
| `/auth` | `adf auth` | Status of each, and which providers have keys (`missing` or `unreadable`: a stored key is gone or cannot be read) |
| `/logout <provider>` | `adf auth logout <provider>` | Sign out (the app asks first) |

Browser Studio's own login is separate from these provider sign-ins. You can
run the commands above on the host before opening `adf web`; desktop Studio
is not required. Native OAuth callback windows are unavailable in Browser
Studio, so use the CLI for provider flows that require them.

Claude requires [Claude Code](https://code.claude.com/docs/en/setup) 2.1.248
or newer on the daemon's machine. `adf auth logout claude` runs `claude auth
logout`, which signs Claude Code out on that machine too.

When the daemon runs on another machine, ChatGPT's browser callback is
received on your machine and sent to the daemon (relay mode, chosen
automatically for a remote `--url`; `--relay` / `--loopback` override it).
Grok's device code works anywhere. For Claude, open the shown URL in any
browser and paste the code the page shows. Details:
[Remote daemon](remote-daemon.md#sign-in-to-chatgpt).

An agent whose subscription is not signed in shows `signed out` on the Fleet
and `ChatGPT not signed in — /login chatgpt` in Chat.

## Pick a model

- **New agent:** the wizard (`/new`) takes an optional provider and model;
  `adf new --provider <id> --model <id>`.
- **Existing agent:** `/model` opens a picker (providers with their sign-in
  state, then models; type to filter), or `/model [provider/]model`.
- **Per loop:** on `main`, `/model` changes the agent config. On an inner
  loop it sets that loop's own model override; `/model inherit` clears it.

`adf usage [agent]` and Runtime › Usage show token usage by model.

## Media when changing models

The table below shows what ADF can send to each provider. ADF does not detect
whether a model understands that media. Set
`model.multimodal.image`, `.audio`, and `.video` per agent to match the
model you selected. These settings cannot enable a kind that the table does
not allow for the provider:

| Provider | Image | Audio | Video |
| --- | --- | --- | --- |
| Anthropic, Claude subscription | yes | no | no |
| OpenAI, ChatGPT subscription | yes | no | no |
| Grok subscription | yes | no | no |
| OpenRouter, OpenAI compatible | yes | yes | yes |

A new chat message with an attachment the model cannot take is refused with
the reason (`400 media_unsupported` on `POST /agents/:id/chat`). It is not
sent without the attachment. Studio's composer refuses such a file before
upload and shows the reason. `GET /agents/:id/status` answers each loop's
effective set as `media`.

### Attachments are files

Every attachment is a file in the agent's Files. A message stores a reference
to the file (a `file_ref` content block) and does not store the bytes:

- Studio uploads, and `adf chat <agent> --attach <file> <message>`, write the
  file to `loop-upload/` first. A taken name gets a number (`cat-2.png`).
  The text you type is stored as typed; each file is its own part of the
  same message. Studio shows the files as chips under your text, the
  terminal app as one line each (`[image: cat.png]`).
- Images, audio and video sent inline to `POST /agents/:id/chat` (data URIs)
  are saved to `loop-upload/` and replaced by a reference. A `file_ref` that
  names no file in the agent's Files is refused with `400 file_not_found`.
- Attachments from other agents and channels are saved under `imported/`.
- When the agent reads an image, audio or video file (`fs_read`, `cat` in
  `adf_shell`, MCP tool media), the tool result is followed by a reference.

Each request loads the referenced files from Files. A model that takes the
kind receives it, however old the message is. Before each attached file the
request carries one line for the model with the file's path, type and size
(`[Attached file: loop-upload/cat.png (image/png, 48.2 KB). Read it with
fs_read.]`), so the agent can open it with a file tool. That line is built
from the reference on each request and does not appear in your text.

For a model that does not take the kind, the request
carries a placeholder, and the first request of a turn that leaves any out adds
a System row to the loop that names them and why. The reference is kept, so
changing models does not remove an attachment.

Messages stored by versions without file references hold `[Uploaded file: …]`
lines in their text. They are not rewritten; Studio and the terminal app show
those lines as chips too.

A request leaves a reference out, with a placeholder that gives the reason,
when:

| Case | Placeholder |
| --- | --- |
| The file was deleted | `[deleted: photo.png]` |
| The file is over its size limit (`limits.max_image_size_bytes`, `max_audio_size_bytes`, `max_video_size_bytes`) | `[image not sent: photo.png is 7.2 MB, over the 5.0 MB limit]` |
| The request media limit is reached | `[image not sent: photo.png, outside the request media limit (20 files, 20.0 MB)]` |

### Request media limit

One request carries at most 20 referenced files and 20 MB of them, counting
only the files it would send as media. Providers refuse larger requests:
Anthropic takes at most 100 images and 32 MB per request.

| Field | Default | Meaning |
| --- | --- | --- |
| `context.max_request_media_files` | `20` | Most files one request carries |
| `context.max_request_media_mb` | `20` | Most MB (MiB) one request carries |

Both are positive whole numbers with no upper bound. ADF does not lower them
to fit a provider; a provider that refuses the request fails the turn with its
own error, shown in the chat. In Studio: agent Config › Context › Media. In the
terminal app: `/media <files> <MB>`, or `/media default`.

Past either limit, the oldest files are left out until the rest are within
half of both limits. The newest file is always sent. Every request that
leaves files out for this reason starts its turn with a System row that
counts them, for example `[System] Not sent to this model: 11 images (older
than the request media limit: 20 files, 20.0 MB).` History keeps every
reference.

The reduction to half is for the prompt cache. Removing one file for every new
attachment would change an early part of every request and miss
the cache each time. With the reduction to half, no file is removed
until new attachments exceed the limit again (after 10 more files with the
defaults), so the early part of those requests can be read from the cache. The selection depends only
on the history, so it is the same after a restart.

Renaming or moving a file updates every reference to it. Deleting a file
keeps the reference: the request and every chat view (Studio,
the terminal app) show `[deleted: name]`, and turns run as before. A file
overwritten in place is sent with its new contents.

A reference resolves to the same bytes on every request, so older messages
are byte-identical and the cached prompt prefix stays valid. Deleting or
changing a referenced file changes the prefix once. Each model has its own
cache.

## Prompt caching

Direct Anthropic and Claude models selected through OpenRouter cache the
system instructions and the end of conversation history before temporary
runtime hints. OpenAI and ChatGPT subscription requests carry a
`prompt_cache_key` that is stable per agent loop. Compaction summaries and
`model_invoke` calls are not sent again, so they get no cache markers. Cache
hits still depend on the provider's minimum token count, retention window, and
matching prompt prefix. Explicit raw `cache_control` request parameters
override this default policy; an empty value disables the default markers.
Claude subscription sessions use Claude Code's own caching.
