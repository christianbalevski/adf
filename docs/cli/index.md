# ADF CLI

The ADF CLI runs your ADF agents from a terminal, with no desktop app. One
executable, `adf`, provides these entry points:

| You type | You get |
|---|---|
| `adf` | The **terminal app**: lists all agents. Chat with an agent or one of its loops, approve tool calls, edit files, schedule work, view live events. |
| `adf web` | Opens **Browser Studio** already signed in to this computer’s daemon. No desktop app required. |
| `adf <command>` | One-shot commands for scripts and quick checks: `adf agents`, `adf chat agent-1 "hi"`, `adf identity`, `adf new`. `adf help` lists them. |
| `adf daemon …` | The **daemon**, the background process that runs the agents. `adf` starts it for you; `adf daemon status \| stop \| restart \| logs \| token` manage it. |

The terminal app, Browser Studio and one-shot commands are clients of the
daemon. Quitting a client leaves the agents running.

## Install

`adf` requires Node.js `^22.23.4 || ^24.22.1 || ^26.12.1`; see
[Node.js versions](#nodejs-versions).
Native modules (SQLite, the OS keychain) come as prebuilt binaries for
Windows, macOS (arm64, x64) and Linux (x64, arm64, glibc), so no compiler is
needed.

```bash
npm i -g @agentdocumentformat/cli
adf
```

The first `adf` starts the daemon in the background and opens the terminal
app with a welcome checklist. Continue with [Getting started](getting-started.md).

**`EEXIST` on install?** The package used to be called
`agent-document-format`, which also installed an `adf` command. npm refuses to
overwrite it:

```text
npm error code EEXIST
npm error path …/bin/adf
npm error EEXIST: file already exists
```

Remove the old package, then install again:

```bash
npm uninstall -g agent-document-format
npm i -g @agentdocumentformat/cli
```

## Upgrade

```bash
npm i -g @agentdocumentformat/cli@latest
adf daemon restart
```

The daemon keeps running across upgrades, so it keeps running the old code
until you restart it. `adf --version` prints the installed version,
`adf daemon status` the one the running daemon reports.

## Node.js versions

`adf` and the daemon run on the Node.js on your system. The package's
engine declaration and the runtime check both require
`^22.23.4 || ^24.22.1 || ^26.12.1`: Node.js 22.x from 22.23.4,
24.x from 24.22.1, or 26.x from 26.12.1.
Earlier releases, and every 23.x and 25.x, ship a Brotli decoder with an
out-of-bounds write ([CVE-2026-111497](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)),
and the daemon decodes Brotli it did not produce: web responses agents fetch
(`Content-Encoding: br`) and audit history inside `.adf` files you import.
On such a release every `adf` command exits with
`ADF refuses to run on Node.js …` and changes nothing. There is no override.
Node.js 27 and later are refused the same way until ADF is tested on them.

npm v0.8.3 and earlier declared `engines.node: ">=22"` and had no runtime
check; v0.8.4 and later declare the range above and refuse other releases.

The check is the version number plus the fixed decoder's
new error code, so a distribution package that backports the fix under an
older version number is refused too; use a build from [nodejs.org](https://nodejs.org) or your
vendor's current release. After upgrading Node.js, restart a daemon that was
already running (`adf daemon restart`): it keeps the runtime it started with.

ADF Studio (the desktop app) does not use the Node.js on your system. It
runs on its own bundled Electron runtime (Electron 43, Chromium 150), whose
Brotli decoder is Chromium's and has the fix, and starts its daemon on that
same runtime.

## Open Browser Studio

```bash
adf web
adf web --port 7485       # a different local daemon port
adf web --no-daemon       # require an already-running daemon
```

The launcher starts the local daemon if needed, then opens a one-use sign-in
link in your browser. It does not print an access token or require desktop
Studio. Automatic sign-in is local-only: remote URLs and unrecognized
forwarded ports use [browser pairing](remote-daemon.md#browser-studio-on-another-device)
instead. A saved default CLI remote does not select the browser launch target.
`--url <local-daemon-url>` is an alternative to `--port`; it must name a known
local daemon.

See the [Browser Studio guide](../guides/studio-web.md) for shared UI behavior,
browser limitations and authentication.

## Studio and the CLI

ADF Studio and the CLI are clients of the same daemon. They share settings,
owner identity and agents on this computer and can run side by side.

An older Studio (0.7.x, or 0.8.x set to Inside Studio) runs agents in its own
process. `adf` refuses to start a daemon while it runs on the same settings:
update Studio or quit it first. See
[Studio backend](../guides/studio-backend.md) and
[Studio at the same time](troubleshooting.md#studio-at-the-same-time).

## Guides

- [Getting started](getting-started.md): first run, identity, a model, your first agent
- [Browser Studio](../guides/studio-web.md): local browser launch and pairing from another device
- [Terminal app](terminal-app.md): layout, views, keys, chat, approvals, mouse and copy/paste
- [Loops and timers](loops-and-timers.md): inner loops (side loops) and running them on a schedule
- [Identity and security](identity-and-security.md): owner identity, keychain, daemon token, locked credentials
- [Models and providers](models-and-providers.md): API keys, Claude, ChatGPT and Grok sign-in, per-loop models
- [Local models](../guides/local-models.md): run models on this computer (`adf models`, `/models`)
- [Channels](channels.md): Telegram, Discord, Slack, email, WhatsApp
- [MCP servers](mcp.md)
- [Use an agent in another app](connect.md): Claude Code, Codex, Cursor
- [Agent settings](agent-settings.md): instructions, tools, compaction, media limit, model, config
- [Compute](../guides/compute.md): containers, VMs, external servers and network limits (`adf compute`, `/compute`)
- [Templates and skills](templates-and-skills.md)
- [Files](files.md): the agent's document, mind and files
- [Context](context.md): what fills a loop's context window
- [Remote daemon](remote-daemon.md): terminal/browser pairing, SSH tunnel, device tokens and TLS proxy
- [Troubleshooting](troubleshooting.md)
- [Reference](reference.md): every command, flag, environment variable, slash command and key (generated)

For the daemon itself (HTTP API, operations, runtime) see the
[daemon docs](../daemon/index.md).

## From a source checkout

`npm run adf -- <args>` runs the same CLI from the sources (`npm run adf`
alone opens the terminal app; `npm run tui:mock` runs it against an
in-memory mock daemon, no daemon or model needed).

For Browser Studio in this source build, compile the shared renderer first:

```bash
npm run build:web
npm run adf -- web
```

`npm run build:npm` includes the browser assets in the CLI package. A daemon
still running an older build must be updated and restarted before it can serve
this browser client.
