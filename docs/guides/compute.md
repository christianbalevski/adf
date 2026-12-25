---
type: guide
description: Where agents run commands — shared/isolated/external containers and host access, approval policies, security posture
see_also:
  - mcp-integration.md — where MCP servers run relative to containers
---

# Compute Environments

ADF agents can execute commands in an authorized set of compute environments: the **shared container**, an **isolated container**, a **private VM**, registered **external containers, servers or VMs**, and the **host machine**. Each agent has an allowlist and one default environment.

For a task-oriented workflow for visible GUI applications, file transfer, and screenshot validation, see [Desktop Applications with Isolated Compute](../knowledge/desktop-apps.md).

## Environments

ADF-managed Podman is the recommended configuration because Studio owns setup, lifecycle, agent assignment, workspaces, and rebuilds. External Docker/Podman targets and direct host access are advanced options: the user owns their availability, lifecycle, and security posture.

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

### Warm pool

Set `ADF_COMPUTE_WARM` to a number from 1 to 8 on the Studio or daemon process to reserve that many **unused** environments. The default is 0. A first isolated start primes the pool in the background. Further starts can claim a matching spare by atomic rename. ADF never recycles an assigned disk, even after an agent is removed. The shared MCP container stays separate. Agents that have already used compute keep their original disks, and starting one leaves the spares for new agents unless the running cap needs the room.

The same start queue and running cap cover the pool. For example, with a cap of 5 and a pool of 2, three active agents leave room for two spares. Five leave no room. An in-progress spare can still take time to finish. A change of backend, image or package settings can cause a cold start instead. Idle shutdown applies to assigned environments. Unused spares stay warm until consumed or normal runtime shutdown, costing memory, disk and, for desktop containers, a loopback port. Start with one spare and measure the first command on **new** agents.

Podman labels cannot change after creation. To recover the owner of a renamed spare, ADF stores its random label, assigned name and agent identity under the local runtime lease directory in `compute/`. Keep that directory with the machine. After an abrupt crash, a container still named `adf.spare.<uuid>` is never adopted by another runtime. Once all runtimes are stopped, remove leftover spares by their exact names with `podman rm -f <name>`. A VM spare also leaves a disk, see below. Never remove an assigned environment to empty the pool.

### Firecracker and QEMU virtual machines

Select exact agent IDs on the machine that runs ADF. Each selected agent has a persistent Linux guest with its own workspace, package caches, credentials and browser profile. Podman runs the supervisor and stores the disk. Commands, file transfers, isolated stdio MCP, sign-in callbacks and the Computer tab use a private control connection. Firecracker uses [vsock](https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md). QEMU uses a dedicated TAP interface in the supervisor network namespace. Shared MCP stays in `adf-mcp`. Per-server shared pins, HTTP MCP, external targets and host grants keep their existing routing. Check those grants separately. A VM startup failure never grants another execution target.

**Prerequisites**

Use a local Linux Podman engine with cgroups and space for the build plus a 4 GiB writable disk per VM. On macOS and Windows, check inside the Linux machine with `podman machine ssh 'ls -l /dev/kvm /dev/net/tun'`. The ADF process and Podman CLI must use the same engine. Set `CONTAINER_HOST` to select a dedicated local engine if needed.

Choose one monitor explicitly. ADF checks the local supervisor image before launch. There is no automatic switch if a device is missing.

| `ADF_FIRECRACKER_VMM` | Build arguments after `build.mjs` | Linux engine requirements |
| --- | --- | --- |
| `firecracker` (default) | `/path/to/firecracker /path/to/kernel` | Usable group-readable and writable KVM device. Nested virtualization on desktop hosts. |
| `jailer` | `/path/to/firecracker /path/to/kernel /path/to/jailer` | KVM and permission to create device nodes, mount and chroot. Use a dedicated engine. |
| `qemu` | `--qemu /path/to/kernel` | TAP, nftables and network namespaces even offline. Software CPU emulation works without KVM. Allow extra CPU time and size the pool conservatively. |

Follow [Firecracker's setup instructions](https://github.com/firecracker-microvm/firecracker/blob/main/docs/getting-started.md) for verified Linux binaries matching the engine architecture. Use a compatible uncompressed arm64 kernel or x86_64 ELF vmlinux with built-in virtio block, net, vsock, ext4 and devtmpfs. QEMU on x86_64 requires virtio PCI and a PVH entry point or a bootable bzImage. Use the repository's Node version and dependencies. The script builds a clean context with the default compute packages, desktop and Mesa. Test on a disposable engine first.

```sh
export ADF_FIRECRACKER_VMM=jailer
node scripts/firecracker/build.mjs /path/to/firecracker /path/to/kernel /path/to/jailer
export ADF_FIRECRACKER_IMAGE=$(podman image inspect --format '{{.Id}}' localhost/adf-firecracker:local)
export ADF_FIRECRACKER_NETWORK=none
npx tsx scripts/firecracker/targets.ts --vm
npx tsx scripts/firecracker/smoke.ts
export ADF_FIRECRACKER_AGENTS='full-agent-id-one,full-agent-id-two'
export ADF_COMPUTE_WARM=1
```

The targets test runs a temporary daemon on loopback, registers a disposable Podman container, assigns it through the CLI, verifies a command inside the container and revokes access. With `--vm` it also saves the VM policy and checks a private workspace across a stop and restart. Omit `--vm` to test container routing alone on macOS, Linux or Windows. The smoke test additionally checks the guest desktop, MCP transport, file transfers and disk upgrades.

On Windows with a WSL2 Podman machine, this PowerShell example uses QEMU without nested KVM.

```powershell
$env:ADF_FIRECRACKER_VMM = 'qemu'
node scripts/firecracker/build.mjs --qemu C:\vm\kernel
$env:ADF_FIRECRACKER_IMAGE = podman image inspect --format '{{.Id}}' localhost/adf-firecracker:local
$env:ADF_FIRECRACKER_NETWORK = 'none'
npx tsx scripts/firecracker/targets.ts --vm
npx tsx scripts/firecracker/smoke.ts
$env:ADF_FIRECRACKER_AGENTS = 'full-agent-id-one,full-agent-id-two'
$env:ADF_COMPUTE_WARM = '1'
```

Launch the runtime from the configured shell. Enable isolated compute on the agent. Leave the browser enabled for the desktop or disable it for headless work. The smoke test uses a new temporary identity, checks repeated stdio MCP requests, binary transfers, Chromium, a screenshot, noVNC HTTP and WebSocket traffic, and disk persistence after a restart. Cold Chromium startup on nested virtualization can take minutes. Warm spares preboot the guest only. The managed browser uses Mesa llvmpipe for software WebGL. The smoke test checks WebGL 1 and 2 pixel readback. Rendering speed depends on the CPU.

For an optional OAuth test, set `ADF_SMOKE_DEX` to a local directory containing a verified Linux `dex` binary and its `web` assets for the engine architecture. For example, copy `/usr/local/bin/dex` and `/srv/dex/web` from the official `ghcr.io/dexidp/dex:v2.44.0` image. The smoke test runs a local Dex issuer with a disposable test identity, follows the authorization redirect through the MCP tunnel, exchanges the code over TLS and checks that the private token file survives restart. It needs no personal account. Hosted providers still need their own registered redirects and consent.

For a live OAuth test, install Chrome on the host and run the smoke test with `ADF_FIRECRACKER_NETWORK=public` and `ADF_SMOKE_LIVE_OAUTH=1`. This contacts [Duende’s hosted demo](https://demo.duendesoftware.com/) in a fresh browser profile using its public test identity. The guest checks OAuth state, exchanges the code using PKCE and calls UserInfo. No personal credentials are needed. The manual **Compute VM smoke** workflow supports the same test with the jailer via **live_oauth**. Regular PR jobs run offline guests.

To exercise Studio, run `npm run build` and `node scripts/firecracker/studio.mjs` with a disposable Podman engine. Use `xvfb-run -a node scripts/firecracker/studio.mjs` on headless Linux. The test uses a fresh Studio profile and a test keyring on headless Linux. It checks network policy confirmation, registers and inspects a real container and verifies the stopped state.

**Network and isolation**

- `none` is the default. There is no external route. QEMU keeps a private control link with the supervisor. Transfer or bake in offline packages. ADF forwards the desktop and sign-in callbacks through local loopback sockets, with no published Podman ports. Local users with access to loopback can reach the desktop while it is open.
- Set `ADF_FIRECRACKER_NETWORK=public` before creating an agent for online installs, sign-in and browsing. Run the same smoke test in this mode to exercise HTTPS, npm and pip. This requires bridge networking, TAP, nftables, IPv4 forwarding and an IPv4 resolver on the engine. The supervisor permits outbound public IPv4 TCP, UDP and ICMP, DNS to the engine resolver, and return traffic. It blocks direct access to private, link-local and reserved ranges. Public services can receive data from the guest. DNS can expose internal names. Keep sensitive networks and secrets separate.
- Each guest gets one vCPU and up to 2 GiB RAM, reserving 128 MiB below a configured Podman memory cap at creation. A 4 GiB cap is recommended for desktop work. Each transfer supports up to 256 MiB and 10,000 entries of regular files and directories. The supervisor has no shared npm or host directory mount. Both monitors run without effective capabilities. Firecracker disables its control API and keeps its seccomp filters. QEMU enables its process sandbox.
- On AppArmor engines, have the engine administrator review and load the dedicated profile with `sudo apparmor_parser -r scripts/firecracker/adf-firecracker-jailer.apparmor` before starting a jailed VM. Install it under `/etc/apparmor.d/` to persist it across engine restarts. ADF requests this profile only for the jailer and refuses to fall back to an unconfined container.
- The [upstream jailer](https://github.com/firecracker-microvm/firecracker/blob/main/docs/jailer.md) must match the Firecracker version. The jailed mode creates a fresh chroot on tmpfs for every boot and exposes the kernel, guest disk and control socket directory there. It grants the supervisor additional setup privileges including `SYS_ADMIN`, `MKNOD`, `SYS_CHROOT`, `CHOWN` and `DAC_OVERRIDE`. Only pin trusted supervisor images. Podman supplies the namespace and cgroup limits. The jailer cannot configure host patching, CPU mitigations or separation between tenants. Review [upstream host requirements](https://github.com/firecracker-microvm/firecracker/blob/main/docs/prod-host-setup.md) before deploying untrusted workloads.

**Stopping**

A stop ends the guest's programs, flushes its disk and then powers it off. This normally takes a few seconds and may take up to 60. If the guest does not confirm the flush in time, ADF stops it anyway and logs a warning that recent writes may be missing.

**Upgrades and rollback**

Each VM's disk is a Podman volume named `adf-disk-<uuid>`, separate from the supervisor container. To upgrade, build a new image, set `ADF_FIRECRACKER_IMAGE` to its ID and restart ADF. Each VM moves to the new image on its next start and keeps its disk. If the new image cannot boot the disk, ADF puts the previous VM back and reports its image ID, so do not delete the old image until your VMs have started. An upgrade replaces the supervisor, monitor and kernel. Packages and the control program inside the guest stay as they are on the disk. **Rebuild** in Settings gives the agent a new, empty disk from the current image.

An upgrade is refused while another ADF runtime uses the VM. Monitor and network mode are pinned at creation. To change those, export needed data with `fs_transfer` under the original settings and remove the VM. Images and VMs built before disks were separate cannot be upgraded: export the data under the original image, then build a new image and VM.

Removing a VM in Settings also deletes its disk. Removing the container with `podman rm` does not. List disks with `podman volume ls --filter label=io.adf.managed=true`. Remove the ID from the list and restart ADF to return to the original Podman container. Disks and credentials are never migrated between the two.

### Inventory and assignment

Open **Settings → Compute** on the runtime that owns the agents. **Environments** lists real containers, VM supervisors and registered endpoints. **Agents** lists open, loaded and readable tracked agents, including agents with no workspace yet. For a closed tracked agent use its exact ID. The CLI temporarily holds the document while editing and releases it afterwards. Select an environment from either view. Summary, Activity, Logs, Processes, Workspace, Packages and Inspect remain available for managed environments. External targets have Summary, recent ADF Activity, Inspect and a manual connection test. ADF leaves their lifecycle to the owner.

Use **Workspace defaults** to select shared or private workspaces, then the private backend. An agent with no explicit routing and isolation off follows the runtime default. Use **Agent → Config → Compute** to pin Shared Podman or Private, choose command targets and select a default. Advanced settings include exceptions by agent ID, container customization, pool size, host grants and the external registry. Restart the runtime after changing workspace defaults. Existing ADF_FIRECRACKER_* and ADF_COMPUTE_* environment variables take precedence over saved policy. If a saved value is invalid at startup, the runtime logs it and uses a safe value for that field. An invalid workspace value means private. The shared MCP base stays on Podman.

Open **Settings → Compute → Workspace defaults → Guest network** to choose Offline or Public internet as the default for managed VMs. The active runtime policy is shown beside the saved choice. Back up existing VMs before changing their network. Stop them, restart the runtime and rebuild affected VMs. Rebuilding deletes the guest disk. Inspect **Environments → select a row → Summary** or run `adf compute show NAME` to check an environment’s own policy. Search for “Offline” or “Public internet” in the inventory.

| Target | Network access |
| --- | --- |
| Managed Firecracker, jailer or QEMU guest | Offline by default. Public mode enables filtered IPv4 and DNS as described above. |
| Shared MCP or unrestricted private Podman | Bridge outbound access. New containers attempt to filter inbound traffic from sibling containers. Firewall setup can fail and is not an outbound restriction. |
| Registered container, VM or server | Its engine, firewall and network administrator control connectivity. Registration leaves them unchanged. |
| Host | Commands use the runtime host’s network permissions. |

The guest network default controls only the VM. To restrict the whole set of compute targets for an agent, use the agent's **Network** control.

The same commands work in the terminal app with /compute in place of adf compute. Use --json with the standalone CLI for structured output. The text output of `adf compute agents` lists each agent’s name followed by the ID that `adf compute agent` takes. `--state` accepts all, running, stopped, failed, absent or unknown.

`adf compute agent` asks for `--yes` whenever a change lets the agent run commands on the host. This includes an agent whose host access previously covered only MCP servers. Changing the workspace to shared or private keeps such a grant limited to MCP servers. `adf compute settings` saves only the keys you name. Use `revoke=SERVER,...` to withdraw host approval from one or more MCP servers. `adf compute approve AGENT_ID SERVER` shows what an agent's own MCP server runs, with a digest of it; repeat the command with that digest and `--yes` to approve exactly that for the host. ADF then restarts the server and says where it runs. If Host access is off or the agent is not running, it says that the approval applies at the next start.

    adf compute list --state running
    adf compute agents researcher
    adf compute agents --state stopped
    adf compute show adf-mcp activity
    adf compute settings
    adf compute settings warm=2 maxStarts=2 idleMinutes=15
    adf compute settings vmNetwork=none
    adf compute settings vmNetwork=public --yes
    adf compute settings backend=vm vmMonitor=qemu vmImage=FULL_LOCAL_IMAGE_ID
    adf compute agent AGENT_ID workspace=private access=locked
    adf compute help

Stream bindings that run a program on this computer have their own switch, independent of host access. Agent network restrictions take precedence over this switch. See [Host bindings](tools.md#host-bindings).

### Network limits for agents and templates

An agent has **No limit**, **Allowed sites** or **Offline**. In Studio, open **Settings → Compute → Agents** and select **Network** beside the agent. For the agents that a template makes, use **Network limit** in **Settings → Agent templates**. A change for one agent applies after the runtime restarts, and Studio shows the limit now and after the restart. A change in a template applies at once to the agents made from then on, without a restart. The agent's files stay.

    adf compute network AGENT_ID
    adf compute network AGENT_ID allowlist 'example.org,*.example.org' --yes
    adf compute network AGENT_ID offline --yes
    adf compute network AGENT_ID unlimited --yes
    adf compute network AGENT_ID inherit --yes
    adf compute network --template researcher allowlist example.org --yes

The terminal app takes the same commands as `/compute network`. Without `--yes` a command only says what the agent will be able to do.

**Which limit applies.** A template puts its limit into each new agent's file (`adf/network-policy.json`). A later change of the template does not reach existing agents. A limit that you set for one agent replaces the one in its file, also a stricter or a broken one. **No limit** (`unlimited`) lifts it, and **From the agent file** (`inherit`) goes back to it. Only the owner can do this: a change that the agent tries is refused without asking you. A limit that cannot be read counts as Offline, and Studio says so.

- An agent made with `sys_create_adf` keeps a copy of its parent's limit at that time, narrowed by its template's. Later changes of the parent do not reach it.
- A clone or a child gets the limit in force, narrowed by the one that you saved since the last restart. Which tables you select for a clone does not matter.
- On another computer, only the limit in the file applies, and the owner there can lift it. A limit that you set for one agent is saved in this runtime's settings and does not travel with an exported file. Versions of ADF from before network limits ignore both; there, a container or VM made under a limit stays without network, and the disks remain.

**What a limit does.** Commands and local MCP servers run in the agent's private Podman container or VM, which has no other network. The shared container, the host, external targets, MCP servers at a URL or on this computer, MCP sign-in, host packages and stream bindings are off. `sys_fetch`, WebSocket connections and messages to agents of other runtimes obey the same list. Agents of the same runtime can still message each other. The agent cannot change its own channels, the sign-in of its model providers or the extra parameters of its model requests, and it cannot choose any of these for an agent it makes. The agent's own provider key, provider address or request parameters keep working, and you are told so when you set a limit. Media that a model provider would fetch must be on an allowed site. If the agent asks to be public (`messaging.visibility`), you are asked first. The container or VM is made anew when the limit changes, with the same disk. **Start** and **Rebuild** read the limit from the agent's file when the agent is not loaded; if the file is not found or cannot be read, they are refused for a container or VM that was made under a limit, until you open the agent.

**Allowed sites** opens HTTPS and secure WebSockets on port 443 for up to 100 names. `*.example.org` covers all its subdomains but not `example.org`, which you add separately. A wildcard covers the sites of one owner only: `*.github.io` is refused, and `*.amazonaws.com` does not reach `bucket.s3.amazonaws.com`. Add the names used for redirects and downloads too. For example, pip needs `pypi.org` and `files.pythonhosted.org`.

ADF checks the server name at the start of each TLS connection and passes the encrypted traffic on, so certificates and certificate pinning work as usual. It cannot see what is sent or restrict a path. Plain HTTP, UDP, other ports and custom DNS do not work.

**What a limit does not stop.** Messages through the channels that you connected (email can go to any address), requests to your model providers (they may open web addresses they are sent), visitors of pages that the agent serves, and messages to other agents in this runtime. If many customers share an allowed site, data can reach any of them. Use exact names or Offline for sensitive work.

If lifting a limit makes this computer the agent's default again, Studio asks for that separately, and the CLI needs `--restore-host`.

### External containers, servers and VMs

Under **Advanced → External targets**, use a local engine or a saved Docker context or Podman connection. For a server or existing VM use an SSH host profile with a trusted host key, non-interactive authentication, a POSIX shell and an absolute working directory. Local and remote describe the location relative to the runtime. A local server also requires the agent and runtime host grants. Credentials stay in its engine or SSH configuration. ADF pins the container ID unless you choose to follow the name. Changing the saved connection can redirect future commands. For SSH, ADF stores only the profile name: approvals and checks do not notice edits inside `~/.ssh/config`. Grant only accounts, mounts and containers you trust. An account with administrative rights can have the same power as host access.

    adf compute add Build docker builder /work farm
    adf compute add Lab ssh lab-profile /work remote-vm
    adf compute test ssh-lab
    adf compute agent AGENT_ID targets=isolated,docker-build,ssh-lab default=docker-build
    adf compute agent AGENT_ID access=self-managed
    adf compute targets

**Locked** uses the existing compute section lock. **Self-managed** permits changes through sys_update_config subject to its tool approvals and narrower field locks. An agent can register a named working directory within an assigned endpoint by appending ID#reports:/work/reports to compute.allowed_targets. Substitute the assigned target ID found in sys_get_config. Its name is the endpoint's name, two dashes and the registered name: on `ssh-lab` this one is `ssh-lab--reports`. This reuses the same account and container identity. A working directory provides no additional sandboxing. Adding a target the agent could not use before, granting host access or leaving a private workspace requires owner approval. The question names every target. An ID without a registered endpoint is refused, and an approval does not cover an endpoint registered or changed after it. This also holds for the built-in targets: an agent cannot add `host` to compute.allowed_targets, or get more targets by removing the list, on its own. A registration works only while its base ID stays assigned. Unassigning the endpoint or removing it from Settings revokes all its registrations. Only managed workspaces provide MCP installation and a desktop. `fs_transfer` works with managed workspaces and with assigned external targets, including registered working directories (see [fs_transfer](#fs_transfer)).

### Host Machine

Direct execution on the host operating system. Requires both `compute.host_access` on the agent config AND **Host access** in Settings > Compute > Advanced (the Settings side is owner-only — not agent-writable; ask your principal).

- **Scope:** Full host access with the user's OS privileges
- **Workspace:** `workspaces/{agentId}/` inside ADF Studio's app-data folder (default working directory for `compute_exec`). The app-data folder is `%APPDATA%\ADF Studio` on Windows, `~/Library/Application Support/ADF Studio` on macOS and `~/.config/ADF Studio` on Linux. Development builds, and the `adf` command on a computer without ADF Studio, use `adf-studio` instead of `ADF Studio`.
- **Use case:** Agents that need access to host resources, local services, or hardware
- **Risk level:** **High** — see [Security Considerations](#security-considerations)
- **Two-level gate:** If either the agent or runtime setting is off, host is unavailable. ADF never silently falls back from an unavailable default.

In **Agent → Config → Compute**, **Host machine** is directly below the workspace selector. Additional targets are under **Advanced**. The panel names the runtime's machine, which may be a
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
| `allowed_targets` | legacy defaults | Built-in names and registered external target IDs that `compute_exec` and `fs_transfer` may use |
| `default_target` | first available | Environment used when `compute_exec.target` is omitted |
| `packages.pip` | — | Python packages to install in the managed isolated container |

npm packages belong to the JavaScript sandbox (`code_execution.packages`), not the container.

To request an isolated container from the loop: `sys_update_config({ path: "compute.enabled", value: true })`. Config writes from the LLM loop are HIL-gated — see [sys_update_config](tools.md#sys_update_config).

When no compute config is set, agents still have access to the shared container (via `compute_exec` and `fs_transfer`) as long as Podman is running.

### Container memory limit

Each ADF-managed container is limited to 4096 MB by default, set under Settings → Compute → Advanced → Container memory (`containerMemoryMb`). `0` turns the limit off. However it is set (Settings, `PATCH /settings`, a hand edit), the value must be 0 or a whole number from 512 to 32768, as a number or a string of digits. Anything else that is set, including `null`, gets the default with a logged warning, and Settings shows the default; leaving the field saves it in place of the invalid value. A change applies the next time a container is created, started or reused, without recreating it. Where the cgroup memory controller is not available, the limit is skipped and a warning is logged.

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

Copy a file or folder between the VFS (`adf_files`) and a compute target, or between two compute targets.

```
fs_transfer({ from: "vfs", to: "isolated", path: "data.csv" })
fs_transfer({ from: "shared", to: "vfs", path: "output.json" })
fs_transfer({ from: "vfs", to: "docker-build", path: "src", save_as: "input/src" })
```

**Parameters:**
- `from` / `to` — two different endpoints: `vfs`, `isolated`, `shared`, `host`, or the name of an assigned external target. External names are the ones `compute_exec` uses for `target`, including registered working directories such as `docker-build--reports`.
- `path` — source path, relative to the source's working directory
- `save_as` — destination path, relative to the destination's working directory. Defaults to `path`.

**Allowed targets.** `compute.allowed_targets` applies to `fs_transfer` as it does to `compute_exec`. A target that is not in the list is refused, and an empty list allows no target. `vfs` is always available. Without a list, the agent has the built-in targets only: `shared`, `isolated` if it has its own container, and `host` if it has host access.

**Approval.** A transfer from or to an external target needs the permission that a command there needs. If `compute_exec` is disabled, the transfer is refused. If `compute_exec` is restricted, which is the default, the owner must approve the transfer, even if `fs_transfer` itself is not restricted. The question gives the name and kind of the real target as the owner set it up, the destination path and then the source path, whether the source is a file or a folder, its size, the number of files in a folder and the number of links left out. Names and paths that the agent chose are marked as such. A long path is shortened in the middle, with its length. A source on an external target is read only after approval, so its size and contents are unknown when the owner is asked. [Authorized code](authorized-code.md) may use a restricted `compute_exec` even when it is disabled, so its transfers need no approval. Transfers between `vfs` and the built-in targets follow the setting of `fs_transfer` alone.

If `fs_transfer` and `compute_exec` are both restricted, one transfer with an external target asks twice: first for the tool, then for the target.

An approval covers one transfer and is used once. ADF asks again, and says why, if the target or the source changed after the question. It asks at most three times about a source that keeps changing, and then refuses the transfer. A source on an external target is not checked for changes, because it was not read before the question.

**Interruption.** Interrupting a transfer stops the copy, also for containers and VMs that ADF manages. Files that were already written stay at the destination.

**Links.** Links and special files inside a folder are skipped, for every source and destination. The result lists the first 20 in `skipped_links`, by the path they would have had at the destination, and gives the total in `skipped_count`. Sockets can be left out of a copy from a container without being listed. A `path` that is itself a link is refused.

**Read-only files.** A transfer does not overwrite a read-only file in the VFS. For a single file, the owner can approve the overwrite. If the transfer needs approval anyway, one question covers both. A folder that would overwrite one is refused as a whole and nothing is written. Authorized code can overwrite read-only files.

**External targets.** These rules apply to external containers, servers and VMs:

- A copy can hold up to 256 MiB and 10,000 entries. Each copy from or to an external target must finish within 120 seconds.
- If a copy to the target fails or is interrupted, part of it can remain there. Check the destination before you retry.
- A file does not replace a folder on the target, or a folder a file. ADF checks every path before it writes the first file, and refuses the whole copy.
- In a copy from an external target, a path can have up to 4,096 characters and 256 levels.
- A hard link becomes a separate file. A sparse file is copied with its full size. Both count toward the limit in full.
- An SSH target needs `sh` and `tar`.
- An external container must be running. ADF does not start it. A copy into it needs `sh` and `mkdir` in the container.
- On Windows, the Podman command cannot stream a copy. ADF then runs `tar` in the container, so the container needs `tar`.
- Files copied into a Docker container are owned by root, whatever its default user is. In a Podman container whose default user is root, they are owned by root too.
- The working directory is not a sandbox. Paths cannot leave it by name, but a link on the target can lead to another location that the account can read or write.

## Target Resolution

When `compute_exec.target` is omitted, the configured `default_target` is used, or else the first available target. Studio and `adf compute` name the agents and ask before a settings change moves this place, and they refuse to remove a target if that would put an agent on the host. With multiple allowed environments, the agent may explicitly choose another alias. With one allowed environment, the target field is omitted from the tool schema entirely.

If the selected or default target is unavailable, the tool fails closed. It never redirects a command to another container or to the host.

## MCP Server Execution Location

Each MCP server can be individually assigned to run in a specific environment. In the agent config UI under **Compute > MCP server location**, each server shows where it runs. Click the location to change this agent's choice: Isolated (when the agent has an isolated container), Shared, Host, in turn. The click changes only the agent's config; it never changes the runtime's settings.

The location shown is the effective one: the agent's choice AND the runtime's approval. A server set to Host runs on the host only when **Host access** is on in Settings > Compute > Advanced, and the agent has `compute.host_access` or the server is in **Approved servers** and that approval covers it (see [Host approval](mcp-integration.md#host-approval)). Otherwise it shows (and runs in) its container, with **Allow** beside it. Allow names what is missing in its tooltip, asks first (**Allow host access**), then turns Host access on and, for an agent without `compute.host_access`, approves the server: one from Settings for its package, an agent's own for exactly the command and variables the dialog shows, in this agent.

This is stored as `run_location` on the MCP server config (`'host'`, `'shared'`, or `undefined` for default) — dot-path form `mcp.servers.<name>.run_location`. Changes require an agent restart to take effect.

`undefined` is what a freshly installed server carries, and it means *containerized*: the agent's isolated container when it has one, the shared container otherwise. `'shared'` is stronger than the default — it **pins** the server to the shared container even for an agent that has its own isolated one.

**MCP servers on the host:** the owner can skip the container for MCP servers altogether with **MCP servers on the host** in Settings > Compute > Advanced (`compute.mcpOnHost`). Turning it on asks for an explicit acceptance (a checkbox, then **Run on the host**) and turns on **Host access** with it; it applies only while Host access is on. Then every server runs on the host, including servers agents install, except a server pinned to `'shared'`, and every server of an agent with its own isolated container (`compute.enabled`): those keep the usual rules, even if the agent sets a server to `'host'` itself. It is recorded in the file's effective-runtime snapshot (`adf_meta['adf_effective_runtime']`) as `compute.mcp_on_host`. Agents cannot turn it on: it is the owner's setting, not the agent's config.

Agents whose servers of your settings move to the host this way need [your approval](mcp-integration.md#allowing-an-agent-to-use-a-settings-server) again.

**When Podman isn't set up:** a containerized server that can't start because Podman is missing, a prerequisite such as WSL is missing, or its machine is not set up or not running, gets the status **Compute unavailable** (`needs_compute`), and the agent's `mcp_install` / `mcp_restart` result says so. It never falls back to the host. Studio then shows a sheet with three choices: **Set up Podman** (the same steps as the setup wizard in Settings > Compute), **Run <server> on the host** (a per-server host grant that also turns on Host access, asked first), or **Run all MCP servers on the host…** (the option above, offered only when it would move the server). Once one is done, the servers reconnect. The sheet opens by itself once per server for the open agent, from **Set up** on the server's row in the agent's config, and from Connect or Reconnect in Settings > MCP servers.

**Runtime fallback:** If host access is disabled in Settings after a server was configured to run on host, or its host approval no longer covers what it runs, the server falls back to running in the container (shared or isolated) the next time it connects. The `run_location: 'host'` preference is preserved in the config but the runtime routing ignores it. The agent's log (`adf_logs`) gets a warning with the reason, and the agent's `mcp_restart` result says it too. The server's status (the agent's Config, `adf mcp AGENT_ID` and the terminal UI) gives the reason and how to allow it. Revoking an approval, or turning Host access off, stops at once every server that ran on the host by an approval; it stays stopped, with the reason, until it is restarted, and then runs in the container. A server that runs on the host by its agent's own host access keeps running until its next start. The same goes for changes made by hand in the settings file.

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
- **Credential access:** The agent can read the settings files in ADF Studio's app-data folder (see [Host Machine](#host-machine)), potentially accessing stored API keys and MCP credentials.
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

1. Agent A copies the file to its own folder in the shared container: `fs_transfer({ from: "vfs", to: "shared", path: "report.pdf" })`
2. Agent A sends Agent B the full path with `msg_send`: `/workspace/{agentA-id}/report.pdf`. An agent's ID is the `id` field in `sys_get_config`.
3. Agent B copies the file into its own folder: `compute_exec({ target: "shared", command: "cp /workspace/{agentA-id}/report.pdf report.pdf" })`
4. Agent B brings it into its own files: `fs_transfer({ from: "shared", to: "vfs", path: "report.pdf" })`

Step 3 is needed because `fs_transfer` only reaches the calling agent's own folder. Agent B must have `shared` among its compute targets.

This avoids the size and encoding overhead of passing binary data through the messaging system.
