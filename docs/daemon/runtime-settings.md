# Daemon Runtime Settings

The ADF daemon does not require Studio to configure runtime settings. Studio can edit them, and the daemon can also run from a JSON file that you create and maintain directly.

The daemon settings file controls process-level runtime behavior: providers, tracked directories, review state, MCP registrations, adapter registrations, compute defaults, mesh settings, and shared prompt text. Agent-specific behavior is stored in each `.adf` file.

## Configuration Paths

You can configure the daemon in four ways:

1. The terminal app (`adf`): `/provider add`, `/login`, `/track`, `/channels`, `/mcp`, and its settings views.
2. The HTTP API: dedicated routes (`/runtime/providers`, `/tracked-dirs`, …) and the generic `/settings` endpoints.
3. Write a JSON settings file and start the daemon with `ADF_DAEMON_SETTINGS=/path/to/settings.json` (or `adf daemon --settings <file>`).
4. Reuse the default Studio settings file, so Studio and the daemon share providers, MCP, adapter, compute and tracked-folder settings.

For a server, use a dedicated file:

```bash
ADF_DAEMON_SETTINGS=/srv/adf/settings.json adf daemon
```

When `ADF_DAEMON_SETTINGS` is not set, the file is `adf-settings.json` in the
user data directory (`ADF_USER_DATA_DIR`, else `ADF Studio` when it holds
Studio's settings, otherwise `adf-studio`, under `~/Library/Application
Support` on macOS, `%APPDATA%` on Windows, `$XDG_CONFIG_HOME` or `~/.config` on
Linux). For example, on macOS:

```text
~/Library/Application Support/ADF Studio/adf-settings.json
```

The same directory holds the daemon's access token (`daemon-token`), envelope
key and logs; see [Operations](operations.md#data-directory).

## Minimal Settings File

This is enough to start the daemon with one provider and one tracked directory. Replace placeholder values with real local paths and credentials. A key written into the file like this is stored as plain JSON; adding the provider through the daemon instead (`adf` › `/provider add`, or `POST /runtime/providers`) keeps the key in the daemon's secret store.

```json
{
  "providers": [
    {
      "id": "openai",
      "type": "openai",
      "name": "OpenAI",
      "baseUrl": "",
      "apiKey": "provider-api-key",
      "defaultModel": "model-id",
      "requestDelayMs": 0,
      "credentialStorage": "app"
    }
  ],
  "trackedDirectories": ["/path/to/agents"],
  "maxDirectoryScanDepth": 5,
  "reviewedAgents": [],
  "meshEnabled": true,
  "meshLan": false,
  "meshPort": 7295
}
```

The daemon reads this file at startup and reads it again when it has changed on disk. The settings HTTP API can also update it while the daemon is running. Some settings take effect only after a daemon restart, for example the compute policy and the network limits.

## Example Runtime Settings Shape

This example shows more of the settings that the daemon reads. The values are placeholders; omit sections you do not use.

```json
{
  "providers": [
    {
      "id": "provider-id",
      "type": "anthropic",
      "name": "Provider Display Name",
      "baseUrl": "",
      "apiKey": "provider-api-key",
      "defaultModel": "model-id",
      "params": [
        { "key": "provider_option", "value": "value" }
      ],
      "requestDelayMs": 0,
      "credentialStorage": "app"
    }
  ],
  "trackedDirectories": ["/path/to/agents"],
  "maxDirectoryScanDepth": 5,
  "reviewedAgents": ["agent-id"],
  "meshEnabled": true,
  "meshLan": false,
  "meshPort": 7295,
  "globalSystemPrompt": "",
  "toolPrompts": {},
  "compactionPrompt": "",
  "mcpServers": [
    {
      "id": "mcp-server-id",
      "name": "server-name",
      "type": "npm",
      "npmPackage": "mcp-server-package",
      "command": "node",
      "args": ["server.js"],
      "env": [
        { "key": "API_KEY", "value": "secret-value" }
      ],
      "managed": false,
      "credentialStorage": "app",
      "toolCallTimeout": 60
    }
  ],
  "adapters": [
    {
      "id": "adapter-id",
      "type": "telegram",
      "npmPackage": "",
      "managed": false
    }
  ],
  "compute": {
    "hostAccessEnabled": false,
    "hostApproved": [],
    "mcpOnHost": false,
    "machineCpus": 2,
    "machineMemoryMb": 2048,
    "containerMemoryMb": 4096,
    "containerImage": "docker.io/library/node:20-slim"
  }
}
```

## Provider Settings

Each provider entry has this shape:

| Field | Required | Description |
|-------|----------|-------------|
| `id` | Yes | Provider ID referenced by agent config, such as `openai` or `custom:local` |
| `type` | Yes | `anthropic`, `openai`, `openrouter`, `openai-compatible`, `claude-subscription`, `chatgpt-subscription`, or `grok-subscription` |
| `name` | Yes | Display name used in logs and usage tracking |
| `baseUrl` | Type-dependent | Required for `openai-compatible`; empty string for standard providers |
| `apiKey` | Type-dependent | API credential for API-key providers |
| `defaultModel` | No | Model used when an agent does not specify `model.model_id` |
| `params` | No | Extra provider parameters as string key/value pairs |
| `requestDelayMs` | No | Delay before each LLM request |
| `credentialStorage` | No | `app` for settings-file credentials or `agent` for per-ADF credentials |
| `apiKeyStorage` | No | `secret-store`: the key is stored in the daemon's secret store (OS keychain or the owner's passphrase file); `apiKey` in this file stays empty. Set by `POST /runtime/providers` (the terminal app's `/provider add`) |

`defaultProviderId` names the provider new agents use by default.

Subscription providers (`claude-subscription`, `chatgpt-subscription`,
`grok-subscription`) sign in instead of taking an API key: `adf auth login
claude|chatgpt|grok`, `/login` in the terminal app, or the `/auth/claude/*`,
`/auth/chatgpt/*` and `/auth/grok/*` endpoints (see
[subscription sign-in](api-guide.md#channels-mcp-servers-and-providers)). For
ChatGPT and Grok the daemon stores the session, and Studio uses it when it is
connected to that daemon.
Claude's session is the local Claude Code install's own, shared with Studio and
with Claude Code itself.

## MCP Settings

The daemon reads global MCP server registrations from `mcpServers`. Agents still opt into MCP servers from their own `.adf` config under `config.mcp.servers`.

Common MCP registration fields:

| Field | Description |
|-------|-------------|
| `id` | Settings-level registration ID |
| `name` | Server name used by agent MCP declarations |
| `type` | `npm`, `uvx`, `pip`, or `custom` |
| `npmPackage` | npm package for npm-managed servers |
| `pypiPackage` | Python package for `uvx` or `pip` servers |
| `command` | Command for custom servers |
| `args` | Command arguments |
| `env` | App-level environment variables |
| `managed` | Whether the package is managed by ADF |
| `credentialStorage` | `app` or `agent` |
| `toolCallTimeout` | Per-server timeout in seconds |

If an agent declares a server that is not registered and has no source metadata, the daemon skips that server and continues loading the agent.

## Adapter Settings

The daemon reads global channel adapter registrations from `adapters`. Agents still enable adapters from their own `.adf` config under `config.adapters`.
Built-in adapter registrations for `telegram` and `email` are always available even when they are omitted from settings; settings only need to carry custom adapter registrations.

Adapter credentials are not settings. Every credential is stored in the agent's own `adf_identity` table under the purpose `adapter:{type}:{KEY}` (for example `adapter:telegram:TELEGRAM_BOT_TOKEN`), written by the agent via `set_identity`, by Studio's **Settings > Channels** page, by `/channels` in the terminal app, or by `PUT /agents/:id/adapters/credentials`. There is no app-wide credential store and no fallback: an adapter whose identity row is missing reports an error and stays stopped.

Common adapter registration fields:

| Field | Description |
|-------|-------------|
| `id` | Settings-level registration ID |
| `type` | Adapter type, such as `telegram` or `email` |
| `npmPackage` | External adapter package, if not built in |
| `managed` | Whether the package is managed by ADF |
| `env` | Deprecated. Kept in the type for old settings files, ignored at runtime |
| `credentialStorage` | Deprecated. Kept in the type for old settings files, ignored at runtime |

An adapter token left over in `env` from an older settings file is not migrated and not read. Reconnect the agent from **Settings > Channels** so the credential is stored in its `adf_identity`.

Built-in adapter types currently include `telegram` and `email`.

## Compute Settings

The daemon passes `compute` settings to `PodmanService`.

| Field | Description |
|-------|-------------|
| `hostAccessEnabled` | Whether host compute routing can be used |
| `hostApproved` | MCP servers the owner approved for the host. Read-only apart from removing names: a name that a write adds is ignored with a logged warning. Use `hostApprovals` |
| `hostApprovedSources`, `hostApprovedCommands` | What each name was approved for: its package, and for an agent's own server a salted digest of the exact entry, by agent ID; `*` holds the package of an older approval, which still covers the other agents. Ignored in a write |
| `hostApprovals` | Write only: approval changes by name, `{"files": null}` to revoke, `{"files": {"source": "npm:pkg", "commands": {"AGENT_ID": "sha256:…"}}}` to approve. `adf compute approve` computes the digest. A revoke stops the servers that ran on the host by the approval before the write is answered. An older runtime ignores this field: compare the answer |
| `mcpOnHost` | Run MCP servers on the host instead of in a container, only while `hostAccessEnabled` is on. Excludes servers pinned to the container (`run_location: "shared"`) and every server of an agent with its own container (`compute.enabled`). Off by default; Studio turns it on (with Host access) only after the owner explicitly accepts |
| `containerPackages` | Packages installed in compute containers. Omit it to get the defaults (`src/shared/constants/compute-defaults.ts`: Python, Git, Chromium, the desktop/VNC stack, …). Packages in a list are installed in addition to the required ones: the daemon adds a missing required package to the list |
| `machineCpus` | CPU allocation for the Podman machine |
| `machineMemoryMb` | Memory allocation for the Podman machine |
| `containerMemoryMb` | Memory cap in MB for each ADF-managed container, default `4096`, `0` for no cap. Must be `0` or a whole number from `512` to `32768`, as a number or a string of digits; anything else that is set gets the default with a logged warning. Applied the next time a container is created, started or reused |
| `containerImage` | Base container image |
| `executionTargets` | Registered external containers, servers and VMs ([External containers, servers and VMs](../guides/compute.md#external-containers-servers-and-vms)) |
| `policy` | Workspace defaults, private backend, VM settings and pool limits ([Inventory and assignment](../guides/compute.md#inventory-and-assignment)). Read at daemon start |
| `networks` | The owner's network limits by agent ID ([Network limits](../guides/compute.md#network-limits-for-agents-and-templates)). Ignored in a write; use `adf compute network`, or `networkEdit` in a write. A change applies after the daemon restarts |

Agents can request isolated compute from their own `.adf` config. The daemon settings define the shared environment defaults and host access policy.

## Host Bindings

`hostStreamBindings` holds the owner's switch for each [host binding](../guides/tools.md#host-bindings): agent id, file path, binding id, and a keyed digest of the binding, or a note that the binding changed. It is changed only through `PUT /host-bindings` (Studio, `adf host-bindings`, `/host-bindings`). The settings routes neither show nor write it. An entry that is damaged or edited by hand allows nothing.

## MCP Server Access

`mcpServerAccess` holds which agent may use which [server of the settings](../guides/mcp-integration.md#allowing-an-agent-to-use-a-settings-server): agent id, file path, server name, which things of the owner the server held (names, no values), and a keyed digest of the variables and credential files the agent supplies; and what the owner revoked or rejected. It is changed only through `PUT /mcp-access` (Studio, `adf mcp-access`, `/mcp-access`). The settings routes neither show nor write it. An entry that is damaged or edited by hand allows nothing.

## Mesh Settings

| Field | Description |
|-------|-------------|
| `meshEnabled` | Mesh registration; on unless explicitly `false`. `adf network mesh enable\|disable` sets it. With `false`, loaded agents are not on the mesh: no messaging tools, no agent websites or `serving.api` routes on the mesh server, no outbound `ws_connections`, no mDNS or tailnet discovery |
| `meshServerEnabled` | The mesh HTTP server (agent websites, mesh delivery); on unless explicitly `false`. `adf network server start\|stop` sets it |
| `meshLan` | Let the mesh server also listen on this computer's private and Tailscale addresses, only on networks the owner allowed (it also does so when a `lan` or `public` agent loads) |
| `meshPort` | Mesh server port, default `7295`. When it is in use, the server takes the next free port |

Up to 0.7.8, a daemon with `meshEnabled: false` still served its agents' websites and `serving.api` routes and opened their `ws_connections`. To keep those, leave the mesh on and limit who can reach each agent with its `messaging.visibility`.

Environment variables override mesh binding:

```bash
MESH_HOST=127.0.0.1 MESH_PORT=7296 adf daemon
```

## Other Settings

| Field | Description |
|-------|-------------|
| `agentsFolder` | Default folder for new agents (`POST /agents/create` without `directory`); else `~/Documents/adf-agents` |
| `defaultTemplateId` | Template new agents start from (`POST /templates/:id/default`) |
| `sandboxMaxWorkers` | Ceiling on concurrent code sandbox workers across all agents. `0` or absent: half the CPU cores, from 4 to 32. A change applies within seconds, without a restart |
| `skillCatalogSources` | Skill catalog URLs the terminal app's `/skills add` browses |

## Live Settings API

With `ADF` and `H` set as in the [API guide](api-guide.md#quick-start)
(each settings REST request below needs the access token):

```bash
curl -s -H "$H" $ADF/settings                                  # all settings (secrets removed)
curl -s -H "$H" $ADF/settings/meshPort                         # one setting
curl -s -H "$H" -X PUT $ADF/settings/meshPort \
  -H 'Content-Type: application/json' -d '{"value":7296}'      # set one
curl -s -H "$H" -X PATCH $ADF/settings \
  -H 'Content-Type: application/json' -d '{"meshLan":false,"maxDirectoryScanDepth":4}'   # set several
```

Updates are written back to the settings file. Each named key's value is
replaced (a partial `compute` object merges). Provider keys read back as
`"__redacted__"`; writing that placeholder back keeps the stored key. Identity
and key material (`ownerDid`, `runtimeDid`, `trustedDaemonEncKeys`, and the
like) cannot be written over HTTP (`403`). Prefer the dedicated routes where
one exists: `/tracked-dirs` for tracked folders (it also updates the running
mesh and loads the folder's agents), `/runtime/providers` for API-key
providers. Some settings affect already-created runtime services only after a
daemon restart.

## Secret Handling

Providers added through the daemon (`POST /runtime/providers`, `/provider add` in the terminal app) keep their key in the daemon's secret store (the OS keychain, or the owner's passphrase file), never in this file. If you write the settings file manually, any `apiKey` or `env` values you put there are stored as plain JSON. Protect the file with normal filesystem permissions, or store credentials per agent (sealed in the agent's file) when that is the intended deployment model.

For headless deployments, use a dedicated daemon settings file and do not share a personal Studio settings file.
