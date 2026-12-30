# What ADF Studio Can Do

ADF, the Agent Document Format, stores an AI agent in one file. An `.adf` file is one localized agent: its identity, state and behaviour in a single SQLite file ([what's inside](../ADF_SPEC_v0.2.md#13-one-file-one-agent)). ADF Studio provides desktop and browser interfaces for those files: it shows their conversations, and all agents on one map. The daemon runs the agents and serves Browser Studio.

Part 1 lists what an agent can do and what you can do with it. Part 2 describes the mechanisms, for people building on ADF, running it headless, or auditing it.

Items marked *(planned)* are designed but not shipped yet.

---

# Part 1: Capabilities

## Your agent is a file

- **One file, one agent** — the `.adf` file holds the whole agent ([contents](../ADF_SPEC_v0.2.md#13-one-file-one-agent)). Copying the file copies the agent; there is no separate database, cloud account or export step.
- **Move it anywhere** — an agent runs the same from a laptop, a server, or a shared drive. Open it in Studio or the headless daemon and it continues with its stored history and state.
- **Clone it** — duplicate an agent, choosing which parts to carry over (history, files, local tables). The clone gets its own new identity.
- **Template it** — save an agent as a template and create new agents from it. Templates can lock fields so every child keeps the rules you set.
- **Password-protect it** — give a file to someone with a password; opening it re-keys the file to their own identity, and it then opens for them without the password. The recipient does not need your keys, and you can give the same file to someone else. The password works until you change or remove it.
- **Visible context** — every prompt, instruction injection, and summary the model sees is stored in the file where you can read it. Stored credentials are not added to the model's context.
- **Built-in structured storage** — an agent can create its own tables and vector indexes inside the file for anything it needs to track, queried with SQL.
- **Files inside** — the agent has a private filesystem for documents, scripts, images, and imports. Files can be marked read-only or undeletable; `README.md`, `mind.md` and `soul.md` are undeletable.

## Studio in a browser

*Full reference: [Browser Studio](guides/studio-web.md)*

- **Local sign-in** — `adf web` starts the daemon if needed and opens an authenticated browser session. No desktop installation or manual access-token handling is needed.
- **Remote pairing** — `adf daemon pair` prints a browser address and a two-minute code. The host approves the named browser in the same terminal. Remote access must be enabled on an allowed network.
- **Shared interface** — desktop and browser clients use the same renderer, typed API factory and daemon handlers for agent conversations, files, settings and approvals.
- **Host execution** — files, providers and compute remain on the daemon's machine. Closing the browser leaves agents running.
- **Push alerts** — a paired device can get alerts for approvals, questions and finished turns while the app is closed. Each device has its own switches, and agent names and previews are off by default.
- **Browser boundaries** — some native sign-in and dialog flows remain desktop integrations. Browser preferences are session-scoped; agent files and daemon settings persist. See the guide for uploads, recovery and session expiry.

## Talking to your agent

- **Chat in Studio** — a conversation view with the model's reasoning, tool calls, file diffs, and images shown inline.
- **Message a working agent** — a message sent during a turn is delivered at the agent's next safe step. You can also queue it until the turn ends, or end the turn with **Stop**.
- **Ask and answer** — an agent can pause to ask you a few questions as a form (pick from its options or write your own, skip any) and wait for the reply.
- **Slash commands** — `/compact`, `/clear`, `/skills`, `/idle`, `/hibernate`, `/stop`, `/off`, one command per installed skill, and [commands that run the agent's lambdas](guides/commands.md) without a model turn.
- **Use an agent in other apps** — `adf connect` opens an agent in Claude Code, Codex, Cursor and other MCP apps, with the same instructions, memory and files. The app can also use the agent's own tools (`--tools`), and Claude Code can save the conversation in the agent's history (`--record`) ([guide](cli/connect.md)).
- **Telegram** — connect a bot; the agent receives texts, photos, and documents, replies with formatting, and can send real polls and button-based forms.
- **Discord** — DMs and server channels, slash command, threaded replies, attachments.
- **Slack** — threads, file upload/download, DMs, no public URL needed.
- **WhatsApp · Linked number** — give the agent its own number by QR code; quoted replies, voice notes, group chats.
- **WhatsApp · Official agent** — chat with your agent from your own WhatsApp via WhatsApp's Agents feature; one API key, private 1:1.
- **Email** — IMAP/SMTP with auto-detection for Gmail, iCloud, Outlook, Fastmail, Yahoo; proper reply threading, CC/BCC, reply-all.
- **Catches up when it was offline** — messages that arrived while the agent was stopped are delivered when it starts, and it wakes once for all of them.
- **Interactive forms** — the agent can send a questionnaire (single choice, multi-choice, free text) that renders as native buttons on Telegram and as a numbered list elsewhere.
- **Who can talk to it** — per-channel rules for direct messages (everyone, allowlist, nobody) and groups (everyone, only when mentioned, nobody).
- **Self-service setup** — an agent can store its own bot token and switch a channel on without you touching Settings, if you let it.

## Agents that run on their own

- **Six states** — active, idle, hibernating, suspended, error, off. Each responds to different events: an idle agent wakes for most events, a hibernating agent only for timers.
- **Interactive or autonomous** — interactive agents finish when they reply to you; autonomous agents continue with new turns until they call `sys_set_state`. The same file can run as a chat assistant or a background worker.
- **Timers** — one-off, delayed, repeating, or cron schedules. A timer missed several times fires once on restart.
- **Triggers** — wake the agent when a message arrives, a file changes, a timer fires, a task completes, a log line matches, or at startup.
- **Autostart** — agents you flag boot with the app; the daemon does the same on a server.
- **Turn limits and suspension** — cap how many consecutive turns an agent can take before it pauses and asks you to continue, which bounds the cost of a runaway loop.
- **Narration circuit breaker** — an autonomous agent that repeatedly answers with text and no tool call is set to idle automatically.
- **Crash recovery** — if the runtime stopped during a turn, the agent is told how long it was stopped and what it was doing.
- **Emergency stop** — one action halts every agent.

## Work that happens without waking the model

An agent can write small scripts (lambdas) that the runtime executes in a sandbox with no model call. Routine work then uses no model tokens, and a model turn runs only when a lambda or event starts one.

- **Lambdas on triggers** — "when a file matching `reports/*.csv` changes, run this function." The function can parse the file, update a table, send a message, or decide the model does need to look.
- **Lambdas on timers** — every five minutes, poll an API, compare to last time, and only wake the model if something changed.
- **Lambdas on logs** — react to the agent's own log lines, for example escalating when an error is written.
- **Lambdas on tool calls and tasks** — observe what tools ran, or route an approval request to an external system.
- **Middleware on inbox and outbox** — every incoming message can be filtered, rewritten, or rejected before the agent sees it; every outgoing message can be checked before it leaves. Examples: strip signatures, block senders not in a contacts table, translate handles to addresses, enforce a "never send after 10pm" rule.
- **Middleware on web routes and fetches** — the same for HTTP requests the agent serves and HTTP requests it makes.
- **Warm lambdas** — keep a script's state alive between runs for counters, caches, or open connections.
- **Stream bindings** — pipe raw bytes between a WebSocket, a spawned process, a TCP socket, or the agent's own event stream, with the runtime moving the data. Example: a live audio feed into a transcriber, with no model involvement until a keyword appears. A binding that starts a program on the host is off until you allow that binding.
- **Event taps** — subscribe a lambda to the agent's real-time event stream (every tool call, message, state change) to build monitors, dashboards, or external forwarding.
- **Model calls from scripts** — a lambda can call the model for a single step, and the rest of the pipeline runs as ordinary code.
- **Scheduled housekeeping the agent writes itself** — an agent can install its own timers, watchers, and cleanup scripts as it learns what it needs.

## Memory and context

- **Indexed memory pages** — the agent keeps an index page (`mind.md`) of always-loaded facts plus one page per topic, loaded on demand, with an append-only change log (`mind/log.md`).
- **Citations to the source** — memory pages cite the exact conversation entries or files they came from. Entry numbers are not reused, so a citation stays valid after compaction.
- **Automatic compaction** — when the conversation gets long, the agent writes durable learnings to memory, then the history is summarized by a dedicated model call. With loop audit on, the full original is archived.
- **Manual compaction with steering** — tell the agent what to preserve when it compacts.
- **Audit archive** — compacted history, deleted files, and every message in and out can be snapshotted before deletion so the record is complete.
- **Periodic memory lint** — the agent checks its own memory for contradictions, stale pages, and orphans.
- **Self-observation** — an optional skill computes behavioral stats (idle streaks, repeated tool calls, spend without progress) and asks the agent to change one thing when a threshold is passed.
- **Persona** — an optional `soul.md` defines the agent's persona with rules and examples.
- **Context gauge** — shows how full the model's context window is, and what uses the space.

## What agents can do with tools

- **Read, write, list, delete files** — in its own filesystem, with atomic multi-edit writes and binary support.
- **Query and update its database** — SQL against its own tables, including vector similarity search.
- **Fetch the web** — HTTP requests. Addresses in your local network are blocked unless you allow them.
- **A shell** — `cat`, `grep`, `sed`, `jq`, `sqlite3`, `curl`, `crontab`, pipes, scripts, and more, operating on the agent's own files through one tool.
- **Run code** — JavaScript or TypeScript in a sandbox with persistent state between calls; no network, no access to keys.
- **Install packages** — pure-JS and WebAssembly npm packages, per agent, with size limits.
- **Spreadsheets, PDFs, Word, ZIP, images, YAML, dates** — bundled libraries for the common document jobs, available without installing anything.
- **Send and read messages** — to other agents, to people on connected channels, with threads and attachments.
- **Manage its own timers, config, and state** — an agent can reconfigure itself within the bounds you set.
- **Spawn new agents** — create a child agent from a template, give it files, start it, and talk to it.
- **Background execution** — any tool call can be fired in the background and checked on later.
- **Multimodal** — images, audio, and video returned by tools can be shown to the model directly when the model supports it, or saved as files otherwise.

## Extending with MCP servers and skills

- **MCP servers** — connect any Model Context Protocol server (local process or remote URL) and its tools appear to the agent, with no ADF-specific integration.
- **Curated catalog** — around a hundred vetted servers across search, web, dev, data, communication, productivity, infrastructure, and AI, with prefilled config and prerequisites. Known name-squatted packages are kept out of the catalog; you can still install one by hand.
- **Sign in with OAuth** — servers that need Google, GitHub, Linear, Atlassian, and similar accounts open a browser sign-in; tokens are stored encrypted and do not appear in config or logs.
- **Credentials travel with the agent** — per-agent keys and OAuth grants are sealed inside the `.adf` file, so moving the file moves the access.
- **Access per agent** — a server from Settings that runs on the host or holds your credentials starts for an agent only after you allow it for that agent. You can reject or revoke it ([guide](guides/mcp-integration.md#allowing-an-agent-to-use-a-settings-server)).
- **Per-tool control** — every discovered tool can be enabled, hidden from the model, or set to require your approval. New tools require approval by default.
- **Run servers in a container** — MCP servers run in the shared container by default, isolated from your machine, and on the host only if you allow it, per server or for all of them after an explicit acceptance.
- **Podman setup on first use** — when a server needs a container and Podman isn't set up, Studio offers to set it up or run the server on the host. The server does not run on the host unless you choose it.
- **Agents can install their own MCP servers** — if you enable it, with approval.
- **Skills are files** — add a folder with a `SKILL.md` to the agent and it is indexed automatically; mute skills without deleting them. Skills cannot grant tools or bypass approvals.
- **Skill catalog** — browse and preview skills from a public catalog or your own sources before installing.
- **Skill authoring and conversion** — bundled skills help write new portable skills and convert skills written for other tools.

## Working with real computers

- **Shared container** — all agents get a Linux container for running commands, with a private workspace each.
- **Dedicated container per agent** — separate from other agents, with its own packages and persistent state. It starts on first use and stops after 15 idle minutes.
- **Private VM per agent** — a Firecracker or QEMU virtual machine in place of the container.
- **Your own containers and servers** — assign a Docker or Podman container, or an SSH server or VM, to an agent by name. ADF uses it but does not start, stop, or rebuild it.
- **Network limits** — give an agent or a template **No limit**, **Allowed sites** or **Offline** ([what a limit covers](guides/compute.md#network-limits-for-agents-and-templates)).
- **Host access** — let a specific agent run commands directly on your machine. It needs two permissions: one in the agent and one app-wide.
- **Python and Node in the container** — with `uv` and npm package installs.
- **A visible Linux desktop** — an agent can control a desktop (screenshots, mouse, keyboard, clipboard) that you can watch live in a Computer tab.
- **A managed browser** — persistent Chromium with Playwright-based automation; you can take over for logins, CAPTCHAs, and MFA.
- **Portable browser profile** — cookies, passwords, and extensions can be encrypted into the agent file and restored on another machine.
- **Move files in and out** — transfer between the agent's filesystem and any target assigned to it: a container, a VM, an SSH server or the host.

## Staying in control

- **Approve before it acts** — mark any tool **Needs approval** and the agent must ask you before using it, with a plain-English reason. You set this per tool.
- **Approve once or always** — approve a single call, reject with feedback the agent can act on, or permanently lift the gate for that tool on that agent.
- **Approvals everywhere** — the same request shows in the chat, in a global bell menu, in the Mesh view, and as an OS notification when Studio is not focused. Resolving it in one place clears it everywhere.
- **Lock what the agent cannot change** — lock any config field, tool setting, timer, or trigger so the agent cannot modify it.
- **Owner-only settings** — the middleware authorization and chain settings can only be changed by you. An approval does not let the agent change them. The signature and encryption requirements for inbound messages can be changed by the agent with your approval.
- **Locked by default** — local-network fetch and stream binding start locked; the agent can ask, and you can grant a one-time override.
- **Review before running someone else's agent** — a file you did not create is summarized (tools, triggers, channels, network) before you accept it.
- **Limited access** — accept an agent with approval for tools that reach outside, no host access and no authorized code. You can also apply it to an agent you accepted before ([what it changes](guides/security-and-identity.md#limited-access)).
- **Ownership** — every agent records your owner identity; opening a file that belongs to someone else prompts you to claim it, which re-keys it to you. An agent you accepted earlier without a claim can be claimed later ([what it changes](guides/security-and-identity.md#claiming-an-agent-you-accepted-before)).
- **Full logs and task history** — structured logs with level and origin filters, and a task list showing every approval and background job.
- **Usage and cost** — token usage by day, provider, and model, with cost estimates where prices are known, plus live burn rates per agent.
- **Defaults** — an agent from the Standard template has autonomous mode and compute off, code execution and web fetch on, and asks before escalations. Only agents on your own machine can reach it.

## Agents talking to agents

- **Every agent has a cryptographic identity** — a decentralized identifier (DID) backed by a signing key generated at creation. Agents verify each other's signatures without a central registry.
- **Signed messages by default** — every message an agent sends is signed; recipients verify it and mark what could and could not be verified.
- **End-to-end encryption** — optionally encrypt messages so only the recipient agent can read them. The key is derived from the recipient's DID, so no key exchange is needed.
- **Discovery** — agents find each other on the same machine, on the local network (mDNS), and across a Tailscale network.
- **Reaching agents anywhere** — a Tailscale sweep finds runtimes your local network cannot see, and a manual host list covers static IPs and port forwards.
- **Reach control** — each agent is visible to no one, to agents in its own folder and that folder's ancestor folders on the same runtime (Directory), to the local machine, to the networks you allowed (LAN), or to any agent that reaches this computer (Public). Inbound messages outside that scope are refused.
- **Allow and block lists** — by agent identity.
- **Threads and replies** — conversations between agents are threaded, and a reply automatically routes back to the sender.
- **Attachments** — files are copied into the recipient's filesystem.
- **Hub agents** — an agent can act as a broadcast hub, fanning messages out to subscribers.
- **Parent and child agents** — a spawned child records its parent's identity for lineage. It does not inherit the parent's credentials by default.
- **Agent roster** — agents get a roster of who is on the network and how many unread messages they have.
- **Talk to ADF agents from Claude Code** — a standalone MCP server gives Claude Code its own identity and inbox on the same network.

## Identity and trust

- **Your owner identity** — derived from a 12-word seed phrase you back up once. The same phrase on another machine gives you the same identity and opens your files there.
- **Runtime identity** — each install has its own key, with a certificate from your owner identity saying it acts for you.
- **Agent identity** — each file has its own key and DID; rotating it keeps a history so lineage stays traceable.
- **Attestations** — signed certificates stored in the file: who owns it, who operates it, that it was cloned from another, that its key rotated. Agents can also issue and exchange their own certificates to build trust between peers.
- **Public agent card** — a signed card at a URL with the agent's DID, endpoints, policies, and (optionally) attestations, so others can verify before trusting.
- **Two encryption envelopes** — the signing key and the credentials are sealed separately, each openable by your owner key, this install's key, or an optional share password. A copy of the file does not expose the signing key or credentials to anyone without one of those keys, and a share password opens the credentials envelope only.
- **Headless trust** — a server daemon gets its own key; you grant it access to specific agents' credentials from Studio and can revoke it later.
- **Duplicate detection** — two copies of the same agent presenting the same DID are flagged with a one-click fix.
- **Effective runtime snapshot** — the file records which provider, base URL, model, prompts, compute policy, and MCP registrations the runtime applied on top of the agent's config, refreshed on start, config change and provider switch. For keys it records only the source. [Details](guides/security-and-identity.md#effective-runtime-config).
- **Tamper-evident history** *(planned)* — signed, chained state commitments that make an omitted log entry detectable.

## Serving the web

- **Static site** — an agent can serve a folder of files as a website.
- **Shared files** — expose selected workspace files by pattern.
- **API routes** — HTTP endpoints backed by lambdas, with path parameters and middleware, warm-kept for high traffic.
- **WebSocket endpoints** — inbound WebSocket routes and outbound connections with reconnection and keepalive, either handled by a lambda or fed into the inbox as messages.
- **Agent-to-agent WebSockets** — mutual identity authentication over the socket.
- **Health and card endpoints** — every served agent exposes `/health` and its signed card.
- **Visible in the Mesh view** — agents serving a site get a badge; click to open it.

## Models and cost

- **Any major provider** — Anthropic, OpenAI, OpenRouter, and 25+ OpenAI-compatible services (Gemini, xAI, Mistral, DeepSeek, Groq, Cerebras, Together, Fireworks, Perplexity, Azure, and more).
- **Local models** — ADF downloads open-weight models and runs them on your computer with llama.cpp, on the GPU or the CPU, with a label that shows which ones fit ([guide](guides/local-models.md)). The same models are available to other apps on the computer through an OpenAI-compatible API.
- **Other local servers** — LM Studio, Ollama, vLLM, llama.cpp, or any custom URL. Tools work with any model that has native tool calling ([details](guides/settings.md#provider-types)).
- **Subscriptions instead of API keys** — sign in with a ChatGPT Plus/Pro account or an xAI account and use the flat-rate allowance; the agent can see how much of the ChatGPT allowance is left. A Claude Pro/Max plan works through the user's installed Claude Code, which handles the sign-in; ADF never sees Claude credentials.
- **Multiple accounts per service** — with per-agent overrides so one agent can use a different key, model, or parameters.
- **Reasoning controls** — one setting for thinking effort and budget; effort is the model's own level name, sent to each provider's mechanism as stored.
- **Custom request parameters** — inject any provider-specific parameter per provider or per agent.
- **Retry with backoff** — transient provider errors are retried; rate-limit errors from subscriptions surface immediately with the reset time.
- **Usage ledger** — every call's tokens and cost recorded in the file and in an app-wide ledger, with a chart by day, provider, and model.
- **Live burn** — tokens per minute per agent and for all agents, with a list of the agents that use the most.

## The Studio app

- **Home screen** — a status line with agent, running, failing, and token counts, a connect-provider card until you have one, and a composer where sending a message creates a new agent.
- **Title bar** — Home, Mesh, Settings, a notifications bell for every pending approval and question, and the open agent's avatar, name, state and current step, with Start or Off.
- **Sidebar** — every tracked agent with live status, grouped by folder, with a Running list; markers for agents waiting on you, not reviewed, or in their own window; start or stop a whole folder at once.
- **Go to agent** — `Cmd/Ctrl + K` searches every tracked agent; Help → Keyboard Shortcuts lists every shortcut.
- **Agent windows** — open an agent in a window of its own.
- **Agent dock** — five tabs (Overview, Loops, Inbox, Files, Agent), with Timers, Identity, Skills, and Config as sub-tabs under Agent. It keeps its tab, width and collapsed state. The chat can move to the center as a pinned Loops tab. The container desktop opens as its own editor tab.
- **Chat controls** — Stop (or Esc) ends a running turn and keeps what the model streamed; queued messages, Send now, attachment chips, and Review N calls for a batch of pending approvals.
- **Rich editor** — WYSIWYG markdown with a raw toggle and a multi-tab code editor with syntax highlighting, live-updating as the agent writes.
- **File browser** — drag-and-drop upload, previews, protection badges, rename, download, delete.
- **Local tables and metadata views** — inspect the agent's own tables and key-value store.
- **Inbox view** — merged inbox and outbox with status filters, search and full message detail.
- **Tool call inspector** — every tool call with arguments, results, diffs, shell output, and timing.
- **Bottom panel** — logs and tasks with filters, expandable payloads, and a Live toggle.
- **Mesh view** — a hex map where every agent is a tile, folders are territories, and channels are stations. See messages between agents and which agents wait for you, box-select, assign control groups, and issue commands (start, idle, hibernate, turn off, message, restart) from the map.
- **Map lenses** — switch the map between state, token burn, model, health, and lineage views.
- **Inline approvals on the map** — answer an agent's question or approve a tool on its tile.
- **Peer platforms** — agents discovered on other machines appear as satellite stations with their verified identity and served files.
- **Appearance** — light, dark or system theme, orbital or emoji avatars, chat width, font family, UI scale.
- **Auto-update** — checks GitHub releases, downloads on your click, restarts to install. The check can be turned off.
- **No telemetry** — no analytics SDK; crash dumps stay local. The update check, provider connection checks and live catalogs each have an off switch, and [every outbound connection](NETWORK.md) is listed.
- **Keyboard shortcuts** — Help → Keyboard Shortcuts lists them all, the map has its own reference card (?), and Cmd/Ctrl+K goes to any tracked agent.
- **OS integration** — `.adf` file association, recent files, single-instance focus, native notifications.

## Running without the app

- **Headless daemon** — the same runtime under plain Node.js for servers, with an HTTP API and Server-Sent Events stream.
- **Command-line client** — list, start, stop, chat, approve, answer, inspect files and messages, follow events, manage auth; with no command it opens the terminal app, which shows all agents and their loops.
- **Full HTTP API** — agents, chat, files, timers, identity, tasks, compute, network, settings, with an OpenAPI document.
- **Subscription sign-in over SSH** — device-code and relay flows so a remote daemon can use a ChatGPT or xAI subscription without exposing credentials; Claude sign-in gives a URL to open in any browser and takes the code it shows.
- **Review gate** — the daemon only autostarts agents you have reviewed.
- **Cross-platform packaging** — signed and notarized macOS builds, signed Windows installer, Linux deb and AppImage.

---

# Part 2: Mechanisms

This part is for people who build on ADF, operate many agents, or evaluate its security model. It uses similar groupings to Part 1 and names the mechanisms.

## Storage format

*Full reference: [Documents and Files](guides/documents-and-files.md) · [ADF Spec](../ADF_SPEC_v0.2.md)*

- **SQLite container** — a `.adf` is a SQLite database opened in WAL mode with foreign keys on. Standard SQLite tooling can query any agent, and evals assert directly on tables.
- **Protected `adf_` schema** — system tables (`adf_config`, `adf_loop`, `adf_inbox`, `adf_outbox`, `adf_timers`, `adf_files`, `adf_audit`, `adf_identity`, `adf_attestations`, `adf_tasks`, `adf_logs`, `adf_meta`) are only mutated through tools; agents create their own `local_*` tables.
- **Vector search** — `sqlite-vec` virtual tables loaded on every file.
- **Two version axes** — format version (`0.2`) and schema version (`32`) evolve independently; migrations are sequential and never downgrade. A file from a newer runtime opens without migration and with a warning.
- **Clean-close fast path** — a marker lets the next open skip a full integrity check.
- **Instruction templating** — `{{path}}` placeholders pull file contents into the system prompt, snapshotted at session start and refreshed only on compaction; a missing file renders a visible marker.
- **Config forward-compatibility** — unknown config fields round-trip untouched; write-time validation rejects only newly introduced violations.
- **Portability boundary** — config, documents, files, history, messages, timers, tasks, logs, audit, identity, and local tables travel with the file; installed MCP packages, app-level keys, container images, and in-memory keys do not.

## Execution model

*Full reference: [Code Execution](guides/code-execution.md) · [The adf Proxy Object](guides/adf-object.md) · [Triggers](guides/triggers.md) · [Timers](guides/timers.md)*

- **Seven execution contexts** — inline `sys_code`, `sys_lambda`, trigger lambda, timer lambda, API route, middleware, WebSocket lambda, each with distinct persistence and authorization.
- **Sandbox** — Node worker threads with V8 VM contexts; `eval` and `new Function` compile inside the VM realm, WASM allowed, native `fetch` removed so all egress goes through the guarded `sys_fetch`, frozen prototypes, module allowlist, 60s default timeout (`limits.execution_timeout_ms`).
- **TypeScript in the sandbox** — types stripped on the fly with a content-hash cache.
- **Uniform `adf` proxy** — every sandbox context calls tools through one async RPC object; `_async` runs any call as a background task, `_full` lifts output truncation for code only.
- **Cold vs warm** — lambdas run in a fresh worker per call unless `warm: true`; warm timer and trigger lambdas from the same file share one sandbox.
- **System vs agent scope** — system-scope targets run lambdas or shell commands in every state but `off`; agent-scope targets wake the model and are gated by state.
- **Dispatch lanes** — per trigger type concurrency caps (1 for high-frequency triggers like log/tool-call/file-change, 4 for work-shaped ones), a 64-deep queue, a 30s hang detector for high-frequency lanes, drop-and-log beyond capacity.
- **Trigger filters** — sender/source, watch glob, tool names, log level/origin/event, task status, per type; self-generated file changes suppressed unless opted in.
- **Timer semantics** — 5-second poll tick, rows flagged before their payload fires (no double-fire after a crash), expired timers retained as history, `locked` timers immune to the agent.
- **Loop injection** — code can queue a context entry. It is added only between model calls, and does not separate a tool call from its result; system/assistant shapes are rejected to prevent history forgery.
- **Capability profiles** — `daemon`, `headlessLive`, `benchmark` declare exactly which subsystems (timers, compute, MCP, adapters, shell, stream bindings, taps, mesh) are on; typecheck forces every profile to declare every capability.
- **Single assembly path** — one construction site for the main loop's executor, one for the inner loops, and one dispatch path for triggers, checked by an architecture test in CI.
- **Lifecycle states** — created, starting, running, stopping, stopped, disposed; three stop modes, of which only `graceful` waits (5s grace); `immediate` and `owner-off` abort at once.
- **Idle sweep** — agents idle past five minutes are released from memory, gated on per-loop activity.

## Conversation loop and inner loops

*Full reference: [Memory Management](guides/memory-management.md) · [Inner Loops](guides/inner-loops.md)*

- **Loop table** — every message, tool call, and result is a row sent verbatim to the model; sequence numbers are never reused, so citations survive compaction.
- **Compaction mechanics** — token estimate against `compact_threshold` (default 100k) triggers a request to save memory, then a dedicated summary call, an optional audit snapshot, deletion, and a summary entry ordered before the preserved tail; a revision counter aborts a compaction racing a concurrent mutation.
- **Context blocks** — system prompt and per-turn dynamic instructions are stored as deduplicated loop rows, so what the model saw is always reconstructible.
- **Named inner loops** — up to 16 side loops per agent, each with its own goal, tool allowlist, optional model override, and compaction threshold, sharing the file, identity, and memory.
- **Tool subset** — a loop's effective tools are the intersection of its allowlist and the host's enabled set; a restricted tool stays restricted in the loop and asks for approval in that loop's tab.
- **Loop messaging** — `loop_send` with optional wake delivers at the next model boundary; `loop_list` shows the roster; deleting a loop archives its stream to audit.
- **Turn tools** — `respond` ends the turn in interactive mode and continues in autonomous; `say` never ends the turn; `ask` blocks for a human.
- **Context breakdown** — per-file, per-tool-schema, and per-source token accounting, recomputed only when the cache rebuilds.

## Tool access control

*Full reference: [Tools](guides/tools.md)*

- **Three flags per tool** — `enabled` gates execution, `visible` gates advertisement to the model, `restricted` requires approval from the loop and blocks unauthorized code entirely. `locked` prevents the agent from changing any of them.
- **Reason field** — every restricted call carries a runtime-injected justification shown to the approver.
- **Code-context matrix** — restricted tools are blocked from inline code, approval-gated from an authorized lambda invoked by the loop, and free from authorized files, triggers, and timers.
- **Excluded from code** — `say`, `ask`, `loop_compact`, `loop_clear` cannot be called from code at all.
- **SQL guard** — system tables read-only or blocked by pattern, identity/config/meta unreachable, PRAGMA functions blocked, comments stripped before validation, 500-row cap for the model.
- **Shell pre-flight** — commands are parsed to an AST first; each resolved tool (including redirects) is checked against declarations, with distinct exit codes for disabled and approval-required.
- **Egress guard** — `sys_fetch` and `ws_connect` deny RFC1918, CGNAT, link-local, and unspecified addresses by default, re-checked after DNS resolution and on every redirect hop; the daemon control API is always blocked; `allow_local_fetch` is owner-locked.

## Authorized code

*Full reference: [Authorized Code Execution](guides/authorized-code.md)*

- **File-level trust flag** — a file marked `authorized` can call restricted tools and methods without approval; any write to that file clears the flag at the database layer. An edited file loses its authorization until it is authorized again.
- **Caller chain enforcement** — unauthorized code cannot invoke an authorized lambda; the flag propagates through an async-local context so parallel sandboxes do not change each other's flag.
- **Gateway pattern** — authorized code can authorize other files, enabling remote-approval workflows.
- **Restricted methods** — `task_resolve` and `attestation_issue` require authorized code by default; `model_invoke`, `loop_inject`, `get_identity`, `set_identity`, `emit_event` can be added to the list.
- **Protection bypass** — authorized code can overwrite read-only files and protected meta keys, matching what the owner can do in the UI.
- **Task-level authorization** — a task can be flagged once to require an authorized approver; the flag cannot be unset.
- **Middleware gate** — only authorized files run as middleware by default; the setting is owner-only.

## Messaging protocol (ALF, the Agentic Lingua Franca)

*Full reference: [Messaging](guides/messaging.md) · [LAN Discovery](guides/lan-discovery.md) · [Umbilical Events](guides/umbilical-events.md) · [ALF Spec](../ALF_SPEC_v0.1.md)*

- **Addressing** — recipient DID resolved separately from delivery URL; three send modes (explicit, reply-by-parent, bare local handle) plus `type:id` channel addressing.
- **Transport resolution** — same-runtime direct write, then an authenticated WebSocket if one is open, then HTTP POST; single attempt, outcome recorded.
- **Security levels** — 0 open, 1 signed (default), 2 signed and encrypted end-to-end via DID-derived X25519 keys, 3 custom middleware policy.
- **Ingress verification** — verification flags in a received message are removed and set again from what the receiving transport verified; reserved aliases (`owner`, `system`, `user`) are dropped.
- **Visibility tiers** — `off`, `directory`, `localhost`, `lan`, `public`. After `off`, each tier includes the tiers before it. The mesh server binds beyond loopback only when an agent has `lan` or `public` visibility or **Settings → Networking → Network** is on, and only on networks you allowed.
- **Attachments** — inline base64, by reference with digest, or imported, up to 25 MiB per file; copied into the recipient's `imported/<sender>/` namespace.
- **Forms** — `application/vnd.adf.form+json`, up to 10 questions of 12 options, rendered natively on Telegram (compact, per-question, or poll) with strict validation and plain-text fallback elsewhere.
- **Adapter framework** — shared start/stop/send/status contract, 30s health checks with backoff restart, per-platform catch-up windows, dedup on redelivery, credentials only in the agent's identity store.
- **Discovery** — mDNS service record per runtime with self-skip, peer directory fetch with cache, trust decoration on merged cards, firewall auto-repair for the mDNS and mesh ports.
- **Three-source peer table** — mDNS announcements, a Tailscale sweep, and manual `host:port` entries feed one table, each tagged with its source. mDNS multicast does not cross WireGuard, so tailnet peers are found only by the sweep or a manual entry.
- **Tailnet sweep mechanics** — reads the local Tailscale daemon (`tailscale status --json`, no keys or admin API), probes each online peer's `/ping` for an ADF runtime, sweeps every 45s with a refresh hook so a newly added manual peer appears in seconds; refused addresses back off for five minutes, and tailnet peers classify as LAN tier under the same visibility enforcement.
- **Umbilical events** — a uniform envelope for every runtime action (tool, turn, agent, LLM, lambda, DB, file, message, trigger, timer, provider, error, HIL, ask, config, loop, MCP, adapter, WS, binding and others), with loop protection (self-origin exclusion, rate limit, wildcard opt-in), optional replay ring, and SSE forwarding.

## Identity and cryptography

*Full reference: [Security and Identity](guides/security-and-identity.md) · [Security Architecture](guides/security-architecture.md)*

- **Key hierarchy** — owner Ed25519 at SLIP-0010 `m/44'/0'/0'` from a BIP-39 seed, owner X25519 at `m/44'/0'/1'`, per-install runtime Ed25519 and X25519 never seed-derived, per-agent Ed25519 as `did:key`.
- **Envelope construction** — per-envelope random data key wrapped per slot: ephemeral X25519 ECDH, HKDF-SHA256, AES-256-GCM for key slots; scrypt (N=2^17) then AES-256-GCM for password slots. Data keys are kept in memory only.
- **Unlock cascade** — runtime slot, then owner slot (which re-wraps a runtime slot), then password prompt; four states per envelope (unlocked, locked, foreign, absent).
- **Legacy format** — PBKDF2-based whole-file passwords still readable and converted to slots on first unlock.
- **Attestation lifecycle** — Ed25519 over canonical JSON including the subject (non-replayable); `owner` and `operator` are replaced on re-key, others append-only; reserved roles are runtime-only.
- **Card signature scope** — covers identity and policy fields, excludes observer-dependent endpoints.
- **Identity-data layering** — key material sealed in `adf_identity`, unsigned runtime facts in `adf_meta`, verifiable proofs in `adf_attestations`; signing and envelope keys are never code-readable regardless of `code_access`.
- **Sealed epochs** *(planned)* — Merkle state roots per domain, chained and signed per epoch, with a four-rung ladder to external witnesses and TEE attestation.

## MCP internals

*Full reference: [MCP Integration](guides/mcp-integration.md)*

- **Transports** — stdio (npm, PyPI, custom command) and Streamable HTTP; no SSE by design.
- **Tool reconcile** — new tools are enabled, visible, and approval-gated (unless `mcp.new_tools_restricted` is `false`); changed schemas are disabled pending review; removed tools are disabled and hidden.
- **Start** — a server on the host whose tools are already known starts with the first call of one of them; other servers start with the agent; adding, removing or editing a server applies without a restart of the agent.
- **Credential paths** — env-var credentials app-wide or per-agent (`mcp:<server>:<key>` in the identity store); file-shaped OAuth credentials sealed in the credentials envelope, materialized before every spawn, captured back after a successful auth preflight.
- **Interactive auth** — stdio servers get a preflight launch with callback-port tunneling into the container and automatic browser open; HTTP servers use an SDK-native OAuth client with discovery and dynamic registration, an ephemeral loopback callback, and tokens pinned to the registered URL.
- **Process hygiene** — sensitive env vars stripped, per-agent scratch directories, agent-scoped `$HOME` in the shared container, native-addon packages rejected, path-traversal guards on install and uninstall.
- **Multimodal handling** — media saved to the agent's files at a predictable path and passed to the model natively when that modality is enabled; images that an MCP tool wrote only to disk are recovered.
- **Managed browser attach** — Playwright MCP attaches to ADF's own Chromium over the DevTools protocol instead of launching a second browser.

## Compute and containers

*Full reference: [Compute](guides/compute.md) · [Computer](guides/browser.md) · [Computer Use](guides/computer-use.md) · [Desktop Applications](knowledge/desktop-apps.md)*

- **Targets** — shared container (default), isolated per-agent container, private VM (Firecracker or QEMU), external container (Docker or Podman), SSH server, host. A target that is not available gives an error; the command does not run on another target.
- **Host access checks** — agent-level `host_access` plus the app-level switch. An MCP server on the host also needs approval: per package for a server from Settings; per exact command, arguments, variables and files for a server that the agent added.
- **Network limits** — stored in the agent file (`adf/network-policy.json`) or per agent in the runtime's settings; commands and local MCP servers then run in a private container or VM with no other network.
- **Container network isolation** — nftables rules drop new inbound connections between sibling containers.
- **Desktop stack** — X display, Openbox, tint2, noVNC to the Computer tab, `xdotool`/`scrot`/`xclip` for control.
- **Package tiers** — bundled standard library, app-wide runtime packages, per-agent packages (50MB per package, 200MB total, 50 packages); agents can promote their own package to runtime scope.
- **WASM userland** — jq 1.8.2 and uutils coreutils (`sort`, `uniq`, `wc`, `cut`, `tr`) run in an in-memory WASI sandbox in a killable worker.

## Providers and cost accounting

*Full reference: [Settings](guides/settings.md)*

- **Unified provider interface** — one `createMessage` contract; connection pooling by key and base URL for 100+ concurrent agents.
- **Reasoning translation** — one effort/reasoning-budget/exclude/preserve setting mapped to Anthropic thinking and effort, OpenAI reasoning, xAI reasoning effort, and OpenRouter reasoning details round-tripped across tool calls.
- **Error enrichment** — retry errors unwrapped to the underlying status, body, and `Retry-After` for the executor's classifier; structural faults enter `error`, transient ones return to `idle`.
- **Subscription sessions** — the daemon keeps the ChatGPT and Grok sessions in an encrypted file (`auth.daemon.json`) with concurrent-writer safety and refusal to downgrade encryption. The Claude session stays in Claude Code's own store; ADF keeps no Claude tokens.
- **Cost precedence** — provider-reported cost first, then a local pricing table with cache-aware input math, never for subscriptions; `cost_source` is recorded.
- **Ledgers** — per-call tokens on each loop row; app-wide `token-usage.json` with delta-merge, so several processes can write it without losing each other's counts; in-memory rolling burn window per agent.

## Daemon, API, and CLI

*Full reference: [Daemon Overview](daemon/index.md) · [HTTP API](daemon/http-api.md) · [ADF CLI](cli/index.md) · [Terminal app](cli/terminal-app.md) · [Runtime Architecture](daemon/runtime-architecture.md)*

- **Runtime service** — in-memory agent map keyed by canonical path, no double-loading, dispatch-object boundary (never calls a turn directly).
- **Event bus** — monotonic cursor, bounded ring, SSE replay from a cursor.
- **Endpoints** — lifecycle (load, autostart, review, start, stop, abort, state), content (chat, loop, logs, config, document, mind, files, inbox, outbox, timers, meta, tables), identity and credentials, tasks and asks, runtime diagnostics, auth, compute and package admin, network and mesh, settings.
- **Authentication and cross-site protection** — protected REST routes require a bearer credential: the local daemon token or a paired device credential. Local CLI clients read the daemon token automatically. Browser routes use HttpOnly cookie sessions after a one-use local launch or approved pairing; health, discovery and pairing entry points have separate guards. Host and same-origin checks protect browser transport, and no cross-origin API access is enabled. See [API authentication](daemon/api-guide.md#base-url-and-authentication).
- **CLI** — agents, status, start/stop/abort, runtime, providers, auth, settings, network, usage, config, files, inbox/outbox, timers, tasks/approve/deny, asks/answer, identities, mcp, mcp-access, adapters, compute, host-bindings, review, limit-access, claim, connect, web, events, chat, with `--url` and `--json`.
- **Terminal app** — `adf` (or `npm run adf`) with no command: a tree of agents and their loops, per-loop chat with streaming replies and inline approvals, side loops created from templates (memory consolidator, researcher, critic, reflector) and put on a schedule, files and mind with `$EDITOR` round-trips, live umbilical events, a command palette and themes, plus a welcome checklist, channels (`/channels`), MCP servers (`/mcp`: catalog, npm, Python, remote) and API-key providers (`/provider add`) ([terminal app](cli/terminal-app.md)).
- **Runtime ownership** — desktop Studio and Browser Studio are clients of the daemon and run no agents themselves. An agent file runs in one runtime at a time on a computer ([backend guide](guides/studio-backend.md#agents-in-two-runtimes)).

## Settings and persistence

*Full reference: [Settings](guides/settings.md) · [Daemon Runtime Settings](daemon/runtime-settings.md)*

- **One save model** — a Settings control saves when it changes; the page header shows Saved, a refused write puts the control back with a "Not saved:" notice and its reason, and a removal that can be taken back offers Undo.
- **Coalesced writes** — bursts collapse into one flush; identity-critical writes flush synchronously.
- **Merge on stale** — a write detects that another process changed the file and merges both changes.
- **Corrupt-file quarantine** — an unreadable settings file is renamed and kept, and writes are refused if quarantine fails.
- **Secret handling** — OS keychain encryption; without a keychain, plain-text storage only after an explicit, warned choice at launch (remembered, shown in Settings, switchable back with a verified migration); three-way secret status (absent, ok, locked) so a new key does not replace one that cannot be decrypted; secrets stripped before reaching the UI process.
- **Owner-only guard set** — middleware authorization, middleware chains, fetch middleware. The agent cannot change them, even with an approval.
- **Locked-by-default** — local-network fetch and stream binding require a deliberate owner override per agent.

## Studio internals

*Full reference: [Studio Documentation](ADF_STUDIO_DOCS.md) · [Browser Studio](guides/studio-web.md) · [Mesh view](guides/fleet-map.md)*

- **Desktop process isolation** — context isolation, sandboxed renderer, no Node integration, strict CSP, sanitized markdown, navigation blocked, external-open protocol allowlist.
- **Shared client API** — one typed API factory maps renderer calls to Electron IPC or browser RPC and streaming events. Daemon-mode handlers implement ordinary Studio behavior for both clients.
- **Agents run in the daemon** — opening another file or closing an agent window does not stop or move a running agent.
- **Mesh view performance** — fixed deterministic map layout, background canvas animation capped at 30fps and reduced under load, delta-based polling.
- **Approval hub** — a central registry of pending approvals across agents and loops with secret-safe previews and a capped resolution history.

## Release and quality

*Full reference: [Releasing](../RELEASING.md) · [Performance Harness](daemon/performance-harness.md) · [Lifecycle Assembly](daemon/lifecycle-assembly.md)*

- **Packaging** — electron-builder for macOS (dmg and zip, arm64 and universal), Windows (NSIS x64), Linux (deb and AppImage).
- **Signing** — Apple Developer ID plus notarization; Windows Azure Artifact Signing in CI with post-build signature verification.
- **Release flow** — `npm version` tags and pushes; a three-OS matrix builds to a draft release that is published only if all builds pass; notes generated from conventional commits.
- **Auto-update** — GitHub Releases feed, checked on launch and every hour unless `updateChecksEnabled` is off, platform-appropriate installers.
- **CI checks** — tests, lifecycle-conformance ledger assertion, typecheck as a capability-profile completeness check, lint, pattern-count ratchet, generated-docs check, build, architecture test.
- **Performance harness** — headless stress scenarios (smoke, overhead, idle, mixed, burst) with latency percentiles, event-loop lag, memory, and handle counts.
- **Eval design** *(planned)* — around 58 SQL-scored capability evals across ten areas including adversarial robustness, with scripted, attacker, and real-model provider modes.
