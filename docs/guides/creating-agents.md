---
type: guide
description: Walkthrough of creating an agent and every per-agent setting — identity, model, context, tools, messaging, limits, serving
see_also:
  - settings.md — app-wide settings shared across all agents
---

# Creating and Configuring Agents

This guide describes how to create an agent and configure its settings.

## Creating a New Agent

To create a new `.adf` file:

1. Click **New agent** (`+`) in the sidebar, or File → New ADF Agent (`Cmd/Ctrl + N`)
2. Choose a file name and folder in the save dialog. The file name becomes the agent's default name
3. The file is created from the default [agent template](agent-templates.md) and opens

A task sent from Home also creates an agent, from the template that its template chip shows; see [Getting Started](../getting-started.md).

A new agent gets everything in its template except the template's identity and history: config (including its start state), files and tools. It gets a new 12-character config `id` and its own signing keys. Fields the template does not set take the [new-file defaults](../../ADF_SPEC_v0.2.md#141-new-file-defaults).

## Identity Settings

### Name

The agent's human-friendly name. Used in the UI, tool calls, and when other agents discover it. The runtime resolves names to IDs for message routing.

### Description

A short description of what this agent does. Shown in `agent_discover` output.

### Icon

A single emoji published on the agent's card, for clients that show one. Studio draws the agent's orbital instead: a shape generated from its DID, the same on every surface. With Settings → Appearance → **Agent avatars** set to **Emoji**, Studio shows the emoji.

### Agent ID

A 12-character nanoid generated at creation. It does not change and is used by the runtime, the CLI and the daemon API to refer to the agent. The agent's identity is a separate DID (`did:key:z...`), also made at creation. See [Agent DID](security-and-identity.md#agent-did--one-per-file).

## Model Configuration

![The Agent → Config panel's Identity and Model sections: name, description, icon, start-in-state selector, autostart and autonomous checkboxes, then provider, model ID, agent providers, the reasoning level selector and multimodal checkboxes.](../assets/screenshots/agent-config-model.png)

### Provider

Select which LLM provider to use. Configure at least one provider in [Settings](settings.md) first.

Supported provider types:

- **Local models** — models that ADF runs on the server's own computer ([Local Models](local-models.md))
- **Anthropic** — Claude models with an API key
- **OpenAI** — OpenAI models with an API key
- **OpenAI Compatible** — any API that follows the OpenAI format, such as Ollama or LM Studio
- **OpenRouter** — models of several vendors with an OpenRouter key
- **ChatGPT Subscription**, **Grok Subscription**, **Claude Subscription** — sign in with a subscription; no API key is needed

### Model ID

The specific model to use (e.g., `claude-sonnet-4-5-20250929`, `gpt-4o`). You can select from a list or enter a custom model ID.

### Temperature

Not set by default: ADF sends no temperature, and the model or provider decides (reasoning models ignore or reject it; local servers such as LM Studio set their own). To send one, add a `temperature` parameter under **Advanced → Parameters**. A file that already stores `model.temperature` keeps sending it; the Advanced section shows it so it can be changed or removed.

A `temperature` parameter is a raw request-body value, so it behaves differently from a stored `model.temperature`:

| | `temperature` parameter | stored `model.temperature` |
|---|---|---|
| `model_invoke` `temperature` input or a `pre_llm_hook` value | the parameter wins | the call's value wins |
| Model takes no sampling parameters (Anthropic with thinking on, OpenAI reasoning models, ChatGPT Subscription) | sent anyway; the provider may reject the request | left out |
| Switching the agent's provider | removed: Parameters are replaced with the new provider's defaults | kept |
| A template lock on `model.temperature` | does not pin it; lock `model.params` | pins it |

### Output limit

Maximum number of tokens the model can generate per response. Default: no cap (**0**): the model's own output limit applies. A cap also limits reasoning on providers that count thinking toward output, so a small one can leave a reasoning model with no room to reply; the loop then shows an output-limit notice. Claude Subscription ignores this setting.

### Reasoning budget

For models that take a thinking token budget (Anthropic before Claude 4.7, some OpenRouter models), the token budget for internal reasoning (`reasoning.max_tokens`). Shown under **Reasoning** only for those models.

### Provider Parameters

Key-value pairs passed directly to the provider API, for provider-specific features. ADF does not validate them.

## Instructions (System Prompt)

The `instructions` field is the agent's own part of the system prompt. It defines the agent's identity, behavior, and constraints. The system prompt is sent with every model request.

- Owners can lock instructions with `locked_fields`. Otherwise the agent can change them with `sys_update_config`, which needs approval by default. An instruction change rebuilds the system prompt, so use instructions for policy that changes rarely.
- Use `mind.md` for knowledge and habits that change over time.
- A `{{path}}` placeholder in the instructions is replaced with the content of that workspace file.

The **base system prompt** in Settings applies to all agents and comes before the agent's instructions. **System Prompt** in the Instructions section selects what an agent gets:

| Option | Content |
|--------|---------|
| **Full** (default) | Base prompt, capability sections for the enabled tools, runtime blocks (identity, inner loops, multimodal, autonomous), agent instructions |
| **No base prompt** | Runtime blocks and agent instructions |
| **Agent Instructions only** | Agent instructions |

**Dynamic Instructions** are separate: inbox hints, context warning, idle reminder and mesh updates each have a checkbox.

## Context

The Context section sets how much the agent reads into its context and when the context is compacted:

- **Compact Threshold** — token count that triggers automatic compaction (see [Memory Management](memory-management.md))
- **Compaction Model** — the model that writes the summary
- **Media** — the most files and MB that one request carries
- **Max Tool Result**, **Tool Result Preview**, **Max File Read**, **Max File Write** and the image, audio and video sizes — see [Limits](#limits)

### Audit

When loop entries, messages, or files are removed, they can be compressed and stored in the audit table. Set this per data source with **Audit Control** (`context.audit.{loop,inbox,outbox,files}`). Only `context.audit.loop` is on by default:

- **`context.audit.loop`** — Compress and store loop entries before clearing
- **`context.audit.inbox`** — Capture each inbox message at arrival
- **`context.audit.outbox`** — Capture each outbox message at send
- **`context.audit.files`** — Snapshot file content before `fs_delete`

See [Memory Management > Audit](memory-management.md#audit) for details.

## Start-in State

The state the agent enters when it is started (`start_in_state`). Options:

| State | Description |
|-------|-------------|
| `active` (default) | Runs a turn at the start |
| `idle` | Waits, and responds to most triggers |
| `hibernate` | Responds only to timers |

See [Agent States and Lifecycle](agent-states.md) for full details on states and transitions.

## Autostart

When `autostart` is `true`, the daemon starts the agent when the daemon starts. Use it for agents that should always run, such as monitors and schedulers.

- **Default:** `false`
- **On creation:** If a parent creates a child with `autostart: true`, the child starts immediately
- **On start of the daemon:** The daemon scans tracked directories and starts all agents with `autostart: true`
- **Skipped agents:** An agent with a whole-file password, or one that was not reviewed, is skipped. An agent that needs the locked owner identity starts after you unlock it
- **Changing via `sys_update_config`:** Writing `autostart` only updates the config and does not start or stop the agent. The change applies at the next start of the daemon

## Autonomous

Controls what happens after a response without a tool call (`autonomous`):

- **Off** (default) — The turn ends and the agent waits for the next message or trigger.
- **On** — The agent continues until it calls `sys_set_state`. Keep `sys_set_state` enabled and give stopping conditions in the instructions, because each further turn costs tokens. After four responses in a row without a tool call, the runtime sets the agent to idle.

In both cases `ask` pauses the loop until you answer. See [Loop Modes](agent-states.md#loop-modes).

## Tools

Each tool can be individually enabled or disabled, and its visibility to the LLM toggled separately. `enabled` decides whether the tool may be called. `visible` decides whether the tool is advertised in the model's tool schema. A tool with `visible: false` can still be called from code, lambdas, and the LLM loop. Any tool supports `restricted: true`, which gates access: when a tool is enabled and restricted, LLM loop calls automatically get HIL (human-in-the-loop) approval before execution, whether or not the tool is visible. Authorized code can call restricted tools directly, bypassing the approval dialog. Unauthorized code cannot call restricted tools at all.

Tools can also be **locked** (`locked: true`) to prevent the agent from modifying that tool's configuration via `sys_update_config`. The agent can enable a disabled tool again when the tool is not locked. Agents cannot modify `restricted` or `locked` flags regardless of lock status. Some `security.*` guard switches can be changed only by the owner; see [Security Architecture > Tool Access Control](security-architecture.md#tool-access-control).

See [Tools](tools.md) for the full catalog of available tools and what each one does.

![The Tools section of the agent config panel, with categorized tool rows each carrying a Needs approval icon, a visibility eye, and an enabled checkbox. sys_update_config is enabled, visible, and needs approval.](../assets/screenshots/agent-config-tools.png)

### Default Enabled Tools

New agents come with these tools enabled:

- Turn tools: `say`, `ask`
- Filesystem: `fs_read`, `fs_write`, `fs_list`
- Database: `db_query`
- Messaging: `msg_send`, `msg_read`, `msg_list`, `msg_update`, `agent_discover`, `chat_info` (not visible to the model)
- Code: `sys_code`, `sys_lambda`
- Timers: `sys_set_timer`, `sys_list_timers`, `sys_delete_timer`
- Config and state: `sys_get_config`, `sys_update_config` (needs approval), `sys_set_state`
- Meta keys: `sys_get_meta`, `sys_set_meta`, `sys_delete_meta`
- Inner loops: `loop_send`, `loop_list`, `loop_manage`
- Network: `sys_fetch`

### Default Disabled Tools

These tools are disabled by default and must be explicitly enabled:

- `fs_delete` — Delete files from the virtual filesystem
- `db_execute` — Database access (mutating; `db_query` is enabled by default)
- `loop_compact` — Compact conversation history
- `loop_clear` — Delete loop entries (with optional archiving)
- `msg_delete` — Delete inbox/outbox messages (permanent for the store; the per-message audit capture at arrival/send is the only archive)
- `adf_shell` — Bash-like interface to the agent's tools
- `ws_connect`, `ws_disconnect`, `ws_connections`, `ws_send` — WebSocket connections
- `stream_bind`, `stream_unbind`, `stream_bindings` — Stream bindings
- `compute_exec` (also requires approval), `fs_transfer` — Run commands on compute targets, and copy files to and from them
- `mcp_install`, `mcp_restart`, `mcp_uninstall` — MCP server management
- `sys_create_adf` — Agent spawning (also requires approval). Supports template-based creation and file injection from parent to child. See [Tools > sys_create_adf](tools.md#sys_create_adf)
- `npm_install` — Install npm packages into the code execution sandbox
- `npm_uninstall` — Remove npm packages from this agent's available packages

## Messaging Configuration

### Messaging Mode

Controls the agent's ability to send messages (**Send mode** in Studio):

| Mode | Behavior |
|------|----------|
| `proactive` (default) | Can send messages at any time |
| `respond_only` | Can reply to a received message (with `parent_id`), and can send during a turn that a message started |
| `listen_only` | Cannot send, only receive |

### Visibility

Controls who can discover and message this agent. Set via `messaging.visibility`:

| Tier | Who can see and reach the agent |
|------|---------------------------------|
| `directory` | Agents on the same runtime in ancestor directories (same dir counts) |
| `localhost` (default) | Any agent on the same machine |
| `lan` | Any agent on an allowed network (Settings → Networking) |
| `public` | Any agent that reaches this computer |
| `off` | Nobody — no enumeration, no inbound delivery |

Tiers nest: `public ⊃ lan ⊃ localhost ⊃ directory`. Visibility gates **inbound** messages only. An `off` agent can still send. See [Messaging > Visibility Tiers](messaging.md#visibility-tiers) for full semantics including runtime binding behavior.

## Security Settings

### Message Security

The level (`security.level`) sets the protection of outgoing messages: **Open** (0), **Signed** (1, default) or **Encrypted** (2).

**Require message signature**, **Require payload signature** and **Require encryption** reject incoming messages without that protection. All three are off by default. See [Message Security](security-and-identity.md#message-security).

### Access Limits

The Security section also has [Limited access](security-and-identity.md#limited-access), which adds approval to risky tools of an agent you already accepted. A [network limit](compute.md#network-limits-for-agents-and-templates) for an agent is set in Settings → Compute → Agents.

## Limits

These settings are stored under `limits.*` in the config (e.g. `limits.max_active_turns`).

| Setting | Default | Description |
|---------|---------|-------------|
| `execution_timeout_ms` | 60000 | Max execution time for `sys_code` and `sys_lambda` |
| `max_active_turns` | null | Max consecutive LLM turns before suspension (null: no limit) |
| `max_file_read_tokens` | 30000 | Max tokens for `fs_read` content return |
| `max_file_write_bytes` | 5000000 | Max size of a file write. Does not apply to `README.md` or `mind.md` |
| `max_image_size_bytes` | 5242880 | Max size of an image sent to the model |
| `max_audio_size_bytes` | 10485760 | Max size of an audio file sent to the model |
| `max_video_size_bytes` | 20971520 | Max size of a video sent to the model |
| `max_tool_result_tokens` | 16000 | Max tokens a single tool result may contain before truncation |
| `max_tool_result_preview_chars` | 5000 | Max characters shown for truncated tool results, split between the start and end |
| `suspend_timeout_ms` | 1200000 | How long (ms) to wait for human response to suspend prompt (default: 20 min) |

### Usage tracking (no built-in spend enforcement)

The runtime does not enforce spend limits. Providers price differently, and subscription providers have no per-token cost. Token usage per call is recorded in tables that agents can query with SQL:

- **Turn calls** — every assistant loop entry carries a `tokens` JSON column (`input`, `output`, `cache_read`, `cache_write`, `reasoning`, `cost_usd`) plus `model` (`adf_loop`). `input` already includes the cache buckets; `cost_usd` is present only when a per-token price is known (provider-reported or from the built-in table) and the usage was reported by the provider rather than estimated.
- **Compaction calls** — the `[Loop Compacted]` marker entry carries the compaction call's `model`/`tokens` the same way.
- **`model_invoke` calls** — logged to `adf_logs` with `origin = 'model_invoke'`, `event = 'llm_call'`, and a `data` JSON payload (`provider`, `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `reasoning_tokens`).

A lambda on a timer can add these up and set the agent to `idle` or `hibernate` when a threshold is exceeded. Compaction removes loop rows (and archives them first when loop audit is on), so usage read from the loop covers only the rows still present. `adf_logs` rows are kept up to `logging.max_rows`.

## Serving

Configure HTTP serving to expose your agent's content over the mesh server. See [HTTP Serving](serving.md) for the full guide.

### Handle

The URL slug for this agent on the mesh. Defaults to the filename if blank. Must be lowercase letters, numbers, and hyphens only.

### Public Folder

Enable to serve files from the `public/` directory as static content. Set a custom index file (default: `index.html`).

### Shared Files

Enable to expose workspace files matching glob patterns over HTTP. Patterns use picomatch glob syntax (e.g., `output/*.json`). Disabling preserves your patterns for re-enabling later.

### API Routes

Define HTTP endpoints backed by lambda functions. Each route maps a method and path to a `path:function` lambda reference. Lambda functions receive an `HttpRequest` and must return an `HttpResponse`. See [HTTP Serving > API Routes](serving.md#api-routes) for the full API.

### URL Preview

When the mesh server is running, a clickable URL preview shows the agent's full mesh URL.

## Metadata

Fields under `metadata` in the config. Studio shows the timestamps, the author and the ADF version:

- **Author** — Who created this agent
- **Tags** — Categorization labels (e.g., `["monitoring", "dashboard"]`)
- **Version** — Semantic version string
- **Created/Updated timestamps** — Automatically managed
