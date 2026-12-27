---
type: guide
description: The runtime security model — trust boundaries, defense-in-depth layers, and hardening controls
see_also:
  - security-and-identity.md — identity, DID, and envelope encryption specifics
  - code-execution.md — sandbox internals the boundaries rely on
---

# Security Architecture

ADF Studio runs AI agents that execute code, send messages, and interact with external services. This page documents the security model — trust boundaries, defense layers, and hardening controls.

For identity and encryption specifics, see [Security and Identity](security-and-identity.md). For sandbox details, see [Code Execution Environment](code-execution.md).

## Trust Boundaries

ADF Studio has five trust boundaries. A vulnerability at any boundary can escalate privileges.

### 1. Renderer to Main Process

Browser Studio shares this renderer, using same-origin HTTP and streaming
events in place of Electron IPC. Its daemon gateway authenticates browser
sessions with HttpOnly cookies and checks request origins. Local launch uses
a short-lived, one-use ticket; remote browsers require pairing and host
approval. The daemon's master token stays outside browser JavaScript. Browser
operations reuse the daemon-mode handlers with remote-client restrictions,
including for a browser on the daemon's own computer. See [Studio in a
browser](studio-web.md) and [Daemon HTTP API](../daemon/http-api.md) for session,
revocation and deployment details. The Electron-specific controls below apply
to the desktop app.

An approved browser is an administrative client with agent-control and code
execution authority. HttpOnly prevents JavaScript from reading its cookies;
a compromised authenticated page can still send requests with that authority. Paired browsers
are remembered by an HttpOnly, SameSite=Strict cookie for up to 30 days, which
only the browser routes accept and which does not hold the device token; active
sessions expire after eight hours. Host revocation invalidates it. Browser recovery drafts and queued text are stored locally in
the browser profile, without envelope encryption; their principal namespaces
do not protect them from someone with access to that profile.

Local launch (`adf web` or desktop **Open in browser**) requires the master
token and per-run local proof, then exchanges a single-use ticket valid for
60 seconds. Remote pairing preserves the request source and existing host
approval/rate limits; the host can approve in `adf daemon pair` without
Electron. Browser launch does not enable remote listeners or configure TLS.
Use an explicitly configured encrypted transport for remote access; the
daemon itself uses HTTP, and cookies use Secure when served over HTTPS.

The Electron renderer is treated as untrusted. It displays LLM output and inbound messages, and an XSS defect could let that content run code in the renderer.

**Controls:**
- `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`
- Content Security Policy (CSP) set via `session.webRequest.onHeadersReceived`:
  - `script-src 'self'` — blocks inline scripts and `eval()`
  - `worker-src 'self' blob:` — allows sandbox workers
  - `connect-src` restricted to localhost. The daemon makes all AI provider calls, so the renderer needs no external connection
  - `frame-src adf-desktop:`, `object-src 'none'` — blocks plugins and every iframe but Studio's own display page of the Computer tab, which runs in a separate process without Studio's API; `<webview>` is off
- DOMPurify sanitization on all markdown rendered from LLM output and tool results
- `will-navigate` handler blocks renderer navigation to external pages
- `shell.openExternal` validates URL protocol (`https:`, `http:`, `mailto:` only)

**What this means:** If an attacker gets HTML into the chat (through LLM output, inbound messages, or tool results), CSP blocks inline scripts, DOMPurify removes event handlers, and the renderer cannot fetch external URLs.

### 2. Sandbox to Main Process

`sys_code` and `sys_lambda` execute in a V8 VM context in a Node.js Worker Thread. The worker threads run in a sandbox process that is separate from the runtime. The `vm` module alone does not provide hard isolation, so several controls apply together:

**Controls:**
- The sandbox process runs under the Node.js permission model. It can read the standard library and the installed packages; every other file access, child processes and native addons are denied. It is started with a minimal environment that does not contain the daemon token, the owner passphrase or API keys. The permission model does not cover network access, which is denied inside the worker instead
- A membrane between the VM realm and the worker: host values reach sandbox code only as their VM twins (host `Function` → VM `Function`), and the worker realm's own Function-family constructors are inert. `eval()` and `new Function()` are allowed: they compile in the VM realm, where `process` is a stand-in.
- All built-in prototypes frozen inside the VM context (Object, Array, Function, String, etc.)
- `fetch`, `Request`, `Response`, `Headers` deleted from worker scope — all network goes through `adf.sys_fetch()` which routes through security middleware
- Module allowlist: only `crypto`, `buffer`, `url`, `querystring`, `path`, `util`, `string_decoder`, `punycode`, `assert`, `events`, `stream`, `zlib`
- Execution timeout: `limits.execution_timeout_ms` (60s by default) is both the default and the maximum for a call, enforced by worker termination
- RPC bridge (`adf` proxy) validates every tool call against the agent's config before execution

**What this means:** Code cannot access the filesystem, spawn processes, or make network requests except through the `adf` proxy, which enforces tool enablement, restriction checks, and middleware.

### 3. Network Boundary

The mesh server, WebSocket connections, and channel adapters accept input from the network.

**Controls:**
- Mesh server binds to `127.0.0.1` by default — LAN exposure requires explicit `meshLan` setting
- Ed25519 message signature verification (envelope and payload)
- Inbound requirements `require_signature`, `require_payload_signature` and `require_encryption` (all off by default; turn them on for internet-facing agents)
- Allow/block lists for message senders (by DID)
- Inbox middleware pipeline — user-defined lambdas can inspect and reject messages before storage

**What this means:** Network-sourced messages go through signature verification, allow/block filtering, and middleware before reaching the agent. With `require_signature` on, only verified senders can deliver messages.

### 4. External Process Boundary

MCP servers and user-installed packages run external code with the user's OS privileges.

**Controls:**
- Blocked environment variables for MCP server processes: `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `LD_LIBRARY_PATH`, `DYLD_LIBRARY_PATH`
- On the host, an agent's variables that decide which code runs or where it is downloaded from (`PATH`, `npm_config_*`, `UV_*`, `PIP_*`, …) are left out and named in its log; see [MCP Integration](mcp-integration.md#environment-variable-blocklist)
- MCP server health checks with auto-restart (60s interval, 10s timeout)
- Connection timeout: 20s for the first attempt; the retries allow 20s, 60s and 120s, which leaves time for an initial npx/uvx download. `ADF_MCP_CONNECT_TIMEOUT_MS` raises it
- Package installs: native addon detection and blocking (scans for `binding.gyp`, `node-gyp` postinstall scripts, `gypfile: true`); per-package limit 50 MB, total 200 MB

**What this means:** An MCP server on the host runs only with the owner's approval and is trusted. The controls prevent process-level injection attacks but don't sandbox the MCP server itself. When running in a container (shared or isolated), servers are further isolated from the host. See [Compute Environments](compute.md) for the full compute security model, including critical implications of host access.

**Settings install trust model:** every MCP server runs in the **container** by default, whether the user adds it in Settings or an agent installs it via `mcp_install`, so a server does not become more privileged because a human added it. Choosing **Host** for a server in Settings is the user's trust decision: it is labeled with a persistent host badge, and the server name (with its package) is auto-added to the host-approved list. An agent's own host request must pass the two-tier host gate: the app-wide toggle, plus `compute.host_access` or the owner's approval of that server. The approval of a server that is not registered in Settings in that agent covers its exact command, arguments, package and variables with the values the file sets, checked again right before each start, because the agent file that supplies them is untrusted; see [Host approval](mcp-integration.md#host-approval). After install, agents can call a host server at any time, even when prompt injection in a tool output causes the call. Container placement limits what such a call can reach.

**MCP servers on the host** (`compute.mcpOnHost`) is the owner's opt-out of container placement for MCP servers. It applies only while the app-wide Host access switch is on, Studio turns both on together only after an explicit acceptance, and agents cannot set it. It never applies to a server pinned to the shared container or to any server of an agent with its own isolated container. A server that cannot start because Podman is not set up never falls back to the host: its status is `needs_compute` until the owner sets Podman up or chooses the host.

### 5. Storage Boundary

`.adf` files are user-controlled SQLite databases. Opening an untrusted `.adf` file loads configuration, triggers, lambdas, and stored content.

**Controls:**
- An agent file that needs a review does not run until the owner accepts it. In the review the owner can choose [limited access](security-and-identity.md#limited-access), which adds approval to risky tools and removes code authorizations, and can set [network limits](compute.md#network-limits-for-agents-and-templates)
- Dangerous tools disabled by default — `adf_shell` and `ws_*` require explicit enablement. `sys_fetch` is enabled by default and is confined by the egress guard (see [Egress Guard](#sys_fetch--ws_connect-egress-guard-ssrf))
- `restricted` tools get automatic HIL when called from the LLM loop, and are blocked from unauthorized code
- Trigger lambdas only fire if the trigger type and scope are configured
- Identity secrets encrypted at rest with AES-256-GCM in envelopes sealed to the owner and runtime keys (see [Identity and Cryptography](#identity-and-cryptography))
- `code_access` flag gates per-key access from code execution
- File protection levels: `read_only` (immutable), `no_delete` (writable but not deletable)

**What this means:** An untrusted `.adf` file can contain malicious config, and the file's own config decides which tools are enabled in it. The review shows this before the agent runs. The risk depends on what the owner accepts and enables.

## Defense-in-Depth Layers

Several independent layers apply:

| Layer | Protects Against | Bypass Condition |
|-------|-----------------|------------------|
| DOMPurify | XSS from LLM/message HTML | DOMPurify mutation bypass (rare, patched quickly) |
| CSP `script-src 'self'` | Inline script injection | Not bypassable without `'unsafe-inline'` |
| CSP `connect-src` localhost | XSS data exfiltration | Not bypassable from renderer |
| `will-navigate` handler | Renderer hijacking to external pages | Not bypassable (Electron event) |
| Tool enablement | Unauthorized tool use from code | Config manipulation via `sys_update_config` (gated by lock fields). Agents cannot modify `restricted`/`restricted_methods` — owner only |
| `restricted` (HIL) | Autonomous execution of dangerous tools | Cannot be bypassed from unauthorized code — returns `REQUIRES_AUTHORIZED_CODE` |
| `require_middleware_authorization` | Untrusted middleware modifying messages | Unauthorized middleware is skipped with a warning in the agent log (default on) |
| Signature verification | Spoofed network messages | Unsigned messages are accepted unless `require_signature` is on |
| Egress guard | SSRF through `sys_fetch` and `ws_connect` | Private and LAN addresses open with `security.allow_local_fetch: true`; loopback is allowed except the daemon port |
| Fetch middleware | Unauthorized outbound requests | Only effective if configured |
| SQL sanitizer | Access to system tables from `db_query`/`db_execute` | Validated against allowlist after stripping comments/literals |

## Tool Access Control

Tool access is governed by four flags on each `ToolDeclaration`:

- **`enabled`** — whether the tool may be called. It applies to the LLM, lambdas, and other code; authorized code can also call a disabled tool that is `restricted`
- **`visible`** — whether the tool is advertised in the LLM's tool schema. It does not gate execution: an enabled tool runs when `visible: false`
- **`restricted`** — whether the tool requires authorization (optional, defaults to `false`)
- **`locked`** — whether the agent can modify this tool's config via `sys_update_config` (optional, defaults to `false`)

The access matrix (the **Advertised** column reflects `visible`):

| `enabled` | `visible` | `restricted` | Advertised | LLM loop | Authorized code | Unauthorized code |
|-----------|-----------|--------------|------------|----------|-----------------|-------------------|
| `false`   | —         | `false`      | No  | Off  | Off  | Off  |
| `false`   | —         | `true`       | No  | Off  | Free | Off  |
| `true`    | `false`   | `false`      | No  | Free | Free | Free |
| `true`    | `false`   | `true`       | No  | HIL  | Free | Off  |
| `true`    | `true`    | `false`      | Yes | Free | Free | Free |
| `true`    | `true`    | `true`       | Yes | HIL  | Free | Off  |

When a tool is `enabled` and `restricted`, LLM loop calls automatically get a human-in-the-loop approval prompt (whether or not the tool is visible). Authorized code can call the tool directly without approval. Unauthorized code cannot call restricted tools at all — it receives a `REQUIRES_AUTHORIZED_CODE` error.

**Authorized code gate:** In addition to tool-level restriction, the tools that run code have argument-dependent HIL. When the agent calls `sys_lambda` targeting an authorized file, or sets a `sys_set_timer` or `ws_connect` lambda to one (from the loop or through `adf_shell`), the runtime triggers a HIL approval prompt regardless of whether the tool itself is restricted; the same calls from the agent's unauthorized sandbox code are refused (`REQUIRES_AUTHORIZED_CALLER`). Moving or renaming an authorized file deauthorizes it, so the agent cannot move one onto a path a timer already names. Owner-configured triggers still fire on events the agent causes, and an agent allowed to change config without approval can point config bindings (triggers, API routes, middleware, taps, WebSocket connections) at authorized code itself. See [Authorized Code Execution](authorized-code.md) for details.

**Self-modification protection:** Agents can toggle `enabled` on unlocked tools via `sys_update_config` (useful for token optimization), but **cannot modify `restricted`, `restricted_methods`, or `locked`** — these are owner-only security boundaries. The agent can enable a disabled tool again when the tool is not locked. To keep a tool off, lock it or disable `sys_update_config`.

**Guard-system config is hard-denied.** The switches that decide what needs approval cannot be changed through `sys_update_config`. The call returns a plain error with no `ProtectionDenial`, so there is no HIL prompt and no one-time override. These guard paths are:

- `security.require_middleware_authorization`
- `security.middleware.*`
- `security.fetch_middleware`
- a wholesale `set` of `security` (replacing the entire guard block)

A switch is a guard when changing it would weaken the mechanism that gates the agent: it decides approvals (`require_middleware_authorization`), or it changes what the agent and its audit trail see (the middleware chains).

The agent's own **capability toggles** (`code_execution.*`, tool enable/disable, `limits.*`) can be requested. The agent may ask for such a change with `sys_update_config`. A change to a field in `locked_fields` is denied and shown to the owner as an HIL approval for a one-time override. `security.allow_local_fetch` and `stream_bind` are locked by default in the runtime for every agent, so each change to them needs that override. Only the owner can set `security.require_middleware_authorization: false`, in the app UI.

A stream binding that runs a program on the owner's computer needs the owner's permission in addition to `stream_bind.host_process_bind` in the agent file. The owner allows each declared binding in the runtime's settings, or approves each `stream_bind` call, even when authorized code makes the call. Code cannot approve such a call with `task_resolve`. See [Host bindings](tools.md#host-bindings).

An MCP server registered in Settings that runs on the host, or that holds a credential or private argument of the owner, starts for an agent only after the owner allows it for that agent. An entry in the agent file is not enough. The approval also covers the variables and credential files that the agent supplies. See [Allowing an agent to use a Settings server](mcp-integration.md#allowing-an-agent-to-use-a-settings-server).

A network limit that the owner sets for an agent (**Allowed sites** or **Offline**) applies to its commands, local MCP servers, `sys_fetch`, WebSocket connections and messages to agents of other runtimes. The agent cannot change it. See [Network limits](compute.md#network-limits-for-agents-and-templates).

Additionally, these tools are **excluded from code execution** entirely:
- `say` — prevents code from monopolizing chat output
- `ask` — prevents code from bypassing human-in-the-loop
- `loop_compact` and `loop_clear` — take effect only as calls from the loop
- `sys_code` — refused unless it is called with `_async: true`, which runs it as a separate task

The following methods are gated by `code_execution` config flags:
- `model_invoke` — direct LLM calls
- `sys_lambda` — execute lambda functions
- `task_resolve` — approve/deny intercepted tasks (authorized code by default)
- `loop_inject` — inject context into conversation loop
- `identity_status` — read only envelope protection state, never identity values or keys
- `get_identity` / `set_identity` — read/write identity secrets
- `emit_event` — emit a `custom.*` umbilical event
- `attestation_list` / `attestation_add` / `attestation_issue` — read, store, and sign attestations

Code execution methods can also be individually restricted via `code_execution.restricted_methods`. Methods in this list can only be called from code that originates from an authorized file. This prevents agents from self-approving tasks, accessing credentials, or calling other sensitive methods from agent-written code. The list defaults to `['task_resolve', 'attestation_issue']`, so resolving a task and signing a certificate about another DID require authorized code. An explicit list replaces that default and does not merge with it.

See [Authorized Code Execution](authorized-code.md) for the full security model, authorization flow, governance patterns, and threat analysis.

## SQL Access Control

| Table Pattern | `db_query` | `db_execute` |
|--------------|-----------|-------------|
| `adf_loop`, `adf_inbox`, `adf_outbox`, `adf_files`, `adf_timers`, `adf_audit`, `adf_logs`, `adf_tasks` | Read-only | Blocked |
| `adf_meta`, `adf_config` | Blocked | Blocked |
| `adf_identity` | Blocked | Blocked |
| `local_*` | Read-only | Full access (INSERT, UPDATE, DELETE, CREATE, DROP) |
| PRAGMA table-valued functions | Blocked | Blocked |

SQL input is sanitized before validation: comments stripped, string literals replaced, multi-statement queries rejected.

## Shell Command Security

Shell commands go through a pre-flight AST analysis before execution:

1. The command is tokenized and parsed into an AST
2. Each resolved tool (including redirects like `>` mapping to `fs_write`) is checked against the agent's tool declarations. A tool that shows only when the command runs (from a variable, for example) is checked when it is called
3. Disabled tools → rejection (exit 126)
4. Restricted tools → HIL task creation, human approval prompt (exit 130 when the owner rejects it)

Shell commands are implemented in ADF. They call the agent's tools or run in the sandbox and do not start a shell of the operating system.

## sys_fetch / ws_connect Egress Guard (SSRF)

The LLM loop can call `sys_fetch` and `ws_connect`, so a prompt injection can cause a request. The egress guard denies private and LAN destinations by default, before the request leaves the process. **Loopback is allowed by default** for local development servers. The daemon control API is always blocked. The guard covers ad-hoc `ws`/`wss` URLs of `ws_connect` too.

Allowed by default:

- **Loopback** — `127.0.0.0/8`, `::1`, `localhost` (and `*.localhost`), including the loose `inet_aton` spellings (`127.1`, `0x7f000001`, `2130706433`, `0177.0.0.1`) — **except the daemon control API port, which is never reachable**

Blocked by default (overridable with `security.allow_local_fetch: true`):

- **RFC1918 + CGNAT** — `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10` (Tailscale addresses are in this CGNAT range)
- **Unspecified** — `0.0.0.0`/`::` (reaches loopback listeners on most stacks, but is not treated as trusted loopback), plus multicast/reserved and unique-local (`fc00::/7`) IPv6 forms

Always blocked (ignores `allow_local_fetch`):

- **Link-local** — `169.254.0.0/16` (including cloud metadata `169.254.169.254`), `fe80::/10`
- **Cloud metadata and credential addresses outside link-local**, such as `100.100.100.200`, `168.63.129.16` and `192.0.0.192`
- **The local ADF daemon control API** — its port on loopback, on `0.0.0.0`/`::` and on every other address of this computer. The daemon also authenticates control requests with bearer tokens or same-origin browser sessions and refuses cross-site browser requests; see [Daemon HTTP API → Authentication](../daemon/http-api.md#authentication-and-cross-site-protection).

The check runs on the literal host and on the **DNS-resolved addresses**, so a name that resolves to `192.168.0.1` is rejected. A host that cannot be resolved is refused. Exception for `sys_fetch`: when Node's environment proxy is on and applies to the URL, the proxy resolves the name, unless the agent has a network limit. The check also runs on **every redirect hop**, with or without `allow_local_fetch`: a public URL that redirects to a blocked address is stopped at that hop. Only `http`/`https` URLs are permitted for `sys_fetch` (and `ws`/`wss` for `ws_connect`). For an agent with a [network limit](compute.md#network-limits-for-agents-and-templates), only HTTPS and secure WebSocket connections to its allowed public sites are permitted.

`security.allow_local_fetch` is locked by default in the runtime (for every agent — see [Tool Access Control](#tool-access-control)): an agent's write is denied and shown to the owner as a protection request, which the owner can approve as a one-time override.

## Identity and Cryptography

| Component | Algorithm | Parameters |
|-----------|-----------|------------|
| Encryption | AES-256-GCM | 12-byte IV, 16-byte auth tag |
| Envelope key wrap | X25519 ECDH + HKDF-SHA256 | Ephemeral sender key; per-envelope domain separation |
| Share-password KDF | scrypt | N=2^17, r=8, p=1, 32-byte salt |
| Legacy password KDF | PBKDF2 | 100,000 iterations, SHA-512, 32-byte salt (read support) |
| Signing | Ed25519 | PKCS8/SPKI DER format |
| Agent identity | DID:key | `did:key:z{base58btc(0xed01 + pubkey)}` |

Identity secrets in `adf_identity` are envelope-sealed at rest: a per-envelope DEK encrypts the rows, wrapped to the owner and runtime encryption keys (and optionally a share password). Key material (`crypto:signing:*`, `crypto:envelope:*`, `crypto:kdf:*`) is never readable from agent code regardless of `code_access`. See [Security and Identity](security-and-identity.md) for the full identity lifecycle.

## Attacker-Controlled Inputs

These are the primary sources of untrusted data:

| Input | Entry Point | First Defense |
|-------|------------|---------------|
| LLM output | Agent loop | DOMPurify + CSP (renderer), tool validation (runtime) |
| Inbound ALF messages | Mesh server / adapters | Signature verification, allow/block lists, inbox middleware |
| `.adf` file contents | File open | Agent review, limited access, restricted tools, lock fields |
| HTTP responses (`sys_fetch`) | Agent loop, code execution | Fetch middleware pipeline |
| MCP server responses | MCP client | Tool result size limits (`max_tool_result_tokens`) |
| User-installed packages | `npm_install` | Native addon blocking, size limits |

**Verification meta is runtime-stamped only.** The trust flags a message carries — `identity_verified`, `payload_encrypted`, `message_verified`, `payload_verified`, `ws_remote_did` — are stamped by the ingress pipeline *after* verification. Wire-supplied values for these keys are stripped on ingress (and on egress from `msg_send` `message_meta`), so a peer cannot self-certify by setting `payload_encrypted: true` on a plaintext message. `source: 'user'` marks messages from the owner: `POST /agents/:id/trigger` rejects any event whose `data.message.source` is `user`. **Residual risk:** a sender can choose any display name (`sender_alias`) except the reserved names `owner`, `system` and `user`. The verified `from` DID is authoritative.

## Default Security Posture

A new agent and a new installation have these defaults:

- **Autonomous mode:** off. The agent stops after each response until the next message or trigger
- **Messaging:** receive on, visibility `localhost`, send mode `proactive`. Agents on the same computer can send it messages
- **Mesh server:** binds to `127.0.0.1` only
- **Dangerous tools** (`adf_shell`, `ws_*`): disabled by default. `sys_fetch` is enabled and confined by the egress guard (private, LAN and link-local destinations and the daemon port are blocked; other loopback ports are allowed)
- **Message security level:** 1, so outgoing messages are signed
- **Inbound requirements:** off — unsigned and unencrypted messages are accepted (appropriate for local development)
- **Identity encryption:** on. Identity secrets are sealed to the owner and runtime keys without a password. A share password is optional
- **Network limit:** none

## Operational Recommendations

### Local development
Keep the defaults. No password is needed, and unsigned messages are acceptable on localhost.

### Multi-agent local setup
Keep the defaults. Consider marking tools with side effects as `restricted` if agents interact with untrusted data.

### Internet-facing agents
1. Turn on **Require message signature** and **Require payload signature**, and **Require encryption** if peers send at level 2 (`security.require_signature` / `require_payload_signature` / `require_encryption` — agent-writable via `sys_update_config`, HIL-gated)
2. Configure allow/block lists for message senders (`messaging.allow_list` / `messaging.block_list` — agent-writable via `sys_update_config`, HIL-gated)
3. Configure fetch middleware to restrict outbound URLs (`security.fetch_middleware.*` — owner-only guard path)
4. Review all enabled tools — disable anything not needed
5. Consider a [network limit](compute.md#network-limits-for-agents-and-templates) for the agent
6. Consider publishing the owner attestation so peers can verify ownership

### Sharing .adf files
Signing keys and credentials are envelope-sealed — a shared file cannot impersonate the agent or expose its API keys, and a recipient claims it under their own identity. To hand over credentials deliberately, use the share-password flow (see [Security and Identity](security-and-identity.md#sharing-an-agent)). The rest of the file is still readable, so before sharing:
- Review the loop history, `adf_files`, and configuration for sensitive content
- Consider cloning with selected tables to create a clean copy

### Reviewing untrusted .adf files
Accept an untrusted `.adf` file with [limited access](security-and-identity.md#limited-access), and set a [network limit](compute.md#network-limits-for-agents-and-templates) if it needs few or no sites. Also:
- Check enabled tools — disable `sys_fetch`, `adf_shell`, and messaging tools if not needed
- Check triggers — system-scope lambdas can run without LLM intervention
- Check `code_execution` settings — disable `model_invoke` and `get_identity` if not needed
- Set `restricted: true` on any tools you want to monitor
