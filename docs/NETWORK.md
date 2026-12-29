# Network traffic

Every outbound connection ADF Studio and the daemon make, who starts it, and how
to turn it off. ADF ships **no analytics or telemetry SDK**. Electron's crash
reporter writes minidumps to `userData/crashes` locally; uploading is disabled.
Nothing below carries agent content or usage data to the ADF project.

To verify this, run Studio behind a logging proxy (mitmproxy, Little Snitch,
Wireshark) with no agents running. With the switches **Automatic checks**,
**Models** and **Live catalogs** (section 1) off and the default skill catalog removed, an idle desktop Studio makes no
external catalog, provider-check or update requests. A daemon-connected client
still exchanges API requests and events with its daemon.

## 1. Traffic Studio starts on its own

Requests the app makes without you or an agent asking. The switches are on
the Settings pages **Updates**, **Providers**, **MCP servers** and **Privacy**
([Settings › Privacy](guides/settings.md#privacy) lists them).

| What | Endpoint | When | Carries | Off switch |
|---|---|---|---|---|
| Update check | `github.com/christianbalevski/adf/releases` (`releases.atom`, `releases/latest`, then `latest*.yml`); the yml download redirects to GitHub's release-asset CDN (`*.githubusercontent.com`) | Packaged builds only: 15 s after launch, then every hour. Nothing downloads until you click **Download and restart**. | Platform (from the `latest*.yml` file name). The `x-user-staging-id` header carries the same fixed value from every install. User-Agent `electron-builder`. No app version, account, or usage data. | **Settings → Updates → Automatic checks** (`updateChecksEnabled: false`) |
| Provider connection checks | Each configured provider's API (`GET <base URL>/models` with that provider's key) | Once per session when Home loads, when the provider list first shows a provider, and when an agent review opens | The provider's own key, to the provider you configured | **Settings → Providers → Models** (`providerChecksEnabled: false`). The **Test** button in Settings → Providers always probes. |
| Subscription usage checks | `GET https://chatgpt.com/backend-api/wham/usage` (ChatGPT); `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits` (Grok, the endpoint Grok Build's `/usage` reads) | Only for a subscription that is signed in: when you open **Settings → Usage** or the status-bar usage ring, and when you click **Refresh** there; at most once per 10 s per subscription, and paused for 15 min after three failures in a row | That sign-in's access token and account ID: ChatGPT's to OpenAI, Grok's to xAI | **Settings → Providers → Models** (`providerChecksEnabled: false`) stops the checks on opening. **Refresh** still checks, within the same limits. |
| MCP server registry | `raw.githubusercontent.com/christianbalevski/adf/main/mcp-registry.json` | First time you open **Settings → MCP servers**, then every 24 h while the app runs | Nothing (plain GET, `If-None-Match`) | **Settings → MCP servers → Live catalogs** (`remoteCatalogsEnabled: false`). Off serves the bundled copy and the last fetched copy |
| Recommended local models | `huggingface.co` (`/api/models/…` and the first bytes of model files, which redirect to its download hosts, see section 2) | When a client shows the list of recommended models: **Browse** in **Settings → Local models**, **Find** in `/models`, or `adf models search` | The repository names. The Hugging Face token, when you stored one, to `huggingface.co` only | None of its own. Listing the installed models sends nothing |
| Agent registry index | `raw.githubusercontent.com/christianbalevski/adf/main/registry/…` | Not reachable from the current UI (the service and IPC remain for templates) | Nothing | **Live catalogs** — bundled + cached entries only; remote-only entries refuse to download |
| First-party skill catalog | `raw.githubusercontent.com/christianbalevski/adf/main/skills/registry.json` | When you open the skill browser. It is the default entry in the skill-catalog list. | Nothing | Remove it from **Settings → Skills** (not covered by Live catalogs) |
| Spell-check dictionaries (Linux only) | Google's dictionary CDN (`redirector.gvt1.com`), via Electron's built-in spell checker | Only after you click **Download** under **Spell-check dictionaries**; then also when you add a spell-check language that is not installed | The dictionary language | Off until you click it (`spellcheckDownloadsEnabled`). Until then the downloader points at loopback and nothing leaves the machine. Windows and macOS use the OS spell checker and download nothing. |

Unpackaged (`npm run dev`) builds never run the update check. Browser Studio
does not run the desktop updater or Electron dictionary downloader. Provider
checks and catalog requests initiated by the shared UI are handled on the
daemon host; their destinations and controls are listed above.

The shared compute container is pre-started at launch **only if it already
exists** (starting it is local). First-time provisioning can download a Podman machine image, a base container
image, apt packages and `uv`. It happens on first use of compute (see
section 2).

## Browser Studio transport

The daemon serves Studio assets at `/studio/` (a source build needs
`npm run build:web` first). The browser
connects to the same origin for `/web/` requests and streaming events; there is
no ADF-hosted relay. Local `adf web` exchanges a one-use launch ticket for a
session cookie. Other devices pair with the host and receive approval before
using the browser transport. Agent execution and provider calls remain on the
daemon host. See [Browser Studio](guides/studio-web.md) for HTTPS, authentication
and browser-specific limitations.

## 2. Traffic you configure

Requests that exist only because you set something up.

| What | Endpoint | Configured in |
|---|---|---|
| Model providers | The provider's base URL (Anthropic, OpenAI, OpenRouter, any OpenAI-compatible URL) | Settings → Providers, or per-agent provider config |
| Local models: the engine | `github.com/ggml-org/llama.cpp/releases/download/…`, which redirects to GitHub's release-asset CDN (`*.githubusercontent.com`), when the engine is installed or updated. `api.github.com/repos/ggml-org/llama.cpp/releases` only when you check for an update. User-Agent `adf` for the check | [Local models](guides/local-models.md#network-traffic): the first download of a model, or `adf models engine` |
| Local models: catalog and downloads | `huggingface.co` for the recommended list, searches, file lists and model files; model files redirect to Hugging Face's download hosts (`*.hf.co`). A stored Hugging Face token goes to `huggingface.co` only. Prompts and answers stay on the computer | [Local models](guides/local-models.md) |
| Subscription sign-in | `auth.openai.com` / `chatgpt.com`, `auth.x.ai` / `api.x.ai` | Settings → Providers (ChatGPT / xAI subscription) |
| Claude subscription | `api.anthropic.com` for model calls; `claude.ai` / `claude.com` / `platform.claude.com` for sign-in. These connections are made by the user's Claude Code process, which ADF starts; ADF itself does not contact these hosts for this provider | Settings → Providers (Claude subscription) |
| Skill catalogs | Each URL you add to the skill-catalog list, or paste in the skill browser. A GitHub URL also reaches `api.github.com` (unauthenticated: the commit, the branch or tag, the file tree) and `raw.githubusercontent.com` (each `SKILL.md` you view, and a package's files when you install it), with `Accept` and `User-Agent: ADF-Studio` as the only headers ADF sets and no credentials (behind a configured proxy, Node's fetch adds its own defaults such as `Accept-Encoding`) | Settings → Skills, or the skill browser's URL field |
| MCP servers | Whatever the server connects to; `npx`/`uvx` packages come from the npm / PyPI registries | Settings → MCP servers, agent config |
| `uv` binary | `github.com/astral-sh/uv/releases` — downloaded once, only when a Python MCP server or package needs it and no `uv` is installed | Adding a Python MCP server |
| Sandbox and adapter packages | npm registry | Settings → Packages, Settings → Channels |
| Channel adapters | Telegram, Discord, Slack, WhatsApp, email servers | Settings → Channels, agent config |
| Mesh | LAN peers (mDNS) when LAN access is on. Tailscale peers: once LAN access is on, tailnet discovery is on by default and sends `GET /ping` to each tailnet peer every 45 s (`tailnetDiscovery: false` disables). Manual peer hosts. | Settings → Networking |
| Containers | Podman machine image, container image registry (default `docker.io`), Debian apt mirrors, `astral.sh` for `uv`, on first use of compute and when the image is rebuilt | Settings → Compute |
| External compute targets | The Docker or Podman engine, or the SSH server, that you add | Settings → Compute → Advanced → External targets |
| Podman installation | Homebrew on macOS, `winget` on Windows. Only after you click install | Settings → Compute |
| Claude Code installation | `claude.ai` (`install.sh` or `install.ps1`). Only after you click install | Settings → Providers (Claude subscription) |
| Push alerts (Browser Studio) | From the daemon host to the push service of the device's browser: `web.push.apple.com`, `fcm.googleapis.com` or `updates.push.services.mozilla.com`. Only while a paired device has push alerts on. The payload is encrypted for that device; it has agent names and previews only with **Lock screen previews** on | Settings → Notifications on that device ([Browser Studio](guides/studio-web.md#install-on-iphone)) |

## 3. Traffic agents start

An agent reaches the network through its enabled tools: `sys_fetch`,
`msg_send`, WebSocket tools, MCP tools, served API routes, and code execution
with network access. `sys_fetch`, `msg_send` and code execution are **on by
default** and can be disabled per agent. The base prompt points a new agent at
the ADF docs and first-party skill catalog on `raw.githubusercontent.com`
(public GETs; no agent content is sent).

Owner controls, enforced by the runtime:

- **Network limit** — **No limit**, **Allowed sites** or **Offline**, per agent
  or template. It covers commands, local MCP servers, `sys_fetch`, WebSocket
  connections and messages to other runtimes. It does not cover the channels you
  connected, requests to the model provider, visitors of served pages, or
  messages to agents of the same runtime
  ([compute](guides/compute.md#network-limits-for-agents-and-templates)).
- **Per-tool enable/disable and approval gates** — `restricted` tools wait for
  your approval ([tools](guides/tools.md)).
- **Outbound middleware** — runs before every `msg_send` message and every
  `sys_fetch` request, and can rewrite or block by recipient or domain
  ([middleware](guides/middleware.md)). MCP servers' own traffic, WebSocket
  connections, channel adapters and container code are not routed through it.
- **Locked fields** — settings the agent cannot change about itself
  ([settings](guides/settings.md#security-guard--locked-fields)).

## Checking what a running agent is configured with

The config an agent runs with is the config stored in its `.adf` file
(`adf_config`) plus the app-level settings it inherits. See
[Effective runtime config](guides/security-and-identity.md#effective-runtime-config).
