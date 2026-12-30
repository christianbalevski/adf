<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/brand/adf-wordmark-dark.svg">
    <img src="./docs/assets/brand/adf-wordmark-light.svg" alt=".ADF" width="240">
  </picture>
</p>

<h1 align="center">Agent Document Format</h1>

<p align="center">
  <b>Agents, localized.</b><br>
  An open file format for AI agents, with a reference runtime.<br>
  An <code>.adf</code> file is one localized agent: its identity, state and behaviour in a single SQLite file (<a href="ADF_SPEC_v0.2.md#13-one-file-one-agent">what's inside</a>).
</p>

<p align="center">
  <a href="https://agentdocumentformat.org"><b>agentdocumentformat.org</b></a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2f5bea.svg" alt="License: MIT"></a>
  <a href="ADF_SPEC_v0.2.md"><img src="https://img.shields.io/badge/ADF%20spec-v0.2-2f5bea.svg" alt="ADF spec v0.2"></a>
  <a href="ALF_SPEC_v0.1.md"><img src="https://img.shields.io/badge/ALF%20protocol-v0.1-2f5bea.svg" alt="ALF protocol v0.1"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-474b54.svg" alt="Platform: macOS, Linux, Windows">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/brand/adf-localization-dark.gif">
    <img src="./docs/assets/brand/adf-localization-light.gif" alt="An agent's parts, spread loosely across an AI company, the cloud and an app, are pulled into one bounded orbital-shaped entity labelled ava.adf." width="800">
  </picture>
  <br>
  <sub>Where an agent lives. At t = 0 its parts are spread across systems run by other people. At t = 2026 they are held in one file, ava.adf.</sub>
</p>

Every agent has its own **virtual workspace**, with files, a database, code execution, timers and web APIs. The ADF runtime provides the workspace, and the `.adf` file stores its state.

The agent can also work on real machines: your computer, a container or a server. You choose which ones, or keep it isolated. Move the file to another computer, and the agent continues where it left off ([what moves with the file](docs/guides/core-concepts.md#portability)).

![The ADF Studio window: the agent quick-orchid in the sidebar, the Loops tab in the center with the user's request, a collapsed "Instructions updated" block with its token count, assistant text, two fs_write tool calls and a sys_update_config call awaiting approval with Approve and Reject buttons, and the Overview tab on the right with the agent's levels and the pending approval under Upcoming.](docs/assets/screenshots/studio-agent-loop-approval.png)

This repository contains the spec, the runtime daemon, the CLI, and ADF Studio for desktop and browser. Together they are the reference implementation of ADF.

## Download ADF Studio

**Available for Windows, macOS and Linux.** [Download ADF Studio from the latest release](https://github.com/christianbalevski/adf/releases/latest), then choose the installer for your machine under **Assets**:

- **Windows (x64):** the `.exe` installer.
- **macOS:** the universal `.dmg` for Intel and Apple Silicon, or the arm64 `.dmg` for Apple Silicon.
- **Linux (x86_64/amd64):** the `.deb` package or `.AppImage`.

The [Quick start](#quick-start) below is for developers running ADF from source; use the release downloads above if you only want the desktop application.

## Install the ADF CLI from npm

For use without the desktop app (servers, SSH sessions, or Browser Studio), install the [`@agentdocumentformat/cli`](https://www.npmjs.com/package/@agentdocumentformat/cli) package. It requires Node.js `^22.23.4 || ^24.22.1 || ^26.12.1` (see [Node.js versions](docs/cli/index.md#nodejs-versions)). Native modules install from prebuilt binaries, so no compiler is needed. The desktop app brings its own runtime and does not use the Node.js on your system.

```bash
npm i -g @agentdocumentformat/cli
adf
```

`adf` opens the terminal app and starts the daemon in the background when it is not running yet (it keeps running after you quit; `adf daemon stop` stops it). A welcome checklist covers the owner identity (`/identity`, the same 12 words as Studio), a model (`/login chatgpt` or `/provider add`) and your first agent (`/new`). `adf agents` and the other one-shot commands (`adf help`) start the daemon the same way.

Studio and the CLI share the same settings file and owner identity (OS keychain) on one machine. Studio runs its agents in the ADF daemon on this computer, so Studio and `adf` show the same agents at the same time. An install whose agents ran inside Studio (0.7.x, or 0.8.x set to Inside Studio) moves to the daemon at its first launch, and Studio says what it moved ([Studio backend](docs/guides/studio-backend.md#upgrading-from-07x)). `adf` does not start a daemon while such an older Studio runs on the same settings. After an upgrade run `adf daemon restart`. See the [ADF CLI docs](docs/cli/index.md): [getting started](docs/cli/getting-started.md), [terminal app](docs/cli/terminal-app.md), [reference](docs/cli/reference.md).

## Capabilities

- **One file per agent.** Copy or move the file to copy or move the agent ([what's inside](ADF_SPEC_v0.2.md#13-one-file-one-agent)).
- **ADF Studio:** a shared desktop and browser interface for agents. Author them, follow their turns, configure their tools and approve restricted tool calls.
- **Use an agent in other apps:** `adf connect` opens it in Claude Code, Codex, Cursor and other MCP apps, with the same instructions, memory and files. The app can also use the agent's own tools (`--tools`), and Claude Code can save the conversation in the agent's history (`--record`) ([guide](docs/cli/connect.md)).
- **Browser Studio:** the same interface in a browser, on this computer or on a paired device. Each device chooses its own push alerts for approvals, questions and finished turns ([guide](docs/guides/studio-web.md)).
- **Mesh view:** every agent is a tile on a hex map. Select groups of agents, send them messages and change their state with buttons or hotkeys.
- **Local models:** ADF downloads and runs open-weight models on your own computer with llama.cpp, with no other program ([guide](docs/guides/local-models.md)).
- **Model providers:** Anthropic, OpenAI, OpenRouter, any OpenAI-compatible endpoint (Ollama, LM Studio and others), a ChatGPT or Grok subscription via OAuth, or a Claude Pro/Max plan through your installed Claude Code. Such servers and their selected models need tool calling for agent tools; vision is needed only when the model must understand images or screenshots. See [local model requirements](docs/cli/models-and-providers.md#local-model-requirements).
- **Built-in tools and services:** sandboxed code execution, lambdas, timers, triggers, skills, MCP servers, HTTP serving and WebSockets. An MCP server from Settings that runs on the host or holds your credentials starts for an agent only after you allow it for that agent ([guide](docs/guides/mcp-integration.md#allowing-an-agent-to-use-a-settings-server)).
- **Compute:** a shared or isolated container, a private VM, or your own Docker and Podman containers and SSH servers. Each agent or template can have a network limit: no limit, allowed sites, or offline ([guide](docs/guides/compute.md)).
- **Code path:** lambdas run on a trigger, a timer or a message, and middleware runs on the inbox, outbox, routes and fetches. A model turn runs only when a trigger, timer or message starts one.
- **Inner loops:** up to 16 inner loops (side loops) next to the main loop, each with its own transcript, goal and tool subset, all stored in the agent's file.
- **Computer use:** a visible Linux desktop and a managed Chromium that an agent can control. The agent hands the screen to you when a login needs you.
- **Agent mesh:** agents discover and message each other across runtimes over the ALF protocol (LAN, tailnet or direct address), with DIDs, signatures and optional end-to-end encryption.
- **Channels:** connect agents to Telegram, Discord, Slack, WhatsApp and email.
- **Visible context:** everything injected into an agent's context is stored in the file and viewable in the UI.
- **Human in the loop:** restricted tools pause for your approval, inline in the Mesh view or in a dialog that shows the full arguments.
- **Review and limited access:** an agent file from someone else is reviewed before it runs. You can accept it with limited access: approval for tools that reach outside, no host access and no authorized code ([guide](docs/guides/security-and-identity.md#limited-access)).

## Screenshots

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/screenshots/fleet-map-needs-you.png" alt="The Mesh view with two agent territories on a hex map; one agent tile is amber with a pending approval, and the alert bar shows a Needs you queue with fleet token-burn rates.">
      <p align="center"><i>Mesh view</i></p>
    </td>
    <td width="50%">
      <img src="docs/assets/screenshots/hil-approval-modal.png" alt="The human-in-the-loop approval modal: an agent wants to call sys_update_config, with the formatted arguments and Approve and Reject buttons.">
      <p align="center"><i>Tool approval</i></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/screenshots/studio-home.png" alt="The Home screen: a new agent's avatar and name, the composer with chips for the template, model and folder, and a row of suggestions.">
      <p align="center"><i>Home</i></p>
    </td>
    <td width="50%">
      <img src="docs/assets/screenshots/studio-files-mind.png" alt="An agent's mind.md open in the editor, and the Files tab listing its files with protection badges.">
      <p align="center"><i>Files and mind</i></p>
    </td>
  </tr>
</table>

## Quick start

**Prerequisites for current `main`:** Node.js `^22.23.4 || ^24.22.1 || ^26.12.1`, npm, and a supported model provider (an API key, subscription sign-in, or a [local server](docs/cli/models-and-providers.md#local-model-requirements) with a tool-calling model). Optional: Podman for container-backed compute.

```bash
git clone https://github.com/christianbalevski/adf.git
cd adf
npm install
npm run dev        # launches ADF Studio
```

Then, in Studio:

1. **Connect a provider.** Settings → Providers → **Add provider**, pick a service from the catalog, paste an API key (or sign in, for the Claude, ChatGPT and Grok subscription tiles; Claude needs [Claude Code](https://code.claude.com/docs/en/setup) installed).
2. **Create an agent.** Click **New agent** (`+`) in the sidebar and name it.
3. **Send a message.** Open the **Loops** tab and send a message.

The `.adf` file it creates is the agent: configuration, memory, files, loops and runtime state. See [Getting Started](docs/getting-started.md) for the full walkthrough.

### Run Studio in a browser

Run `adf web` to start the local daemon if needed and open Studio in your
browser, already signed in. From a source checkout, run `npm run build:web`
and then `npm run adf -- web`. The desktop app is optional; its **Settings →
Studio → Connections → Open in browser** button opens the same client.

For another device, enable access with `adf daemon remote on` on the host.
If the current network is not allowed, inspect `adf daemon remote status` and
run `adf daemon remote allow-network <network-id-or-name>`. Run
`adf daemon pair`, keep that terminal open, and open its printed browser
address on the other device. Enter the six-digit code, then approve the request
in the host terminal. No access token needs to
be copied. Browser Studio shares the desktop renderer and daemon handlers. See
the [browser Studio guide](docs/guides/studio-web.md) for development and remote
access.

### Run the daemon and CLI

The daemon runs the same `.adf` agents headlessly; Studio uses it too. Configure a provider and create an agent through Studio or the [terminal app](docs/cli/getting-started.md), then (close an older Studio that runs agents itself first, so it does not own the same file or mesh port):

```bash
npm run adf -- agents     # starts the daemon in the background if needed
```

(`npm run daemon` runs it in the foreground instead.) Then:

```bash
curl http://127.0.0.1:7385/health

# protected REST routes use the daemon access token
TOKEN="$(npm run -s adf -- daemon token)"

# load an agent you have reviewed, by path, then talk to it by handle
curl -X POST http://127.0.0.1:7385/agents/load \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"filePath":"/absolute/path/to/example.adf"}'

npm run adf -- chat example-agent "Hello from the CLI"
npm run adf -- events example-agent
```

The CLI is a client for the running daemon; the daemon API defaults to `http://127.0.0.1:7385` (override with `ADF_DAEMON_URL` or `--url`). Protected REST routes require a bearer credential; `adf` reads the local daemon token automatically. Browser Studio uses its own cookie session after local launch or approved pairing. Public discovery, pairing and static browser routes have separate guards; see [API authentication](docs/daemon/api-guide.md#base-url-and-authentication). See the [daemon quick start](docs/daemon/getting-started.md).

Run `npm run adf` with no command for the terminal app. It lists all agents and has chat with any agent or any of its loops (an agent's separate chat sessions, such as an inner loop that consolidates memory every night), approvals, files, schedules and live events. See the [terminal app guide](docs/cli/terminal-app.md); `npm run tui:mock` tries it without a daemon.


### Build and test

```bash
npm run build      # production build
npm run package    # platform artifacts via electron-builder

npm run typecheck
npm run lint
npm test               # full Vitest suite
npm run test:lifecycle # lifecycle, dispatch, shutdown, recovery
```

## Motivation

AI agents read on your behalf, write on your behalf, remember things
for you, and increasingly decide things for you. Almost every major
one is owned by the platform that runs it. I think users should own
software that holds their context and influences their conclusions.

Portability does not solve this completely, but any solution requires
it. Your photos in iCloud feel like yours because you can download
them and leave. If an agent's memory, instructions, and history are
available only through someone else's API, you do not own the agent.

ADF defines what an agent consists of. If an agent is a file with a
defined shape, any runtime that implements the spec can run it, the
same way any photo viewer can open a JPEG.

<details>
<summary><b>History</b></summary>

ADF started smaller. The idea was a document that comes with its own
agent attached, shipped together, so the agent knows the document's
history and can act on it. The first version was a zip with four files:
an agent config, a working document, the agent's private memory, and a
chat log. SQLite turned out to be a better container.

Once a few agents existed as files on one machine, the next question was
how they talk to each other. That became ALF, a small protocol for
asynchronous messaging between agents that don't share a host.

The format is not intended to limit what an agent can do. Most of the
runtime work has gone into primitives, controls, and security gates,
so an agent can be configured in almost any direction. The cost is
that setting one up takes more thought up front. Once an agent is set
up, you copy or share it by copying a file.

I don't know if ADF is the standard anyone settles on. It does show that
an open, interoperable primitive for agents is buildable, and that every
agent being permanently tied to the platform that made it isn't
inevitable.

</details>

## Documentation

[What ADF Studio can do](docs/CAPABILITIES.md) is the full
capability catalogue. Part 1 describes the features; Part 2 describes the
mechanisms.

| Start here | Reference |
|---|---|
| [Getting Started](docs/getting-started.md) | [ADF spec v0.2](ADF_SPEC_v0.2.md): the file format |
| [ADF Studio tour](docs/ADF_STUDIO_DOCS.md) | [ALF spec v0.1](ALF_SPEC_v0.1.md): the agent communication protocol |
| [Core Concepts](docs/core-concepts.md) | [Identity spec v0.1](docs/design/ADF_IDENTITY_SPEC_v0.1.md): DIDs, envelopes, attestations |
| [Mesh view guide](docs/guides/fleet-map.md) | [ADF CLI](docs/cli/index.md), [terminal app](docs/cli/terminal-app.md) and [HTTP API](docs/daemon/http-api.md) |
| [Creating agents](docs/guides/creating-agents.md) | [Tools catalog](docs/guides/tools.md) |
| [Browser Studio](docs/guides/studio-web.md) | [Shared Studio backend](docs/guides/studio-backend.md) |
| [Daemon quick start](docs/daemon/getting-started.md) | [Security architecture](docs/guides/security-architecture.md) |
| [Local models](docs/guides/local-models.md) | [Network traffic](docs/NETWORK.md) |
| [Use an agent in other apps](docs/cli/connect.md) | [Compute and network limits](docs/guides/compute.md) |

The full guide index is in [`docs/`](docs/index.md): messaging, code execution, MCP integration, compute, serving, timers, triggers, memory management, and more. Every guide is also fetchable as raw markdown, so agents can read their own documentation.

## Repository layout

- **`ADF_SPEC_v0.2.md`**: the file format specification.
- **`ALF_SPEC_v0.1.md`**: the agent communication protocol specification.
- **`src/main/`**: the runtime, daemon, CLI, providers, tools, mesh, and IPC.
- **`src/renderer/`**: the Studio UI, shared by the desktop app and Browser Studio.
- **`src/preload/`** and **`src/web/`**: the desktop and browser transports for that UI.
- **`src/shared/`**: types, constants and utilities used by all of the above.
- **`packages/cli/`**: README and metadata of the npm package.
- **`registry/`**: the agent files bundled with the app ([registry](registry/README.md)).
- **`skills/`**: the skill catalog.
- **`scripts/`**: build, release, documentation and performance scripts.
- **`docs/`**: guides for using ADF Studio and building agents.
- **`tests/`**: test suite.

## Status

This is an early public release. The format and APIs may change. The
runtime, daemon, CLI, and Studio are all in active development in this
repository. Its structure may also change.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). All contributions require DCO
sign-off (`git commit -s`). Documentation changes follow the
[docs style guide](docs/STYLE.md).

## Security

See [SECURITY.md](SECURITY.md) for vulnerability disclosure.

## License

MIT. See [LICENSE](LICENSE).

---

Created and maintained by Christian Balevski.
