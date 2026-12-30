---
type: guide
description: Global app settings shared across all agents — identity, providers, MCP, channels, mesh, system prompt, usage, logs
see_also:
  - creating-agents.md — per-agent configuration instead of app-wide
---

# Settings

Open Settings with the gear in the title bar, Edit → Settings… (ADF Studio → Settings… on macOS), or `Cmd/Ctrl + ,`. Settings are global and apply across all agents. Settings replaces the sidebar with its own navigation: **Back to app** returns to where you were, and **Search settings** filters the pages.

In [Browser Studio](studio-web.md), use the gear to open the same settings UI.
Runtime settings belong to the daemon serving the page; browser appearance
preferences are separate from desktop preferences. A browser session uses one
daemon, so open another server's `/studio/` page to work with its settings.
Native app updates, saved server connections and desktop keychain controls are not
available in the browser. Update the daemon on its host and reload Browser
Studio to update its UI. Host-only identity and network controls remain on the
host even when you opened Browser Studio locally.

The sidebar has two groups ([settings-scopes.md](../design/settings-scopes.md)):

- **Studio**, the app on this computer: Appearance, Notifications, Updates, Privacy, About, Connections. These are kept by Studio (`studio-client-settings.json`) and stay the same whichever server it connects to.
- The server's pages: Prompts, Agent templates, Providers, Packages, MCP servers, Skills, Channels, Files, Identity, Networking, Compute, Usage. These are the settings of the agent server (the ADF daemon). With the local server only, the group has no heading. Once a connection is saved in [Connections](#connection), the group is headed **Server** with a picker of the server names ("*name* (Local)", and each saved connection such as `box-1`), and the pages show the settings of the server picked there, under a header strip that shows "Server", the server's icon and its name. Settings opens on the server of the open agent (from an agent window: that window's server), else the local server; the choice is not saved. A picked server that is not connected shows "Not connected to *name*." with its controls disabled. With another computer picked, controls only its own computer can change (Remote access, owner identity, the firewall) say "Change on *name*." The Studio pages do not change with the picker.

## Saving

Most settings save as you change them. These have their own button: the prompt editors (**Save**, see [System Prompt](#system-prompt)), the workspace defaults in Compute (**Save defaults**), network limits (**Save limit**) and an agent's own provider values (**Save to agent**). An MCP server is added with **Done** or **Save without connecting**. A connection is added when its dialog is completed.

- A text or number field saves when you press Enter or leave it. Escape puts the saved value back.
- A field that refuses a value says why under it, and nothing is written. Numbers are never clamped or replaced with 0.
- After a successful write, **Saved** shows for a short time in the page header.
- When the runtime refuses a write (for example, the daemon's secret store is locked), the control goes back to the saved value and a notice reads "Not saved: *reason*". It stays until you dismiss it. The provider, MCP server and channel lists keep your edit, and the row it concerns says why; the next change retries it.
- Removing a list entry that can be put back (a package, a catalog source, a manual peer, an execution target) shows **Undo** for 10 seconds instead of asking first.
- A risky action asks first, in one dialog whose button names the action: **Replace owner** (Import identity), **Allow host access** (Compute), **Revoke** (an approved host server), **Stop** (a container others use), **Replace prompts** (Auto-update), **Clear usage**, and a template's **Reset**, **Delete** and file **Remove**.

![The Settings view on its Appearance page: the navigation on the left with the Studio group and the server's pages, and the theme, agent avatars, chat width, font family and UI scale settings on the right.](../assets/screenshots/settings-appearance.png)

## Privacy

Studio sends no telemetry. Each request it or the runtime makes on its own has an off switch:

- **Studio → Updates → Automatic checks** (`updateChecksEnabled`) — packaged builds ask GitHub Releases for a newer version 15 s after launch and every hour. The Update badge opens the release notes; an update downloads only when you choose **Download and restart** there. Off = Studio does not contact GitHub for updates. **Check for updates** checks now.
- **Server → Providers → Models** (`providerChecksEnabled`) — a `GET /models` with each configured provider's key when Home loads, when the provider list first shows a provider, and when an agent review opens. With a ChatGPT or Grok subscription signed in, it also covers the usage checks (`GET chatgpt.com/backend-api/wham/usage`, `GET cli-chat-proxy.grok.com/v1/billing?format=credits`) sent when you open **Settings → Usage** or the status-bar usage ring. Off = providers are contacted only when you click **Test** or **Refresh**, or an agent runs.
- **Server → MCP servers → Live catalogs** (`remoteCatalogsEnabled`) — fetch the current MCP server registry from GitHub when you open Settings → MCP servers (and the agent registry, which the current UI does not use). Off = only the copies bundled with the build and the last fetched copy.
- **Studio → Privacy → Spell-check dictionaries** (Linux only, `spellcheckDownloadsEnabled`) — a **Download** button. Linux spell check uses Hunspell dictionaries from Google's CDN; nothing is fetched until you click it. After that, a newly added spell-check language downloads the same way. Windows and macOS use the OS spell checker and never download.

The first-party skill catalog is a default entry in **Settings → Skills**, fetched when you open the skill browser; remove it there to stop that request. [Network traffic](../NETWORK.md) lists every connection.

## Identity

The Identity tab shows the app-level identities that anchor ownership and trust. See [Security and Identity](security-and-identity.md#the-three-identities) for the full model.

### Owner identity

Your user identity as a `did:key` DID, derived from a 12-word seed phrase generated on first launch:

- **Back up seed phrase** shows the 12 words (numbered, with **Copy phrase**) and asks you to confirm that you wrote them down (**Mark as backed up**). The row shows "Not backed up" until you confirm, then "Backed up".
- **Import identity** — enter a seed phrase from another computer to become the same owner there; agent files you own locally are restamped to the imported DID, and the result reports how many files were updated. Because the owner changes, Studio asks first; the button reads **Replace owner**.
- **Passphrase**: on a computer without a keychain (Linux without a Secret Service), the daemon keeps the phrase in a passphrase-protected file, so Import and Restore also ask for a passphrase: a new one of at least 8 characters, or the one the file already has. The file locks each time the daemon stops. After the next start Studio shows "Owner identity … is locked"; click **Unlock** and enter the 12 words and the passphrase, or run `adf identity unlock`. To unlock without anyone there, see [Owner secret storage](../daemon/owner-secret-storage.md).
- Previously used (migrated) owner DIDs are listed so you can see what older files were stamped with.
- **Secret storage** shows how Studio stores the seed phrase, its runtime keys and app-level MCP sign-ins in its own settings file (the copies it still holds from when it ran agents itself; the daemon keeps its own secrets). It appears only while there are such copies, or while unencrypted storage is chosen. It is shown with a remote server picked too, and is then still about this computer's Studio file, never the remote's secrets: **Encrypted** with the system keychain, or **Unencrypted** if you chose that when Studio asked at launch. While unencrypted storage is chosen, a warning stays on this page, even once a keychain works. **Encrypt with Keychain** switches back once the keychain is available: every secret is encrypted and checked in one step, and your owner and runtime identity stay the same. If the copies are encrypted and the keychain is unavailable now, the group shows **Keychain unavailable**. On Linux, a keychain means a Secret Service keyring (GNOME Keyring, KWallet) that is running and unlocked; see [Owner secret storage](../daemon/owner-secret-storage.md#adf-studio).

![Settings → Identity: the Owner identity group with the owner DID, alias, sharing switch, Back up seed phrase and Import identity, and the Server key group with the server's DID, a "Delegation valid" badge, alias and the agent directory URL.](../assets/screenshots/settings-identity.png)

### Server key

**Server key** ("Identifies this server to other servers. Two servers never share one.") is the server's runtime DID. Two servers with the same owner have different keys. The group shows:

- A **Delegation valid** badge when the runtime holds a valid owner-signed delegation certificate (issuer and issue date shown below).
- The **agent directory URL** (`http://<host>:<port>/agents`): the endpoint that other servers fetch to find the agent cards that this server serves. Each requester sees only what its visibility scope allows.

### Agent identities

Per-agent DIDs and keystores are managed separately in the dock's **Agent → Identity** tab; attestation publishing is toggled per agent in **Agent → Config → Security**.

## Providers

Providers are the LLM services that agents call. An agent needs at least one configured provider to run a turn. **Local models** is always in the list: it runs models on the server's own computer and has its own page ([Local models](#local-models)). The `providers` config section is on [`sys_update_config`](tools.md#sys_update_config)'s immutable deny list: an agent cannot write it, and there is no approval for it. The owner sets up providers. Agents can set their own `model.provider` and `model.model_id`.

An agent uses its own provider, else its template's, else the server default. The server default is the provider marked **Default** on this page (**Make default for new agents** in its dialog), or the first one. In an agent's Config, the Provider list groups the providers stored on the agent (**On this agent**) and the ones set up here but not stored on it (**Server**; they do not go with the file).

### Adding a Provider

1. Go to **Settings > Providers**
2. Click **Add provider**. A picker lists everything you can connect, grouped as **Subscriptions** (Claude, ChatGPT, Grok — sign in, no key), **APIs** (Anthropic, OpenAI, OpenRouter, Gemini, xAI, Mistral, DeepSeek, Groq, Cerebras, Together, Fireworks, and other hosted endpoints), **Local** (servers you run yourself: LM Studio, Ollama, vLLM, llama.cpp, …), and **Other** (any OpenAI-compatible URL).
3. Pick a tile. The provider is created with its base URL prefilled and a default name (`Groq`, then `Groq 2`, …) and its configure modal opens. You can rename it, and you can add the same service more than once for separate accounts.

Every provider row opens the same modal, in two parts:

**App values** — what an agent gets when it selects this provider.

| Field | Description |
|-------|-------------|
| **Name** | Display name for this provider configuration |
| **Base URL** | Only shown for OpenAI-compatible entries; prefilled from the tile |
| **API key** / **Account** | Your key for the service, or the sign-in state for subscription providers. **API key missing**: the stored key is gone, enter it again. **API key can't be read**: unlock the OS keychain on the server (or run `adf identity unlock` there), then click **Test** |
| **Default model** | The model to use when an agent doesn't specify one. **Fetch models** lists what the endpoint offers |
| **Advanced** | **Request delay** (milliseconds before each call, for rate limits) and **Request parameters** (extra JSON fields merged into every request body) |

**Agent overrides** — agents that use their own key, model, request parameters, or delay for this provider. **Add agent override** picks an agent from the tracked folders; expand a row to set its fields; **Remove** deletes the agent's copy (and its key) so it follows the app values again. Badges name what differs. The row chip counts these overrides.

An override is a copy of the provider inside the agent's `.adf` (see [Per-ADF Provider Configurations](#per-adf-provider-configurations)). Studio also puts an unchanged, key-less copy into every agent it creates; those are not overrides and are listed only after you click *Show N agents with an unchanged copy*.

Most tiles use the same OpenAI-compatible provider with a different base URL and logo; the modal shows which API it uses under the status line. The underlying types are `anthropic`, `openai`, `openai-compatible`, `openrouter`, `claude-subscription`, `chatgpt-subscription`, and `grok-subscription`.

### Provider Types

> **Model requirement: tool calling.** ADF gives the model its capabilities (built-in tools, messaging, memory and file writes, MCP tools, spawning agents) as native tool (function) calls. There is no text-based fallback. Both the server and the selected model need tool calling for agent tools, including open-weight models run by [Local models](#local-models) or served through any OpenAI-compatible chat server such as Ollama, LM Studio, vLLM or llama.cpp. A model without tool calling cannot run a standard agent: every request carries the enabled tools' definitions, which such models typically reject (Ollama answers "does not support tools"). It can chat only if every tool is disabled. Triggers, timers, lambdas and middleware run in the runtime and keep working regardless of the model. Vision is optional for text and tool work; understanding images or screenshots needs image support in both the server and model, enabled in the agent's model settings. Audio and video input need the corresponding support, and reasoning controls depend on the provider. When choosing a local model, pick one whose model card lists tool or function calling support (older llama.cpp server builds also need `--jinja`).

**Anthropic** — Claude models. Uses the Anthropic API format.

**OpenAI** — GPT models. Uses the OpenAI API format.

**OpenAI-compatible** — Any service that implements the OpenAI API format. The picker offers named tiles for the common ones (Gemini, xAI, Mistral, DeepSeek, Groq, Cerebras, Together, Fireworks, Perplexity, Cohere, Hugging Face, NVIDIA NIM, Vercel AI Gateway, Cloudflare Workers AI, Azure OpenAI, DeepInfra, SambaNova, Nebius, Hyperbolic, Novita, Baseten, Scaleway, Venice, kluster.ai, Moonshot, Z.ai, Qwen, MiniMax, Inception) and for local servers (LM Studio, Ollama, vLLM, llama.cpp, LiteLLM, Jan, LocalAI, text-generation-webui), each with its base URL prefilled. Anything else goes through the generic **OpenAI-compatible** tile with a base URL you enter.

**OpenRouter** — Access to OpenRouter's model catalog (e.g. `anthropic/claude-sonnet-4`, `deepseek/deepseek-r1`). Uses the official OpenRouter provider, so reasoning is normalized natively and full `reasoning_details` are returned and round-tripped across tool calls (see [Reasoning](#reasoning-thinking)). Add your `sk-or-…` API key; the base URL defaults to OpenRouter.

**ChatGPT Subscription** — Runs agents on your ChatGPT Plus or Pro subscription. Requests count against the plan's usage limits and are not billed per token. This provider authenticates via OAuth (no API key needed) and uses the ChatGPT Responses API backend.

Setup:
1. Add a provider and pick **ChatGPT** under Subscriptions
2. Click **Sign in with ChatGPT** — this opens your browser for OAuth authentication
3. After signing in, the provider shows your email and authentication status
4. Select a model from the dropdown (e.g., `gpt-6-sol`, `gpt-5.6-luna`)

Notes:
- Authentication is app-wide within Studio — all agents using this provider share the same session. The session is the daemon's (see [Where subscription sessions are stored](#where-subscription-sessions-are-stored))
- Tokens are encrypted at rest with the daemon's key file
- Token refresh is automatic; if your session expires, sign in again
- This provider has no API key or Base URL field; it authenticates with OAuth
- These models are reasoning models — a stored temperature or topP is left out (a `temperature` custom parameter is still sent)

The model picker lists `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, and `gpt-5.6-luna`.

Note on gpt-5.6 reasoning traces: the codex backend sends reasoning summaries in an "experimental" headline-only format. Each section is a bold headline whose body is an empty `<!-- -->` placeholder that is never filled server-side. adf strips the placeholders and shows the headlines; the full chain-of-thought is not available from the backend.

**Grok Subscription** — Runs agents on xAI's Grok models with your SuperGrok or X Premium subscription. It needs no API key. Authenticates via xAI's OAuth device-code flow against `auth.x.ai`; requests go to the standard xAI API (`api.x.ai/v1`) with the OAuth bearer token.

Setup:
1. Add a provider and pick **Grok** under Subscriptions
2. Click **Sign in with Grok** — your browser opens to xAI with a short device code pre-filled
3. Confirm the code shown in adf matches the one in the browser and approve access
4. adf detects approval automatically and shows your signed-in status
5. Select a model from the dropdown (e.g., `grok-4.5`, `grok-4.3`)

Notes:
- Authentication is app-wide within Studio — all agents using this provider share the same session. The session is the daemon's (see [Where subscription sessions are stored](#where-subscription-sessions-are-stored))
- Tokens are encrypted at rest with the daemon's key file
- Token refresh is automatic; if your session expires, sign in again
- xAI decides which accounts are eligible for OAuth API tokens. If sign-in succeeds but requests fail with 403, check your subscription tier on xAI's side (or use an `openai-compatible` provider with a `console.x.ai` API key instead)
- The device-code flow needs no localhost callback, so it also works over SSH against the daemon (`POST /auth/grok/start` returns the code and verification URL)

Available models (fetched live from xAI when signed in; fallback catalog): `grok-4.5`, `grok-4.3`, `grok-build-0.1`, `grok-4.20-0309-reasoning`, `grok-4.20-0309-non-reasoning`

**Claude Subscription** — Runs agents on Claude models with your Claude Pro or Max plan. adf does not handle Claude credentials: sign-in runs through your installed, unmodified Claude Code (`claude auth login`), and requests go through the official Claude Agent SDK, which drives that Claude Code binary. Usage draws from your plan's limits as Agent SDK (third-party) usage.

Requirements: Claude Code 2.1.248 or newer. adf looks for `claude` in the usual install locations and on `PATH`; set `ADF_CLAUDE_CODE_PATH` to use a specific executable.

Setup:
1. Add a provider and pick **Claude** under Subscriptions
2. If Claude Code is missing or too old, click **Install Claude Code and sign in** (or **Update Claude Code and sign in**). adf runs Anthropic's installer (`curl -fsSL https://claude.ai/install.sh | bash`; `irm https://claude.ai/install.ps1 | iex` on Windows), or `claude update` for an old copy, then starts sign-in. No admin password is needed. If it fails, click **Install manually** and follow [Claude Code setup](https://code.claude.com/docs/en/setup)
3. Otherwise click **Sign in with Claude** — Claude Code opens your browser to Claude's sign-in page. If the page shows a code instead of finishing on its own, paste it into adf
4. After signing in, the provider shows your email and plan
5. Select a model from the dropdown (e.g., `claude-opus-5-5`, `claude-sonnet-5-5`)

Notes:
- The session is Claude Code's own and is shared with your normal Claude Code use on that machine. Signing in from Studio, the daemon or a terminal `claude auth login` signs in all of them; **signing out from adf also signs Claude Code out**
- Claude Code MUST be signed in with a Claude plan. A Claude Code session signed in with an Anthropic Console account is reported as signed out
- `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_BASE_URL` are removed from Claude Code's environment, so usage is not billed to an API key
- Tools, permissions and history are adf's. Claude Code's built-in tools are disabled; it relays the model's tool calls back to adf through an in-process MCP bridge
- Differences from the **Anthropic** (API key) provider: temperature, top-p, output limit and custom parameters are ignored (Claude Code sizes each response to the model's own output limit, which also covers thinking); images in tool results are passed, audio and video are replaced by a one-line note
- Claude Code adds model input of its own that adf cannot turn off: the system prompt prefix "You are a Claude agent, built on Anthropic's Claude Agent SDK.", and reminders with the environment (working directory, platform, shell), the model name and knowledge cutoff, **the signed-in Claude account's email address**, and the date. adf records each of these verbatim in the agent's loop, shown as an **Added by Claude Code** context entry. The entries are saved in the `.adf` file itself, so anyone with a copy of the file can read them: before sharing a file whose agent ran on this provider, assume it holds the signed-in account's email address and the working directory path, which can include your OS username. Agents that talk to third parties SHOULD NOT use this provider if the owner's email must stay private
- adf turns off the rest: Claude Code's token-countdown reminder, CLAUDE.md and auto-memory loading, skills, plugins, hooks and user settings from `~/.claude`
- Dynamic instructions are delivered when they change and stay in the conversation (other providers resend them on every request). During a tool loop Claude Code wraps them as `PostToolBatch hook additional context: …` in a system reminder
- If Claude Code sends nothing for 20 minutes during a request, adf ends the request and retries the turn like any other transient provider error
- When a new Claude Code session has to resume in the middle of a tool loop, adf sends the prompt `Continue.`; it is recorded in the loop
- The fallback sign-in URL lets a remote daemon sign in from any browser (`POST /auth/claude/start`, then `POST /auth/claude/code` with the code shown)

Available models (reported by Claude Code for the signed-in plan; fallback catalog): `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-2`, `claude-haiku-5-5`

#### Where subscription sessions are stored

adf does not store the Claude session. Claude Code keeps it in its own credential store, and every program that uses Claude Code on the machine uses that session. The rest of this section covers ChatGPT and Grok.

The daemon holds the session, and Studio, the terminal app and the CLI use it. See [`adf auth login`](../daemon/cli.md#auth) for signing in from a terminal, including the remote-daemon case. A Studio that ran agents itself (0.7.x, and Inside Studio in 0.8.x) had a session file of its own, `auth.json`. The first launch of 0.9.0 or later moves it to `auth.daemon.json`; see [Studio backend › What moves](studio-backend.md#what-moves-at-the-upgrade).

Browser Studio uses the daemon's subscription sessions and stores no provider
tokens in browser storage. Its ChatGPT sign-in button is unavailable: sign the
daemon in with desktop Studio or `adf auth login chatgpt`, then
use that session from the browser. Other callback and native integration
limits are listed under [Browser differences](studio-web.md#browser-differences).

| Used by | File | At rest |
| --- | --- | --- |
| Daemon | `<userData>/<provider>/auth.daemon.json` | AES-256-GCM under `<userData>/credential.key` |
| An older Studio that runs agents itself | `<userData>/<provider>/auth.json` | OS keychain via `safeStorage` (macOS Keychain, Windows DPAPI) |

`<provider>` is `chatgpt-subscription` or `grok-subscription`.

**Two files.** `safeStorage` can be called only inside Electron. The daemon runs in Node and cannot read what `safeStorage` encrypts, so it encrypts its own file with a key that it can read.

**Encryption in the daemon.** The daemon encrypts its file with AES-256-GCM under `credential.key`, a 32-byte key generated on first use with mode `0600`. This protects against other users on the machine and against a copied token file. It does not protect against code that runs as you. On Windows, Node's `mode` sets only the read-only attribute; the protection there is the NTFS ACL on your profile directory.

Two rules apply to these files:

- The daemon does not overwrite or adopt a `safe:` payload that it cannot decrypt; it reports signed-out. A *plaintext* `auth.json` from a build that shared one file is adopted once into `auth.daemon.json`.
- A write that would replace keychain-encrypted tokens with key-file encryption is refused. Sign out first.

The daemon and every `adf` CLI invocation share one file and may refresh concurrently. OpenAI rotates the refresh token on every refresh, so each process reads the file again before it refreshes and uses a newer session when there is one.

#### Rate Limits and Provider Status

ChatGPT subscriptions have usage limits tracked across two rolling windows: a **primary (5-hour)** window and a **secondary (7-day)** window. Usage is measured as a percentage — the exact formula is determined server-side by OpenAI.

Agents can monitor their rate limit status by calling `sys_get_config({ section: "provider_status" })`, which returns metadata captured from the last API response:

| Field | Description |
|-------|-------------|
| `planType` | Subscription tier (`plus`, `pro`, etc.) |
| `primaryUsedPercent` | Percentage of primary (5-hour) window consumed |
| `primaryResetAfterSeconds` | Seconds until the primary window resets |
| `primaryResetAt` | Unix timestamp when the primary window resets |
| `primaryWindowMinutes` | Duration of the primary window (typically 300) |
| `secondaryUsedPercent` | Percentage of secondary (7-day) window consumed |
| `secondaryResetAfterSeconds` | Seconds until the secondary window resets |
| `secondaryResetAt` | Unix timestamp when the secondary window resets |
| `secondaryWindowMinutes` | Duration of the secondary window (typically 10080) |
| `creditsBalance` | Remaining purchased credits |
| `creditsHasCredits` | Whether the account has purchased credits |
| `activeLimit` | Which limit is currently active (e.g. `codex`) |

For example, a lambda can check `primaryUsedPercent` before an expensive operation and defer the work until the window resets. When the usage limit is reached, the call fails at once, without retries, and the error message gives the reset time.

### Custom Parameters

**Every** provider type supports custom key-value parameters (per agent in **Agent > Config > Model > Advanced > Parameters**, or as provider-level defaults in **Request parameters**). Each parameter is injected directly into the request body sent to the provider.

- Values are parsed as JSON when possible (so `{"effort":"high"}` becomes an object), otherwise sent as a string.
- Injection happens **last**, so custom parameters **override anything the app set automatically** — including the reasoning options below.
- A parameter with an **empty value removes that key** from the request entirely.

Use them for provider-specific features (sampling knobs, routing preferences) or to bypass the unified reasoning mapping (see below).

> For chatgpt-subscription, the separate config field `model.provider_params` (it has no control in Studio) is also forwarded as `providerOptions.openai` to the AI SDK; the key-value parameters above are injected into the raw request body.

### Reasoning (Thinking)

Reasoning is configured once, provider-agnostically, in **Agent > Config > Model > Reasoning**:

- **Effort** — one of the model's own reasoning levels (e.g. `low`, `high`, `max`), or *Off*. The level is sent as stored: a level the model doesn't take fails with an error that names it.
- **Reasoning budget** — optional explicit reasoning token budget, for models that take one (Anthropic, Claude Subscription, OpenRouter). OpenAI, ChatGPT and Grok take levels only; a request with a budget fails with an error that says so.
- **Exclude** — reason internally but don't return the trace
- **Preserve** — carry reasoning across tool-call turns

The app sends this in each provider's native format:

| Provider | Sent as | Notes |
|----------|---------|-------|
| **Anthropic** | `thinking` + `output_config.effort` | An effort level goes out as `effort` with adaptive thinking (summarized trace) on Claude 4.6 and later; earlier models think on a budget, with the level as `effort`. A reasoning budget sends `thinking: { type: 'enabled', budget_tokens }` (clamped 1024–128000), with the level as `effort` when one is set. Temperature/top-p are omitted (Anthropic requirement). |
| **OpenAI** | `reasoning: { effort, summary }` | `summary` defaults to `auto`. |
| **ChatGPT Subscription** | `reasoning: { effort, summary }` | Same as OpenAI (Responses API backend). Levels come from the backend's model list. `persistent` (gpt-6.3-astra) is sent as `disabled` with the model's persistent-mode instructions and deadline as developer messages, as Codex does; the loop shows them as provider context. When the model list can't be read, the request fails instead of running without them. The backend keeps nothing between requests, so each reply's reasoning comes back encrypted, is kept on its thinking entry, and is sent back with the next request. Another provider or model drops it; when the backend cannot decrypt it (another account's), the request is sent again without it. |
| **Grok Subscription** | `reasoning_effort` | Effort is sent as stored. Only some Grok models accept an effort level (e.g. `grok-4.3`: none/low/medium/high; `grok-4.5`: low/medium/high) — others reject it; turn Reasoning off for those. Models that return `reasoning_content` traces have them displayed; the Grok 4 family keeps its chain-of-thought server-side. |
| **Claude Subscription** | Agent SDK `thinking` / `effort` | A reasoning budget → fixed thinking budget; otherwise adaptive thinking at the chosen effort. A level Claude Code doesn't list for the model fails with an error naming the ones it does (Claude Code would otherwise ignore it). Exclude hides the trace. Off disables thinking. Summarized traces are displayed. |
| **OpenRouter** | `reasoning: { effort \| max_tokens, exclude }` | Returns full `reasoning_details`; **Preserve** round-trips them (including encrypted blocks) across tool calls. |
| **OpenAI-compatible** | *(not auto-mapped)* | Reasoning support varies by server — set it via Custom Parameters. |

Field support:

- **effort** — all providers, sent as stored.
- **max_tokens** — direct budget for Anthropic, Claude Subscription and OpenRouter; an error on OpenAI, ChatGPT and Grok, which take levels only.
- **summary** (`auto`/`concise`/`detailed`) — **OpenAI / ChatGPT-subscription only**. OpenAI returns a reasoning trace only when a summary is requested; reasoning tokens are billed either way.
- **exclude** — **OpenRouter only**.
- **preserve** — **OpenRouter only**. ChatGPT Subscription always sends its encrypted reasoning back; other providers manage reasoning continuity internally.

Reasoning traces shown in the loop are provider-side **summaries**, not the full hidden reasoning. Encrypted reasoning blocks are surfaced but labeled as not human-readable (retained only for tool-call continuity).

#### Overriding / bypassing the mapping

To send an exact reasoning payload yourself, use **Custom Parameters**. They are injected last and override the auto-mapped values:

1. Set **Reasoning** to **Off** in the model config (stops auto-injection).
2. Add the raw parameter your provider expects, for example:

   | Provider | Key | Value |
   |----------|-----|-------|
   | OpenAI / ChatGPT-subscription / OpenRouter | `reasoning` | `{"effort":"high","summary":"detailed"}` |
   | Anthropic | `thinking` | `{"type":"enabled","budget_tokens":8000}` |

You can also leave Reasoning on and override a single field, or set a key's value to empty to remove something the app added.

### Per-ADF Provider Configurations

Each ADF file can store its own copy of a provider independently of the app-wide settings. This allows agents to ship with embedded API keys, custom models, and provider-specific parameters. At runtime, when `providers[]` in the agent config contains the selected provider id, that entry is used for every field it carries, with the key read from the agent's `adf_identity`. If the agent's copy has no key, the app-wide provider with the same id supplies the key (and nothing else) — only when the agent's copy targets the same endpoint (same type and, for types that honor a base URL, the same base URL). New agents created in Studio get such a key-less copy of the default provider, so they use the app key. The headless daemon resolves providers the same way, using its own settings file as the "app-wide" side.

Per-ADF provider configs are managed from:

- **Settings > Providers** — Open a provider and use **Agent overrides** to add an agent and set its API key, default model, request delay, and custom parameters.
- **Agent → Config** — The agent's configuration panel shows which provider is being used and whether it has an override.

When you save a model whose provider can't be used, a running agent stays on its old model. **Agent → Config** says so until the saved model is in use. Fix the provider, then click **Try again**. If the provider was deleted, choose a provider again, even when you added it again.

Credentials are stored in the ADF's `adf_identity` table (encrypted at rest), mirroring the pattern used for MCP server and channel adapter credentials. ADF files with stored provider configurations will continue to work independently, even if the provider is not listed in the app-wide settings.

## Local models

**Settings › Local models** downloads open-weight models and runs them on the server's computer with llama.cpp. The [Local Models guide](local-models.md) explains requirements, context, KV cache and speculative decoding.

- **Machine**: the computer, the memory models can use, and the state of the engine.
- **Models**: the installed ones. Load or unload a model, set its options, measure its speed, make it the default for new agents, show its file in the folder, delete it. A model from an added folder cannot be deleted here.
- **Browse**: recommended models and a search of Hugging Face. Each model has a label that says whether it fits this computer.
- **Settings**: the folders with models, the Hugging Face token, the device, the limits, the engine's version, and the address and key for other apps.

The provider **Local models** cannot be removed. It counts as a provider that is set up once a model is installed.

## MCP Servers

MCP servers are managed on **Settings → MCP servers**. This configuration is app-level, not agent-reachable; agents request changes from their principal. See [MCP Integration](mcp-integration.md) for full details.

### Status Dashboard

From **Settings → MCP servers**:

- **Add MCP Server** — One button opens the configuration modal: pick a known server from the curated quick-add cards or configure a custom/remote server, then follow its numbered steps (where it runs, add details, connect or sign in, who can attach it). Prefilled options a known server rarely needs changed are under **Advanced**
- **Connect** — The modal's connect step runs the real pipeline (credential files, OAuth browser flow when declared, tool discovery) and shows the discovered tools or the server's own error output; unconnected servers show a **Not verified** badge
- **Configure** — Reopens the same modal for any server
- **Reconnect / Re-authorize** — Re-runs the connect pipeline for a saved server (re-auth shown for OAuth servers)
- **Compute unavailable** — The server runs in a container and Podman isn't set up. Connect or Reconnect opens a sheet that sets Podman up or runs the server on the host; see [Compute](compute.md#mcp-server-execution-location)
- **Agent access** — Per-server choice: **On** lets agents attach the server themselves (via `mcp_install`); defaults to **On** for container/remote servers, to **Off** for host
- **Logs** — View per-server logs including tool call history
- **Agents that use these servers** — A table of the agents that use a server that runs on the host or holds something of yours, with the filters **All**, **Waiting**, **Allowed** and **Rejected**. Servers that wait come first. **Allow…**, **Reject** or **Revoke** each one; see [Allowing an agent to use a Settings server](mcp-integration.md#allowing-an-agent-to-use-a-settings-server)
- **Remove** — Delete the server and its installation
- **Credentials** — Manage API keys and secrets per server (app-wide or per-agent) from the configure modal

### Server Configuration

| Field | Description |
|-------|-------------|
| **Name** | Server display name |
| **Transport** | Connection type: `stdio` (local process) or `http` (remote Streamable HTTP endpoint) |
| **Runs on** | Where the server executes: **Container** (the default — the shared compute container, requires Podman) or **Host** (runs on the host machine with your user account's access, driven by your agents; auto-added to the host-approved list). With **MCP servers on the host** on in Settings → Compute → Advanced, the default shows **Host** |
| **Command** | Command to start the server (stdio) |
| **Args** | Command arguments (one per row, supports `~` expansion) |
| **Environment variables** | Variables passed to the server process |
| **Tool timeout (seconds)** | Per-server tool call timeout (default: 60) |

## Channel Adapters

Channel adapters connect external messaging platforms to ADF agents. Manage them from **Settings > Channels** — that is the tab name; "adapter" is the runtime term for the code behind each channel.
Telegram, email, Discord, Slack, and both WhatsApp channels (linked number, official agent) are built in and always available; each is connected **per agent**.

### The Channels page

Each channel has a table of the agents connected to it, one row per agent with its status (connected, connecting, error, or not running) and whether the required credentials are stored. When nothing is connected, the page shows a tile per channel.

- **Connect an agent** — pick an agent from your tracked folders, paste the credentials the form asks for (a *Setup steps* panel lists how to obtain them), and click **Connect**. Credentials are written to that agent's `adf_identity` and the channel is enabled in the agent's config, which starts the adapter if the agent is running.
- **Click an agent's row** — edit that agent's credentials, see the adapter's last error and its log (up to 500 entries), or **Disconnect** (removes the config and the stored credentials).

There is no app-wide credential store for channels. Adapters run per agent, so one bot token used by two agents puts two pollers on the same bot (Telegram rejects the second). Use a separate bot for each agent.

![Settings → Channels with no channel connected: a tile each for Telegram, Email, Discord, Slack, WhatsApp linked number and WhatsApp official agent.](../assets/screenshots/settings-channels.png)

### Available Adapters

| Adapter | Built-in | Required Credentials | Notes |
|---------|----------|---------------------|-------|
| **Telegram** | Yes | `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather |
| **Email** | Yes | `EMAIL_USERNAME`, `EMAIL_PASSWORD` | IMAP/SMTP; use app-specific password |
| **Discord** | Yes | `DISCORD_BOT_TOKEN` (+ optional `DISCORD_APPLICATION_ID`) | Bot token from the Discord developer portal |
| **Slack** | Yes | `SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN` | Socket Mode — no public endpoint needed |
| **WhatsApp · Linked number** | Yes | *(none — QR pairing)* | The agent gets its own number; scan the QR shown in the setup dialog. Unofficial protocol (Baileys) — use a spare number |
| **WhatsApp · Official agent** | Yes | `WHATSAPP_AGENT_API_KEY` | Chat with the agent from your own WhatsApp (Settings → Agents in WhatsApp). Only you can message it; not end-to-end encrypted |

Every connection is per-agent config under `adapters` plus credentials in that agent's `adf_identity`. Connecting an agent from the Channels page writes both; the agent's config panel edits the same `adapters` block. See [Messaging > Channel Adapters](messaging.md#channel-adapters) for full details.

> **Registered and running adapters.** The runtime registers the built-in adapters, which makes them available. It runs an adapter for an agent only when `adapters[<type>].enabled === true` in that agent's config. Inbound messages wake the agent only when `triggers.on_inbox.enabled` is `true`; otherwise they are stored in the inbox. `messaging.receive: true` gives the model the tools to read and answer them (`msg_read`, `msg_send`). If an adapter is connected and the agent does not respond, check these two settings.

## Security Guard & Locked Fields

A small set of per-agent `security.*` fields are **guard toggles**: they decide what the runtime allows or forces, so an agent can never write them itself. Unlike ordinary capability toggles (which an agent may request through a HIL approval), these are hard-denied to `sys_update_config` with no approval path — only the owner can change them, from the agent's config panel.

| Field | Default | Effect |
|-------|---------|--------|
| `security.require_middleware_authorization` | `true` | Whether messaging/fetch middleware lambdas must come from authorized files. |
| `security.middleware` | — | Inbox/outbox middleware pipeline lambdas. |
| `security.fetch_middleware` | — | Middleware chain applied to `sys_fetch` requests. |

A second tier is **locked by default** rather than hard-denied: `security.allow_local_fetch` (default `false`; loopback is allowed by default, and when this is true `sys_fetch` and `ws_connect` can also reach private, LAN and CGNAT destinations; the local ADF daemon control API and cloud-metadata/link-local addresses are blocked in both cases) and the `stream_bind` capability gates are locked by default in the runtime (for every agent, existing and new). An agent's write is denied and becomes a protection request that the owner can approve as a one-time override. The owner can also remove the lock in the config panel. Changes to `stream_bind` and `stream_bindings` apply on save, without a restart (see the stream binding section of the tools guide). `stream_bind.host_process_bind` starts nothing by itself: the owner allows each [host binding](tools.md#host-bindings).

## Networking

**Settings → Networking** is about agent messaging: the mesh, which agents other computers can reach, the networks you allowed and the agent servers found. Other devices that use this server (remote access) are in [Connections](#connection).

The page has, in this order: the status card, **Sharing** (**Mesh**, **Network**, **Agents**), **Networks**, **Servers** and **Advanced** (closed until you open it).

### Network status

The status card has one fact per line, each with a state dot:

| Line | Value |
|---|---|
| **Mesh** | On or Off |
| **Network** | One line for each network this computer is on: "Wi-Fi (192.168.1.0/24) · Allowed", "· Not allowed", or "· Not identified"; "None" with no network |
| **Shared** | The number of agents with `lan` or `public` visibility, for example "3 agents" |

With another computer picked in the **Server** picker, the card has no **Network** line.

Nothing listens beyond `127.0.0.1` on a network until you allow it, once per network, the same on every OS (details: [Studio backend › Network status](studio-backend.md#network-status)). For each network you are on that is not allowed, the card shows **Allow** and what waits for it:

| Line | When |
|---|---|
| "Agent sharing paused on *network*." | **Network** is on, or an agent has `lan` or `public` visibility |
| "Remote access paused on *network*." | Remote access is on ([Connections](#connection) → **Devices**) |
| "Remote access and agent sharing paused on *network*." | Both |
| "*agent-1* is public." | Under the paused line when an agent has `public` visibility |
| "Public network. …" | Under the line when Windows calls the network Public, or on macOS and Linux, which do not say |

**Allow** is the only place on this page that gives consent. An unidentified network has no **Allow**: nothing can listen there. When a firewall block is known, the card says how to fix it.

#### Unidentified network

Studio identifies a network by its router. When it cannot read the router, the network is "Unidentified network". The status card and **Networks** say why, in one sentence, with **Help** (this section). Hold the pointer on **Help** to see the step that failed. The same line is in `main.log` (`[Networking]`) and in the daemon log (`[remote-access]`).

| Reason | What to do |
|---|---|
| "It cannot read the route table." | The command that reads the route table failed (macOS `/usr/sbin/netstat`, Windows `route`, Linux `/proc/net/route`). Send the log line with a bug report. |
| "It cannot find the router address." | This interface has no default route. Connect it to a network with a router. A link without a router (a cable between two computers) cannot be allowed. |
| "It cannot read the address table." | The command that reads the ARP table failed (macOS `/usr/sbin/arp`, Windows `arp`, Linux `/proc/net/arp`). Send the log line with a bug report. |
| "The router does not answer." | The router gave no MAC address after 3 tries. Some guest networks and hotspots block this. Use another network, or use Tailscale. |
| "It cannot find the subnet." | The interface has no netmask. Reconnect to the network. |

You cannot allow an unidentified network. When the router answers, the card shows **Allow**. Why there is no **Allow**: [Remote access › Consent per network](../design/remote-access.md#331-consent-per-network-owner-decision-2026-10-18-b).

### Sharing

| Row | Effect | Setting |
|---|---|---|
| **Mesh** | Agents on this server send messages to each other. | The mesh and its mesh server, now. "Off stops agent messages, agent websites, agent APIs and messages from other servers." (tooltip). **Kill** in the status bar also turns it off. |
| **Network** | Other computers on allowed networks can reach the agents that you share. | `meshLan`. Listens on this computer's private-network and Tailscale addresses as well as `127.0.0.1`, only on allowed networks; the addresses follow network changes within 10 seconds. A running server restarts on a change. `MESH_HOST` overrides it. |
| **Agents** | "*N* shared", each agent with its visibility (**LAN** or **Public**). The name opens the agent's window. | Read only. Visibility is set in Agent → Config → Messaging ([Visibility tiers](messaging.md#visibility-tiers)). |

An agent with `lan` or `public` visibility turns on the same listening as **Network**. A `public` agent never binds every interface (`0.0.0.0`) by itself: it needs the same consent per network, and the status card names it until you allow the network. Only `MESH_HOST=0.0.0.0` binds every interface; that is the operator's choice, for example on a server. A server with only a public address has no network to allow: while a `public` agent listens on this computer only, the daemon log, `adf daemon status` and the status card say "Public agents listen on this computer only. No network is allowed. On a computer with only a public address, set MESH_HOST=0.0.0.0. Then restart the server." A device paired with this computer that changes an agent's visibility gets no listener without your consent either.

The switches, the port and the binding are app-level, not agent-reachable; agents request changes from their principal.

### Networks

"The networks where this server can listen. You allow each network one time." The networks you allowed, each with **Remove**, which closes its listeners at once; the network you are on now has the **Current** badge. With none: "None" and "To allow a network, use Allow in the card above." The mesh and remote access use the same list (`allowedNetworks` in `remote-access.json`). With another computer picked in the **Server** picker: "Change on *name*."

### Servers

"Agent servers on your networks, on your tailnet, or at an address that you add." One list of the agent servers found (each one's mesh), with how it was found:

| Badge | Found by |
|---|---|
| **LAN** | mDNS on this network |
| **Tailnet** | The Tailscale sweep (Advanced → **Tailscale**, `tailnetDiscovery`) |
| **Address** | An address you added (`meshManualPeers`), with ✕ to remove it (Undo in the toast) |

Each row shows the server icon, the host, its mesh address and, right-aligned, its agent count, or **Unreachable** when its directory did not answer (tooltip "The server sent an announcement. Its directory did not answer. Possible causes: a firewall, a wrong network interface, or a stopped mesh server."). With none: "No server found." **Managed** (tooltip "This Studio also connects to this server (Settings → Connections).") means Connections also has that server under **Remote servers**: the fingerprint it announces is the one the connection was paired with, so a computer saved under its Tailscale https name is Managed too. A server that announces no fingerprint is matched by host and daemon port, unless another server on that host announces the connection's fingerprint. An address you added that nothing answers at yet is listed with "No answer".

**Address** with **Add** adds one: `host:port`, `[IPv6]:port`, or a bare host, which uses the mesh port. An address with `http://`, a path or a port outside 1–65535 is refused under the field. **Recheck** ("Look on the tailnet and at the addresses again now.") probes the tailnet and the addresses and fetches each directory again.

### Advanced

Closed by default.

| Row | Content |
|---|---|
| **Autostart** | The mesh starts when the server starts (`meshEnabled`). The Mesh switch does not change it. |
| **Port** | The mesh port (`meshPort`, default 7295). Leaving the field changes nothing; **Apply** saves it and restarts a running server on it. A value outside 1–65535 is refused under the field. |
| **Mesh server** | Running or stopped, with the addresses it listens on (for example `127.0.0.1, 192.168.1.20, port 7295`, or `127.0.0.1 only (no private network)` on a network not allowed). |
| **Tailscale** | Look for agent servers on the computers of your tailnet (`tailnetDiscovery`). |
| **Addresses** | This computer's LAN addresses and Tailscale state, and each interface address with **Copy**; a link while **Network** is on. |
| **HTTPS** | `tailscale serve` gives this server an https address on your tailnet (remote access over https): **Enable** or **Disable**, each confirmed with the exact command first. Otherwise one sentence with the cause: why remote access cannot be read (the daemon's error), "Needs Tailscale." while Tailscale is not running, or "Tailscale did not answer." when `tailscale serve status` failed. |
| **Firewall** | Whether other servers can reach the mesh port ("Other servers find this server. They see 0 agents. Add a firewall rule for the mesh port." while a rule is missing; "The firewall rule exists. The mesh server does not answer on *address*." when it is there but nothing answers). When a rule is missing, the exact commands to run in an administrator shell, with **Copy** and a link to [LAN discovery › Firewalls](lan-discovery.md#firewalls). Studio never adds a firewall rule itself. |
| **Endpoints** | The agents serving on the mesh: handle, URL, **Site** (public folder served), route count, pattern count. "Mesh is off." while the mesh is off. See [HTTP Serving](serving.md). |

With another computer picked in the **Server** picker, **Networks**, **HTTPS**, **Firewall** and **Endpoints** say "Change on *name*.": they belong to that computer.

## System Prompt

The system prompt is assembled dynamically from two parts: a **base prompt** and **conditional tool instruction sections**. Both are editable in **Settings → Prompts**.

### Base Prompt (Global System Prompt)

Every agent gets the base prompt and the tool instructions before its own instructions, unless its System Prompt setting is No base prompt or Agent Instructions only (see the table below). It describes the document workspace, mind.md, how triggers work, tone and style directives, and how to use some built-in tools. Use the base prompt for:

- Describing ADF to the model
- Setting global behavioral rules
- Providing context that all agents should have

Each prompt editor holds a draft: typing changes nothing until **Save**, and **Revert** puts the saved text back. Agents read the saved prompts when they start. **Reset** shows while the saved prompt differs from the default; it saves the default at once and offers **Undo**. **Reset all** does the same for every prompt on the page. **Auto-update** replaces every prompt with the new defaults whenever an update ships them; off, customized prompts are not overwritten when the default evolves.

**Portability.** These prompts are runtime settings, not part of an agent's file. On another computer or runtime, the agent gets that runtime's prompts. To keep the prompt it has now, the agent runs the [`save-system-prompt`](../../skills/save-system-prompt/SKILL.md) skill: it copies the base prompt and tool guidance into `prompts/runtime.md`, and can put that copy into `instructions`.

**Per-agent composition.** Each agent's Instructions section has a *System Prompt* select with three settings. Each option shows its approximate token count (measured with `{{path}}` placeholders resolved, the same figures as the status-bar context breakdown), and the label shows the size of the system prompt as currently sent:

| Setting | Config | System prompt |
|---|---|---|
| Full | — | base prompt, the capability sections its enabled tools call for, runtime blocks (identity, inner loops, multimodal, autonomous), agent instructions |
| No base prompt | `include_base_prompt: false` | runtime blocks and agent instructions |
| Agent Instructions only | `bare_prompt: true` | agent instructions and nothing else |

The select governs the static system prompt only. Per-turn dynamic instructions (inbox hints, context warnings, mesh updates) are gated solely by their *Dynamic Instructions* checkboxes in the same section — see [Auto-Injected Context](messaging.md#auto-injected-context-dynamic-instructions). The fourth checkbox, idle reminder, controls the **Idle Reminder** system-prompt section of an autonomous agent (a runtime section, so Agent Instructions only omits it) and the `sys_set_state` hint in the runtime's continuation nudge. Before schema v30, `bare_prompt` also turned off the per-turn instructions; that migration turned all four off for agents that already had `bare_prompt`, so their behaviour did not change. The setting does not change the tool schemas, which are sent in the API request separately from the prompt. An agent with `bare_prompt` can call the same tools. `{{path}}` placeholders you write into the agent's own instructions still resolve. Locking the Instructions section locks all three fields.

A section whose text you blank in Settings is left out of the prompt.

### Tool Instructions

Below the base prompt, the **Tool instructions** group lists conditional prompt blocks that are injected based on the agent's enabled tools and features. Each section has an expandable editor with the same Save, Revert and Reset as the base prompt. **Modified** marks a saved section that differs from the default; **Unsaved** marks a draft.

| Section | Injected When |
|---------|---------------|
| **Tool Best Practices** | `adf_shell` is **not** enabled — links to the tools guide and the files guide |
| **Code Execution & Lambdas** | `sys_code` or `sys_lambda` is enabled — explains the `adf` proxy object, single-argument rule, async/await requirements |
| **Multi-Agent Collaboration** | `messaging.receive` is enabled — how to reply with `msg_send`, write complete messages, keep `description` current, and use channel chats |
| **HTTP Serving** | Any serving feature is configured (`serving.public`, `serving.shared`, or `serving.api`) — explains public folders, shared files, API route definitions, and lambda handlers |
| **HTTP Serving (Stub)** | Serving is not configured — says that the capability exists |
| **Skills** | Always — holds the `{{skills-registry.json}}` placeholder for the skill catalog |
| **WebSocket Connections** | One or more WebSocket connections are configured |
| **Database Schema** | `db_query` or `db_execute` is enabled |
| **State Management** | `sys_set_state` is enabled and the base prompt is included |
| **Computer** | The agent has its own compute environment with the desktop on (`compute.enabled`, `compute.browser` not off) |
| **Autonomous Mode** | The agent is autonomous |
| **Idle Reminder** | The agent is autonomous, `sys_set_state` is enabled, and `context.dynamic_instructions.idle_reminder` is on — appended after Autonomous Mode; tells the agent to yield with `sys_set_state` once its instructions call for stopping |

The shell guidance is in the `adf_shell` tool description and has no section here. Sections are joined with `---` separators.

Most individual tools (fs_read, fs_list, db_query, etc.) are described by their schemas and have no section. The sections cover guidance that applies to more than one tool.

## Agent Templates

**Settings > Agent templates** lists the `.adf` files new agents are made from, edits the selected one in place, and sets which of them is the default. See [Agent Templates](agent-templates.md) for the three templates Studio ships, what a new agent carries over from one, and how to use a template someone else sent you.

## Auto-Save

See [Saving](#saving). **Back to app** closes Settings.

## Appearance

**Studio → Appearance** has:

- **Theme**: **Light**, **Dark** or **System**.
- **Agent avatars**: **Orbital** or **Emoji**, in lists, the title bar and the Mesh view.
- **Chat width**: **Comfortable** or **Full**, for the chat when it is in the center.
- **Font family**.
- **UI scale**, in desktop Studio and in a browser tab of a computer. The phone layout and an installed web app have none.

## Usage

ADF Studio tracks token usage across all agents. View it in **Settings → Usage**. Home's "tokens today" opens the same page.

### Subscriptions

Above the token chart, each signed-in subscription (Claude, ChatGPT, Grok) has its plan, a **↗** link to the provider's own usage page, its agent tokens over the selected days, and one line per quota window with the percent used and the time until it resets. Below them, one chart shows each window's percent over the selected days, once a window has been reported more than once. Subscriptions you are not signed in to are listed in one line below.

The figures come from Claude Code's replies to agent calls, ChatGPT's replies plus a usage check, and, for Grok, a usage check against the endpoint Grok Build's `/usage` reads: the shared weekly pool and any purchased credits. None of these is a public API, and any can stop at any time. A card shows the state of its figures:

- No line: the figures are current.
- **Last reported 3h ago**: no new figures for six hours. The last figures stay, dimmed. A window whose reset time has passed is not shown, since its figure no longer describes the quota.
- **Latest ChatGPT usage check failed: …**: the figures are current, but the most recent usage check did not answer.
- **Claude has not reported usage yet**: signed in, but no agent call has returned figures.
- **ChatGPT usage not available: …**: the usage check failed and there are no figures yet.

**Refresh** re-reads every sign-in and runs the ChatGPT and Grok usage checks, at most once every 10 seconds and not at all for 15 minutes after three failures in a row. Signing out of a subscription clears its figures and history, so a different account does not start with them. While an agent's model is on a subscription, the status bar shows a ring filled to that subscription's fullest window: green, amber from 80%, red from 95%. Hover it for each window's figures; click it to see every subscription.

The figures and their full history are stored on the server's computer in `<userData>/subscription-usage.json`.

### Usage Breakdown

- Per-date statistics
- Per-provider breakdown
- Per-model breakdown
- Input and output token counts
- Total statistics

### Managing Usage Data

- **Download JSON** saves a copy of the usage data.
- **Clear history…** deletes every token count, after a confirmation whose button reads **Clear usage**.
- Token counts are stored on the server's computer in `<userData>/token-usage.json`. ADF does not send them anywhere.

## Tracked Directories

ADF Studio monitors directories for `.adf` files. When a new file appears in a tracked directory, it shows up in the sidebar.

### Managing Directories

- Directories are auto-tracked when you create or open a file
- **Track folder…** (the sidebar's folder button, or File → Track Folder…, `Cmd/Ctrl + Shift + O`) adds one; **Untrack folder…** in a folder row's right-click menu removes it
- The sidebar shows a hierarchical tree of tracked directories and their files

### Directory Actions

- **Start all** — Start all agents in a directory
- **Stop all** — Stop all agents in a directory
- **Rescan** (right-click the folder row) — Read the folder again

## Studio

The **Studio** pages apply to this app on this computer: [Appearance](#appearance), **Notifications** (system notifications, in-app notices, whether finished turns are listed, message previews, and the menu bar icon on macOS; in the web app also [push alerts](studio-web.md#install-on-iphone), with a switch each for approvals, questions, finished turns and lock screen previews, set per device), **Updates** (automatic update checks), [Privacy](#privacy), **About** and [Connections](#connection).

### File Associations

ADF Studio registers itself as the handler for `.adf` files. Double-clicking an `.adf` file opens it in the app.

### Multiple Instances

For development, you can run multiple ADF Studio instances with `--instance=N`. Each instance gets a separate user data directory and independent settings.

## Bottom Panel (Logs & Tasks)

ADF Studio has a **Bottom Panel** at the bottom of the main view, toggled from the **Logs** or **Tasks** buttons in the status bar. The panel has two tabs: **Logs** and **Tasks**, with a shared drag-to-resize handle.

### Logs Tab

Displays structured log entries from `adf_logs` — including lambda trigger executions, sys_lambda results, API serving requests/responses, and runtime events.

- **Level filtering** — Filter by `debug`, `info`, `warn`, or `error`
- **Origin filtering** — Filter by origin (e.g., `timer`, `lambda`, `serving`, `adf_shell`). The dropdown is populated dynamically from the origins present in the current log entries.
- **Structured columns** — Each log entry shows timestamp, level, origin, event type, target, and message
- **Expandable data** — Click a row to expand and view the full JSON data payload
- **Text filter** — The **Filter…** box narrows the list
- **Live** — On by default: new entries appear every 2 seconds while the panel is open. Click it to pause; the panel then shows when it last read the logs
- **Per-ADF** — Logs reload automatically when navigating between ADF files

#### Log Entry Fields

| Field | Description |
|-------|-------------|
| `level` | Log level: `debug`, `info`, `warn`, `error` |
| `origin` | Where the log came from (e.g., `timer`, `lambda`, `serving`, `sys_lambda`, `adf_shell`) |
| `event` | The event type (e.g., `on_timer`, `api_request`, `api_response`, `execute`, `result`) |
| `target` | The specific target (e.g., `system:lib/router.ts:onMessage`, `lib/api.ts:handler`) |
| `message` | Human-readable log message |
| `data` | Optional JSON data payload |

See [Logging](logging.md) for details on log filtering configuration (`default_level`, per-origin `rules`, `max_rows`).

### Tasks Tab

Displays async tasks from `adf_tasks` — tool calls that require human approval or long-running operations.

- **Status filtering** — Filter by `pending`, `pending_approval`, `running`, `completed`, `failed`, `denied`, or `cancelled`
- **Expandable rows** — Click a task to view its full arguments, result, or error details
- **Live** — Off by default; on, the list refreshes every 2 seconds while the panel is open
- **Per-ADF** — Tasks reload automatically when navigating between ADF files

## Connection

**Studio → Connections** ("Servers and devices.") is last in the Studio group. In Studio the runtime is an agent server (the ADF daemon). In the desktop app the page has one **Add**, then these sections ([Studio backend › Connection](studio-backend.md#connection)):

- **Local server** ("The agent server on this computer."): *name* (Local) with its state, **Details** (pid, who started it, URL, version, key), and **Keep running after Studio quits** (`keepDaemonRunning`, default off). It is never listed under Remote servers.
- **Browser Studio**: **Open in browser** opens the local daemon's Studio page already signed in. It requires the local server. For a browser without the desktop app, run `adf web`; for another device, use [browser pairing](studio-web.md#access-from-another-device).
- **Remote servers** ("Agent servers on other computers that this Studio connects to."): each saved connection (shared with `adf`) with its state, address and fingerprint, and **Remove** in its **More** menu.
- **Devices** ("Devices that can access *name* (Local)."): the **Remote access** switch and the devices that use the local server, each with **Revoke** (see [Studio backend › Devices](studio-backend.md#devices)).

For a Studio with the local server only, **Remote servers** and **Devices** fold to their heading line, which keeps "None" or "Off" in view; a click opens them. The status bar then shows no server name, and Kill's tooltip reads "Stops all agents and mesh".

**Add** opens one dialog, titled **Add**, with two cards side by side, each with an icon ([Studio backend › Add](studio-backend.md#add)):

| Card | Help line | What it does |
|---|---|---|
| **Connect** | "Connect to a remote agent server." | Lists the servers found on this network and your tailnet as picks, then **Address**, **Code** and **Token**, all visible: "Enter a code or a token. To get a code, click Add, then Share, on the other computer." With a code, Studio shows the server's fingerprint to check, then **Pair**. The connection is saved and connects. |
| **Share** | "Share this server." | **Name** (the name devices see, the runtime alias), consent first when remote access is off or this network is not allowed (one **Allow**), then a 6-digit code with its countdown (**Renew** once it is gone), and one table of this server's addresses grouped by network, each row with its own **Copy**. The other computer enters the code; this computer still asks **Allow device**. Then "Approved: *name*." A token shown once is under **Token**. |

On success the connection is saved and connects at once; the dialog shows **Done**. Studio does not restart. **Remove** asks first: "Removes the address and token from Studio and adf.", and "Closes *N* agent windows." when that server has agent windows open, then "Still listed on *name*; revoke it there."; it then disconnects and forgets the connection.

Agents run in the ADF daemon on this computer, using Studio's settings and agent files, and on each saved connection. An install of 0.8.x or older that ran agents inside Studio moves to the daemon at its first launch of 0.9.0 or later (see [Upgrading from 0.7.x](studio-backend.md#upgrading-from-07x)).

A `studio-backend.json` saved by an earlier release with `"mode": "remote"` is migrated at the first launch after the upgrade: it becomes `"mode": "local"`, and that connection stays saved and connects (see [Upgrading from remote mode](studio-backend.md#upgrading-from-remote-mode)).

Studio stores its connection settings in `studio-backend.json` in its user data directory (`%APPDATA%\ADF Studio` on Windows, `~/Library/Application Support/ADF Studio` on macOS, `~/.config/ADF Studio` on Linux) and writes the file at its first launch.

**Keep running after Studio quits** sets what happens to the server when you quit. Its row says what happens: "When you quit Studio, Studio stops the server and its agents." (off), "When you quit Studio, the server and its agents keep running." (on; the ADF CLI manages it, `adf daemon stop`), or "The ADF CLI started this server. Studio does not stop it when you quit Studio."

- An address must be `https://`, or `http://` to loopback (an SSH tunnel) or a Tailscale address (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`). Any other `http://` address needs the confirmation that the token is sent unencrypted.
- Tokens are in the OS keychain (shared with `adf`), sent only to their connection's address, and never shown again.
- Once a connection is saved, the status bar has one group per runtime, right of the version: its name, its state while it is not connected, its **Mesh** and its **Kill**, whose tooltip adds "on *name*". With none saved, only a problem shows, in the state's words.

## Keyboard Shortcuts

`Cmd/Ctrl + ,` opens Settings. **Help → Keyboard Shortcuts** lists every shortcut; [ADF Studio](../ADF_STUDIO_DOCS.md#keyboard-shortcuts) has the main ones.
