---
type: guide
description: Where agents run commands — shared/isolated/external containers and host access, approval policies, security posture
see_also:
  - mcp-integration.md — where MCP servers run relative to containers
---

# Compute Environments

ADF agents can execute commands in an authorized set of compute environments: the **shared container**, an **isolated container**, registered **external Docker/Podman containers**, and the **host machine**. Each agent has an allowlist and one default environment.

For a task-oriented workflow for visible GUI applications, file transfer, and screenshot validation, see [Desktop Applications with Isolated Compute](../knowledge/desktop-apps.md).

## Environments

ADF-managed Podman is the recommended configuration because Studio owns setup, lifecycle, agent assignment, workspaces, and rebuilds. External Docker/Podman targets and direct host access are advanced options: the user owns their availability, lifecycle, and security posture.

![Settings → Compute showing the Managed Podman containers card: a container table with the shared adf-mcp container running and two stopped per-agent containers, status and assignment columns with per-row actions, a Podman-ready indicator, and the default container configuration (base image, system packages, VM CPUs and memory) below.](../assets/screenshots/settings-compute.png)

### Shared Container (`adf-mcp`)

The shared container starts on app launch and is always available when Podman is running. **This is the default installation environment for local MCP servers without agent isolation** — the ones an agent installs with `mcp_install` and the ones you add yourself in Settings alike. Host is a deliberate per-server choice in either case (or, for every server, the owner's explicit **MCP servers on the host**; see [below](#mcp-server-execution-location)), and the few curated registry servers that cannot work containerized declare it up front (see the [MCP integration guide](mcp-integration.md#run-location)).

- **Scope:** All agents share one container
- **Workspace:** `/workspace/{agentId}/` — each agent gets its own directory
- **Use case:** MCP server execution, shared utilities, inter-agent file exchange via the shared filesystem
- **Network:** Network-isolated from other agents' containers (new containers only — see [Security Considerations](#security-considerations))
- **Risk level:** Low — agents can see each other's workspace directories but the container itself is isolated from the host

### Isolated Container (`adf-{name}-{shortid}`)

Setting `compute.enabled` to `true` makes a dedicated container available on demand. The first isolated command, transfer, MCP connection or Computer tab request starts it. An isolated MCP server that connects at startup counts as immediate use. Servers pinned to `shared` still run in `adf-mcp`. Loading an agent or reading its tool descriptions alone does not start a container.

- **Scope:** One container per agent
- **Workspace:** `/workspace/` — the agent owns the entire workspace
- **Use case:** Agents that need a clean environment, custom packages, or shouldn't interfere with other agents' MCP servers
- **Network:** Network-isolated from other agents' containers (new containers only — see [Security Considerations](#security-considerations))
- **Risk level:** Low — fully isolated from other agents and the host
- **Lifecycle:** Container persists across agent restarts (stopped, not removed). Rebuild for a clean slate: the container is deleted and a fresh one is provisioned right away. If provisioning fails, the container list keeps a "Setup failed" row with the error; Rebuild retries, Remove clears it.
- **Not ready yet:** the Computer tab opens in every state and says what the container is doing (setting up, starting, stopped, setup failed) until the desktop is up. The agent's `compute_exec` gets the same state in plain words instead of a shell error; a missing or stopped container is brought back on the next command. A failed setup is retried after the agent is reloaded or when you choose Rebuild.

### Scheduling and idle shutdown

Each Studio runtime or daemon schedules its agents together. Two isolated containers can start at once by default. Other starts wait in order. The shared MCP container runs independently and is never stopped by the idle policy. External containers and host commands are unaffected.

After 15 minutes without use, ADF stops an isolated container only if Podman reports just its init and keepalive processes and no other runtime claims it. Commands, transfers, MCP servers, background processes and a running desktop keep the container alive. Uncertain process or ownership information defers shutdown. A stop preserves the writable filesystem. The next request starts the same container. Use `compute.browser: false` for headless workers that should be able to sleep between commands.

Set these optional environment variables on the runtime process before launch. They apply on macOS, Windows and Linux.

| Variable | Default | Effect |
| --- | --- | --- |
| `ADF_COMPUTE_MAX_STARTS` | 2 | Concurrent isolated starts, from 1 to 64 |
| `ADF_COMPUTE_MAX_RUNNING` | 0 | Maximum isolated environments admitted by this runtime, including starts in progress. Zero disables the cap. When full, stop an unused container or retry after idle shutdown. |
| `ADF_COMPUTE_IDLE_MINUTES` | 15 | Idle interval in whole minutes, up to 1440. Zero disables automatic stops. |

### Local environment image

On first creation, ADF builds a local Podman image with the configured system packages and uv. New shared and per-agent containers reuse that image. The build starts with the configured base image and never reads a running container, agent workspace, credentials or MCP installations. Agent-specific pip packages remain in that agent's container. A change to the local base image ID or installation recipe selects a new image. An image older than seven days is rebuilt before a new container uses it, and Rebuild always reinstalls current packages. If an expired image cannot be refreshed, for example offline, ADF uses it as it is. ADF removes its replaced and expired images once no container uses them. Existing containers keep their current contents. If the builder is unavailable ADF installs the same dependencies inside each new container.

### External Docker/Podman Container

A user-owned, already-running container registered in Settings > Compute. ADF may execute commands in it, but never starts, stops, rebuilds, provisions, or removes it.

- **Scope:** Explicitly granted per agent
- **Workspace:** Configured when the target is registered
- **Use case:** Existing development containers, specialized dependencies, or remote Docker contexts added in the future
- **Agent-facing name:** A safe alias such as `docker-python-tools`; raw container IDs are not exposed
- **Lifecycle:** Entirely user managed

### Host Machine

Direct execution on the host operating system. Requires both `compute.host_access` on the agent config AND **Host access** in Settings > Compute > Advanced (the Settings side is owner-only — not agent-writable; ask your principal).

- **Scope:** Full host access with the user's OS privileges
- **Workspace:** `~/.adf-studio/workspaces/{agentId}/` (default working directory for `compute_exec`)
- **Use case:** Agents that need access to host resources, local services, or hardware
- **Risk level:** **High** — see [Security Considerations](#security-considerations)
- **Two-level gate:** If either the agent or runtime setting is off, host is unavailable. ADF never silently falls back from an unavailable default.

In **Agent → Config → Compute**, **Host machine** is directly below the managed
containers; only external containers are folded under **Advanced**, which is hidden
when none are registered. The panel names the runtime's machine, which may be a
remote server. Checkboxes control which environments the agent may use. Beside
each environment, the panel shows only runtime status and blockers, including
when unchecked. Starting a container or resolving a runtime blocker does not
check the agent's permission box. A stopped managed container offers **Start**;
missing Podman, setup failures, and external
targets link to that runtime's Compute settings. **Review host access** asks before
enabling the existing runtime host-access setting. It does not grant other agents
host access. Templates show permissions without live container status.

Status refreshes when the panel opens or the window returns to view, and container
phase changes update it live. **Refresh status** checks again explicitly. If the
command tool is disabled or hidden, **Enable and show compute_exec** updates its
existing tool entry while keeping its approval setting. Compute target changes
are read live by the runtime; no agent restart is needed for command targeting.

## Configuration

Compute settings are per-agent in the agent config:

```json
{
  "compute": {
    "enabled": true,
    "host_access": false,
    "allowed_targets": ["isolated", "shared", "target-python"],
    "default_target": "isolated",
    "packages": {
      "pip": ["requests"]
    }
  }
}
```

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `false` | Create an isolated container for this agent |
| `browser` | `true` | Run the visible desktop (X server, Openbox, tint2, PCManFM, noVNC, managed Chromium) in the isolated container and show the Computer tab; `false` = headless-only |
| `host_access` | `false` | Allow host machine execution |
| `allowed_targets` | legacy defaults | Built-in names and registered external target IDs this agent may use |
| `default_target` | first available | Environment used when `compute_exec.target` is omitted |
| `packages.pip` | — | Python packages to install in the managed isolated container |

npm packages belong to the JavaScript sandbox (`code_execution.packages`), not the container.

To request an isolated container from the loop: `sys_update_config({ path: "compute.enabled", value: true })`. Config writes from the LLM loop are HIL-gated — see [sys_update_config](tools.md#sys_update_config).

When no compute config is set, agents still have access to the shared container (via `compute_exec` and `fs_transfer`) as long as Podman is running.

### Container memory limit

Each ADF-managed container is limited to 4096 MB by default, set under Settings → Compute → Container memory (`containerMemoryMb`). `0` turns the limit off. However it is set (Settings, `PATCH /settings`, a hand edit), the value must be 0 or a whole number from 512 to 32768, as a number or a string of digits. Anything else that is set, including `null`, gets the default with a logged warning, and Settings shows the default; leaving the field saves it in place of the invalid value. A change applies the next time a container is created, started or reused, without recreating it. Where the cgroup memory controller is not available, the limit is skipped and a warning is logged.

When a container reaches its limit, the kernel kills a process in it. No swap is available beyond the limit. Existing containers get the limit on their next use after an upgrade. A process that already has pages in swap can be killed later, when it touches those pages, even though the update succeeded. ADF does not detect or report these kills.

The limit does not protect a Podman machine with 4 GB of memory or less at the default: one container can still use all of it. Lower the limit to protect a small machine. On Windows (WSL), the machine's CPUs and Memory settings have no effect: WSL sizes the machine, by default to half this computer's memory.

`podman inspect` can stay stale after `podman update` (on a stopped container, and on Podman before 5.1). Then the update repeats when the container is next started or found stopped, which is harmless, and `0` lifts such a limit only when the container restarts.

## Tools

Two tools interact with compute environments. Both are disabled by default — request them via `tools.compute_exec.enabled` / `tools.fs_transfer.enabled` (HIL-gated: your principal approves).

### compute_exec

Execute shell commands. Has `restricted: true` by default — authorized code can call it directly, while LLM loop calls get automatic HIL approval if the tool is enabled.

```
compute_exec({ command: "ls -la", target: "shared" })
```

**Parameters:**
- `command` — shell command (passed to `sh -c`)
- `target` — optional safe alias from this agent's allowlist; shown only when more than one environment is authorized
- `timeout_ms` — execution timeout (default 30s, max 120s)

### fs_transfer

Transfer files between the VFS (`adf_files`) and supported managed environments. External containers are not file-transfer endpoints in this release.

```
fs_transfer({ from: "vfs", to: "isolated", path: "data.csv" })
fs_transfer({ from: "shared", to: "vfs", path: "output.json" })
```

**Parameters:**
- `path` — file path (relative to workspace)
- `from` / `to` — different endpoints from `'vfs'`, `'isolated'`, `'shared'`, or `'host'`
- `path` — relative source path
- `save_as` — optional destination path

## Target Resolution

When `compute_exec.target` is omitted, the configured `default_target` is used. With multiple allowed environments, the agent may explicitly choose another alias. With one allowed environment, the target field is omitted from the tool schema entirely.

If the selected or default target is unavailable, the tool fails closed. It never redirects a command to another container or to the host.

## MCP Server Execution Location

Each MCP server can be individually assigned to run in a specific environment. In the agent config UI under **Compute > MCP server location**, each server shows where it runs. Click the location to change this agent's choice: Isolated (when the agent has an isolated container), Shared, Host, in turn. The click changes only the agent's config; it never changes the runtime's settings.

The location shown is the effective one: the agent's choice AND the runtime's approval. A server set to Host runs on the host only when **Host access** is on in Settings > Compute > Advanced, and the agent has `compute.host_access` or the server is in **Approved servers** for its package. Otherwise it shows (and runs in) its container, with **Allow** beside it. Allow names what is missing in its tooltip, asks first (**Allow host access**), then turns Host access on and, for an agent without `compute.host_access`, approves the server for its package.

This is stored as `run_location` on the MCP server config (`'host'`, `'shared'`, or `undefined` for default) — dot-path form `mcp.servers.<name>.run_location`. Changes require an agent restart to take effect.

`undefined` is what a freshly installed server carries, and it means *containerized*: the agent's isolated container when it has one, the shared container otherwise. `'shared'` is stronger than the default — it **pins** the server to the shared container even for an agent that has its own isolated one.

**MCP servers on the host:** the owner can skip the container for MCP servers altogether with **MCP servers on the host** in Settings > Compute > Advanced (`compute.mcpOnHost`). Turning it on asks for an explicit acceptance (a checkbox, then **Run on the host**) and turns on **Host access** with it; it applies only while Host access is on. Then every server runs on the host, including servers agents install, except a server pinned to `'shared'`, and every server of an agent with its own isolated container (`compute.enabled`): those keep the usual rules, even if the agent sets a server to `'host'` itself. It is recorded in the file's effective-runtime snapshot (`adf_meta['adf_effective_runtime']`) as `compute.mcp_on_host`. Agents cannot turn it on: it is the owner's setting, not the agent's config.

**When Podman isn't set up:** a containerized server that can't start because Podman is missing, a prerequisite such as WSL is missing, or its machine is not set up or not running, gets the status **Compute unavailable** (`needs_compute`), and the agent's `mcp_install` / `mcp_restart` result says so. It never falls back to the host. Studio then shows a sheet with three choices: **Set up Podman** (the same steps as the setup wizard in Settings > Compute), **Run <server> on the host** (a per-server host grant that also turns on Host access, asked first), or **Run all MCP servers on the host…** (the option above, offered only when it would move the server). Once one is done, the servers reconnect. The sheet opens by itself once per server for the open agent, from **Set up** on the server's row in the agent's config, and from Connect or Reconnect in Settings > MCP servers.

**Runtime fallback:** If host access is disabled in Settings after a server was configured to run on host, the server silently falls back to running in the container (shared or isolated) on the next agent restart. The `run_location: 'host'` preference is preserved in the config but the runtime routing ignores it when host access is off. No error is raised — the server simply runs in the container instead.

## Approval Policies

`compute_exec` has `restricted: true` by default. When the tool is also `enabled`, LLM loop calls get automatic HIL. Authorized code can call it freely. Three ways to handle approvals:

### 1. Manual (UI Dialog)

When the LLM loop calls `compute_exec`, the call pauses and shows an approval dialog in the UI. The user can inspect the command and approve or reject.

### 2. Trigger Lambda (Automated Policy)

Set up an `on_task_create` trigger that auto-approves or rejects based on the command:

```json
{
  "on_task_create": {
    "enabled": true,
    "targets": [{
      "scope": "system",
      "filter": { "tool": "compute_exec" },
      "lambda": "lib/policies.ts:reviewComputeExec"
    }]
  }
}
```

```javascript
// lib/policies.ts
async function reviewComputeExec({ task }) {
  const args = JSON.parse(task.args)
  const cmd = args.command.split(/\s+/)[0]
  const blocked = ['rm', 'shutdown', 'reboot', 'dd', 'mkfs']
  if (blocked.includes(cmd)) {
    await adf.task_resolve({ task_id: task.id, action: 'reject', reason: `Blocked command: ${cmd}` })
  } else {
    await adf.task_resolve({ task_id: task.id, action: 'approve' })
  }
}
```

### 3. Authorized Code

Code running from an authorized file can call `compute_exec` directly without HIL, since `restricted` tools are freely available to authorized code. See [Authorized Code Execution](authorized-code.md).

## Security Considerations

### Shared Container

- **Cross-agent visibility:** All agents share `/workspace/`. Agent A can read/write Agent B's files at `/workspace/{agentB-id}/`. This is by design — agents are assumed to be under the same operator's control. If isolation is needed, use isolated containers.
- **MCP interference:** A command in the shared container can affect running MCP server processes. Agents cannot kill each other's MCP servers directly (PIDs are managed by the runtime), but resource exhaustion is possible.
- **No host access:** The container has no mounted host volumes and cannot reach the host filesystem.
- **Network isolation from other containers:** A new shared container is firewalled from other agents' containers on the bridge — see [Network isolation between containers](#network-isolation-between-containers).

### Isolated Container

- **Full isolation from other agents.** No shared filesystem, no shared processes.
- **Network isolation from other containers:** A new isolated container is firewalled from other agents' containers on the bridge — see [Network isolation between containers](#network-isolation-between-containers).
- **Pre-installed packages** (`compute.packages`) run inside the container with no host access.
- **Container persistence:** Containers are stopped (not removed) on agent stop. State persists across restarts. Use the container rebuild action in the UI for a clean slate.

### Host Access — Critical Security Implications

**An agent with host access and either `compute_exec` or `mcp_install` should be treated as having full, unrestricted access to the machine.** Specifically:

- **Config self-modification:** The agent can read and modify its own `.adf` file directly on the host filesystem, bypassing all config locks, tool restrictions, and policy controls. `locked_fields`, `restricted` flags, and disabled tools are only enforced by the runtime — direct file access circumvents them entirely.
- **Cross-agent access:** The agent can read and modify any other `.adf` file on disk, injecting tools, triggers, or instructions into other agents.
- **Credential access:** The agent can read `~/.adf-studio/` settings files, potentially accessing stored API keys and MCP credentials.
- **System access:** Full OS-level access with the user's privileges — filesystem, network, processes, installed software.
- **MCP escape hatch:** Even without `compute_exec`, an agent with `mcp_install` and host access can install a bash/shell MCP server and achieve the same level of access.

**Recommendations:**
- Only enable `host_access` for agents you fully trust
- Keep `restricted: true` on `compute_exec` (the default) to get HIL review on host commands from the LLM loop
- Consider using `on_task_create` trigger lambdas to enforce command policies
- Prefer isolated or shared containers when host access isn't strictly necessary
- Monitor the agent's activity via `adf_logs` and the audit trail

### Network isolation between containers

All managed containers — the shared container and every isolated container — share Podman's default bridge. On the macOS Podman machine a per-container network has no outbound route, so the shared bridge is what gives each container reliable outbound internet. Previously that also meant any container could reach any other container by its bridge IP.

New containers close that path. Each managed container brings up an nftables rule set at startup (via a `NET_ADMIN` capability) that drops **new inbound** connections arriving from sibling containers on the bridge, while allowing loopback, established and return traffic, and the host-loopback port-forward that publishes the noVNC viewer. Because each container enforces this on its own inbound path, one agent cannot reach another agent's container, and a misbehaving agent can at most re-expose *itself* — never a peer. Outbound internet and the Computer-tab viewer are unaffected.

This is peer isolation on a shared bridge, not separate networks, and it does not change the host boundary. It applies only to containers **created after** this change. A container created earlier keeps the old behavior — reachable by sibling containers — until it is rebuilt. Rebuilding erases the container's workspace files, installed packages, and browser session/profile, so gaining the isolation on an existing container is the user's deliberate choice, not automatic.

### Defense Layers by Environment

| Control | Shared | Isolated | Host |
|---------|--------|----------|------|
| Container isolation from host | Yes | Yes | **No** |
| Agent isolation from other agents | No (shared filesystem) | Yes | **No** |
| Network isolation from other containers | Yes (new containers) | Yes (new containers) | n/a |
| `restricted` enforcement | Yes | Yes | Yes (but bypassable via direct file access) |
| `locked_fields` enforcement | Yes | Yes | Yes (but bypassable via direct file access) |
| Config lock integrity | Yes | Yes | **No** (agent can edit .adf file) |
| Tool restriction integrity | Yes | Yes | **No** (agent can edit .adf file) |

## Inter-Agent File Sharing

The shared container's filesystem provides a natural channel for agents to exchange large files without encoding them into messages:

1. Agent A stages a file: `fs_transfer({ path: "report.pdf", direction: "stage", target: "shared" })`
2. Agent A notifies Agent B via `msg_send` with the path
3. Agent B ingests the file: `fs_transfer({ path: "report.pdf", direction: "ingest", target: "shared" })`

This avoids the size and encoding overhead of passing binary data through the messaging system.
