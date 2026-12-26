---
type: guide
description: Connecting external MCP tool servers — installation, credentials, OAuth, per-agent attachment, and tool lifecycle
see_also:
  - compute.md — container placement of MCP servers
---

# MCP Integration

ADF supports the **Model Context Protocol (MCP)** for connecting external tool servers. This lets agents use tools provided by third-party services or local utilities without building them into the ADF runtime.

## What is MCP?

MCP is a standard protocol for connecting AI models to external tools and data sources. An MCP server exposes a set of tools that the model can call, just like built-in tools.

Common examples:

- Filesystem access (read/write files on the host machine)
- Web browsing and search
- Database connections
- API integrations (Slack, GitHub, etc.)

## MCP Server Manager

ADF Studio installs, configures and monitors MCP servers on **Settings → MCP servers**.

### Curated Server Registry

The **Add MCP Server** modal opens on a quick-add screen: a grid of cards for well-known MCP servers. Picking a card prefills the configuration form (package, environment variables, run location, auth flow, and any credential files the server needs) so you only fill in your own credentials before **Connect**.

![The Add MCP Server modal's quick-add screen: a two-column grid of server cards, each showing an Official/Python/OAuth badge where applicable and any prerequisite (e.g. required credential names or "needs a Google OAuth client JSON"), alongside Custom server and Remote HTTP server options.](../assets/screenshots/settings-mcp-registry.png)

| Server | Category | Description |
|--------|----------|-------------|
| **Google Drive** | Data | Read and manage Google Drive, Docs, Sheets, and Slides (OAuth) |
| **Gmail** | Communication | Search, read, and send Gmail (OAuth) |
| **Filesystem** | Tools | Read, write, and manage local files and directories |
| **GitHub** | Dev | Interact with GitHub repositories, issues, and PRs |
| **Memory** | Data | Persistent knowledge graph memory for agents |
| **Brave Search** | Tools | Search the web using Brave Search API |
| **Playwright** | Tools | Browser automation attached to the agent's ADF-managed visible Chromium session |
| **Slack** | Communication | Interact with Slack workspaces |
| **Sequential Thinking** | Tools | Dynamic, reflective problem-solving through thought sequences |
| **Mail (IMAP/SMTP)** | Communication | Search, read, and send email |
| **Resend** | Communication | Send emails via the Resend platform |
| **Telegram** | Communication | Interact with Telegram via bot API |
| **Discord** | Communication | Discord bot integration |
| **Twilio SMS** | Communication | Send and receive SMS via Twilio |

### Fetching the Registry Yourself (Agents)

The full curated registry is a public JSON document:

```
https://raw.githubusercontent.com/christianbalevski/adf/main/mcp-registry.json
```

Fetch it directly (e.g. with `sys_fetch`) to see every known server — each entry carries its package (`npmPackage` / `pypiPackage`) or remote `url`, required and optional env keys, auth flow, credential files, and any `prerequisite` the owner must satisfy first. Use it to pick a server before calling `mcp_install`, or to tell your principal exactly which credentials a capability needs.

Three fields to respect when reading entries:

- **`deprecated`** — the entry stays resolvable for existing installs, but do not install it fresh; the field's text says why and what to use instead.
- **`advisory`** — a short security or operational warning to weigh (and relay to your principal) before installing.
- **`runLocation`** — absent on most entries, which means the server runs in a container (the default). `"host"` marks a server that cannot work containerized — it needs a host binary, a host daemon or loopback listener, host CLI login state, host filesystem paths, or the Settings-side auth flow. Installing one still needs a host grant you may not have; see [run location](#run-location) below. (Studio also keeps a built-in floor for exactly those names, so they prefill Host even when read from an older registry document.)

The app bundles the same document as its offline fallback, so what you fetch is what the quick-add cards show — minus deprecated entries, which the UI hides.

### Installing a Server

1. Open **Settings → MCP servers** and click **Add MCP Server**
2. Pick a known server from the quick-add cards (sign-in servers are labeled; **Prerequisite** marks servers that need something from your own account first, with the details in its tooltip), or choose **Custom server** / **Remote HTTP server**
3. Follow the numbered steps. A local server starts with **Location** (Host or Container): it decides where the server is installed, where its credential files land, and what Connect tests, and moving it later clears a prior verification. Known servers come with the location their setup works in already chosen. Then a known server asks only for what it needs: **Configuration** (keys, required credential files, or values for its arguments, skipped when there are none), **Connect** or **Sign in**, then **Agent access**. A custom server's first step is **Server**: name, command or URL, args, and environment variables
4. **Connect** (or **Sign in**) runs the real pipeline: credential files land where the server runs, the OAuth browser flow runs when declared, and the step shows the discovered tool count (or the server's own error output, verbatim)
5. **Done** saves the server. Before a connect succeeds the button reads **Save without connecting**, and the row shows **Not verified** until one does. Managed npm/pypi packages download in the background: npm ones into `mcp-servers/<package>/` inside ADF Studio's [app-data folder](compute.md#host-machine) (they need Node.js on the host), pypi ones into the tool folder of `uv`, which installs them. Servers ADF Studio ships itself (today the Gmail and Google Calendar catalog servers, unedited) download nothing when they run on the host: there they run with Studio's own executable, and **Advanced** shows them as *built into ADF Studio*

A known server's **Name** is shown first, filled in with the server's own name (or the next free one, `gmail-2`, when that is taken). Change it before adding if you want a name that says which account it is; it can't be changed afterwards. Everything else a known server prefills — package, args, extra environment variables, headers, optional credential files, the sign-in command, the tool timeout — is under **Advanced**.

Each server row afterwards has **Configure** (same form), **Reconnect** (or **Re-authorize** for OAuth servers), **Logs**, and **Remove**.

### Run Location

Servers you install in Settings **run in the shared compute container by default** — the same default an agent's own `mcp_install` gets, so a server does not become more privileged just because you were the one who added it. The container has no bind mount of your filesystem, so a containerized server sees its own files and nothing of yours. It requires Podman, which Studio sets up once. If Podman isn't set up when a server needs it, the server shows **Compute unavailable** and Studio offers to set Podman up or to run the server on the host; see [Compute › When Podman isn't set up](compute.md#mcp-server-execution-location).

**Host is a deliberate choice.** Switch a server's **Location** to **Host** and its tooltip states the boundary — *runs on the host as your user account, with its file and network access* — and the server row keeps a persistent location badge afterwards. A host choice still passes both host gates at run time: the app-wide **Host access** switch in Settings → Compute → Advanced (when it is off, the configure panel offers **Enable host access**, which asks first), plus either the agent's `compute.host_access` or the server's presence in the approved-for-host list. Choosing Host in Settings adds the server's name (with the package it resolved to) to that approved list, so your explicit choice is the trust decision for *that* package — a different package later squatting the same name stays containerized. The server row's location badge is the effective one: **Host** only while the server really runs there; otherwise **Container** with **Allow**, which asks first. Agents that already use a server need [your approval](#allowing-an-agent-to-use-a-settings-server) again when it moves to the host. An agent's own **Runs on** choice in its Config never edits the approved list; see [Compute › MCP Server Execution Location](compute.md#mcp-server-execution-location). To skip the container for every MCP server instead, turn on **MCP servers on the host** in Settings → Compute → Advanced, which asks for an explicit acceptance first; servers pinned to the container and agents with their own container keep the usual rules.

A minority of curated quick-add servers **prefill Host** because they cannot do their job containerized, and the form shows that choice before you save. They are the ones that need:

- a host binary or daemon — `pandoc`, `docker`, `kubernetes`;
- a listener on your machine's loopback — `blender`;
- a locally installed Chrome — `chrome-devtools`;
- host CLI login state — `netlify`;
- an in-flow browser sign-in the auth preflight cannot drive yet — `workspace`;
- host filesystem paths — `filesystem`, `sqlite`, `duckdb`, `git`, `markitdown`, `excel`, `semgrep`, and `google-sheets` (its service-account key is referenced by path);
- the Settings-side OAuth flow with a credential file you drop into the form — `google-drive`, `google-docs`, `teams` — or, for `gmail` and `google-calendar`, the build's built-in Google OAuth client when it ships one and you choose no file. **Connect** stores those files and completes the sign-in only for a host-located server; a containerized server defers both to the moment an agent attaches it, so these stay on the host until Settings can store credential files for containers.

Everything else in the registry — the browser MCPs included, whose managed Chromium lives in the agent's own container — installs containerized. In the registry document this is the entry's `runLocation` field; absent means container.

A **Custom server** you configure yourself is containerized too, so its command has to exist inside the container — `npx`, `uvx`, `node` and `python` do; a program installed on your own machine does not. The **Runs on** tooltip says so. Point it at Host to run a command from your machine.

Because the run location also drives the suggested **Agent access** default (below), a container-located server is suggested **on** while a host-located one is suggested **off**.

#### Host approval

An agent file may come from someone else, so what it says about its own servers is not trusted. An approval covers what the server runs:

- **A server registered in Settings** is approved for its package. Its command, arguments and location always come from Settings, never from the agent file.
- **An agent's own server** is approved for its exact entry: command, arguments, package and version, its environment variables with the values set in the file, and its credential files. **Allow** shows them first, whole and each on its own line, works once the end of that list was on screen, and says so when a value stored in the agent's identity replaces the file's; a value is hidden, with its length, when the name ends in a word such as `KEY`, `TOKEN` or `PASSWORD`. Values stored in the agent's identity are covered by name and origin only, so you can change a key without a new approval. ADF stores a salted digest (`compute.hostApprovedCommands`), not the arguments or values, which may hold secrets. When any of them changes, also through `sys_update_config`, the server runs in its container again, its status and the agent's log say why, and **Allow** is offered again. There is one approval per agent and server: a new one replaces the old one, and two agents that use one name each need their own. Approving one agent leaves an older approval by package in place for the others.

A server started with `npx`, `uvx` or a similar tool (also through `cmd /c`) by such an approval has its own working folder. Its files there stay over restarts, until the agent is unloaded. Before each start ADF removes only what could replace the program: `package.json`, lock files, `.npmrc`, `.yarnrc*`, `.pnpmfile.*`, `pnpm-workspace.yaml`, `node_modules`, `uv.toml`, `pyproject.toml`, `.python-version`, `.venv`, `bunfig.toml`, and on Windows programs named like these tools or `node`. For files to keep for longer, give the server an absolute path in its arguments. Other servers start in the agent's scratch folder as before.

**Approvals from before commands were recorded** keep working for a server registered in Settings, and for an agent's own server that only starts the approved package: `npx [-y] PACKAGE` or `uvx PACKAGE` from the registry, with no other arguments, no credential files, and no variables set in the file except a few that cannot matter (`DEBUG`, `LOG_LEVEL`, `TZ`, `LANG`, `LC_ALL`, `NO_COLOR`, `FORCE_COLOR`, `PYTHONUNBUFFERED`); variables stored in the agent's identity are fine. Any other server of an agent, and one approved without a recorded package, needs **Allow** once more.

To approve without Studio, use `adf compute approve AGENT_ID SERVER` ([Compute](compute.md)). Approving and revoking are changes to one name: a client that saves settings it read earlier cannot bring a revoked approval back. Revoking stops the servers that ran on the host by that approval.

With Studio and the runtime on different versions: a new Studio or `adf` shows an error when an older runtime did not store an approval or a revoke. An older Studio can revoke on a new runtime, but its **Allow** has no effect there; the server's status says that it is not approved. Update both.

Servers you have **already installed keep the run location they were saved with**: nothing is migrated, and a server you previously added on the host stays on the host (with its host approval intact) until you change its **Runs on** control yourself. Only servers added from now on get the container default.

### Making Settings Servers Available to Agents

Every registration has an **Agent access** choice. With **On**, agents can attach the server by calling `mcp_install` with its name or package — no fresh install, no separate copy: your configuration, credentials, run location, and (for host servers) completed authorization come along, and the attached tools arrive HIL-protected like any new capability. With **Off**, `mcp_install` refuses with a plain error telling the agent to ask you to allow it.

The suggested default follows the run location: **on** for container and remote servers, **off** for host servers — a host server usable by any autonomous agent is the bigger grant, so enabling it is a deliberate act. Your explicit choice always wins over the suggestion.

Attaching a server you already set up beats reinstalling it without your credentials: when `mcp_install`'s requested name or package matches one of these registrations, it attaches instead of installing fresh.

When an agent installs a server with `mcp_install`, ADF connects it immediately and synchronizes the discovered tools into the agent configuration. Newly discovered tools default to:

- **Enabled** — the runtime and authorized lambdas can use them immediately.
- **Visible** — the active model can discover them.
- **HIL-gated** — direct model calls require human approval until the owner removes the restriction.

This makes installation useful in the same turn without silently trusting a new capability. If discovery returns no tools, `mcp_install` reports the connection error and recent server stderr; use `mcp_restart` after correcting credentials, arguments, or runtime placement.

### Allowing an agent to use a Settings server

A server registered in Settings that runs on the host, or that holds a value, credential file, sign-in or private argument of yours, starts for an agent only after you allow it for that agent. What you allow is exactly what is shown: the agent, its file, the server, and each variable and credential file the agent supplies from its file or its stored credentials. Stored values are always hidden, and so are the content of credential files and values in the file whose name looks like a secret.

You are not asked when:

- you attach the server to the agent, or store a credential for it, in Studio, the CLI or the terminal app
- the agent attaches it with `mcp_install` while it is **Available to agents**, unless you rejected or revoked it before
- the variable is a key of a server that you set to **Per-agent** in Settings: always for a remote HTTP server, whose address the agent cannot change, and for a local one while it holds no value of yours
- the server stores its own sign-in in the agent after you allowed it
- the server holds nothing of yours, and runs in a container or is a remote HTTP server, unless you rejected or revoked it before

Arguments of a local server count as private when at least one can hold a key, an address or a path. These do not count:

- the ones that only name the program: `-y <package>` of an npm server, and with `npx` or `uvx` everything up to the package or its source (`uvx --from git+https://github.com/x/y tool`), when only `-y`, `--yes`, `-q` or `--quiet` stands before it
- a flag whose name does not contain key, token, secret, pass, pw, cred or auth. Few digits are allowed in it: up to three in each part of a two-dash flag, at its end or between two single letters (`--http2-only`, `--e2e`), and one at the end of a one-dash flag, because a value can be attached to it (`-pS3cr3t`)
- a number of up to 8 digits, a version of up to three such numbers, or a size or duration (`512mb`, `30s`, `1280x720`)
- a word of up to 15 letters, or several joined by `,`, `-` or `_` (`true`, `repos,issues`)
- a time zone by area and city (`America/New_York`), or a cloud region (`us-east-1`, `europe-west4`)
- `--flag=value` when such a flag has such a value

Everything else counts, also when it is no secret: an address, a host name, a connection string, a file path, an email, JSON, a word or a part of a flag's name of more than 15 letters, a number of more than 8 digits, a text of letters and digits, anything of more than 80 characters, and a package address with a user name, password or query in it. A secret made only of short words or short numbers is not recognised: put it in a value or a credential file.

Until you allow it, that server is off for the agent with the status **Waiting for approval** (`needs_approval`), and the rest of the agent runs. When a variable or credential file is added, removed or changed later, the server is off at its next connect until you allow it again. The same happens when the server in Settings is replaced by another one, moves to the host, or holds something new of yours: a value for another key, private arguments where it had none, a credential file or a sign-in. A new value for the same key does not ask. What you allowed while the server ran on the host still covers it after it was moved to a container and back. A copy of an agent file, or an agent created from a template, asks on its own. When ADF deletes or replaces an agent file, what you allowed it ends. An approval or a rejection belongs to the agent id and the file path: a file that is moved or renamed outside ADF loses it.

A remote HTTP server holds something of yours when it has a token, another value, a header, **Browser sign-in (OAuth)**, or an address with a user name or a query (`?key=…`) in Settings. These parts of an address are not shown. A key in the path of an address is not recognised. Until you allow it, nothing is sent to it for this agent, and your sign-in is not copied into the agent. A server the agent added itself, with a sign-in of its own, never asks.

You can reject a server that waits and revoke one that is allowed. Both do the same: the server stays off for this agent until you allow it, or attach the server to the agent yourself, also when it needs no approval. A revoke ends the connection and removes the copy of your sign-in from a running agent. In an agent that does not run, the copy stays in its file. ADF uses it only for the server in your settings and while you allow it, so not on another computer whose settings do not have that server. To make it worthless, sign out of the server at its provider.

For a server of your settings, an agent cannot choose the sign-in arguments or port: `mcp_install` uses those of the registration.

- **Studio** asks when the open agent starts. A stopped agent does not ask. The question has **Reject**, **Not now** and **Allow**; after **Not now**, the agent's **MCP Servers** has the buttons. **Settings → MCP servers** has a table of the agents that need your approval for such a server, or that you rejected, with a filter for the ones that wait, are allowed or are rejected. Its buttons are **Allow…** and **Reject** for one that waits, **Revoke** for one that is allowed, and **Allow…** for one that is rejected. **Open agent** is there instead of **Allow…** when stored values of a closed agent cannot be read. The home page says how many wait.
- **CLI:** `adf mcp-access` lists them. `adf mcp-access allow AGENT SERVER` shows one and prints the command that allows exactly that; it allows nothing itself and exits with 1. For a server that needs no approval it says so, and starts it if the running agent still waits for it. `adf mcp-access reject AGENT SERVER` keeps one that waits off, and `adf mcp-access revoke AGENT SERVER` ends one that is allowed.
- **Terminal app:** `/mcp-access` with the same arguments.

After an update from a version without this approval, agents you had already accepted keep the servers for which they supply no variables or credential files. The others wait in the list. That includes an agent with a credential file of a **Per-agent** server stored in it, and one with a key of its own for a local **Per-agent** server that also holds a value of yours. This is settled once, for the agent files in tracked folders at the first start: a file found later waits. An agent you accepted whose identity cannot be read then, because your identity is locked, is settled after you unlock it or at a later start. When several files have the same agent id and the review recorded no identity key for it, none of them keeps a server.

### Browser sign-in for a remote HTTP server

Choose **Remote HTTP server**, enter the provider's MCP URL, and enable
**Browser sign-in (OAuth)** when the provider supports MCP OAuth. Click
**Sign in & Connect** to run authorization and discover tools, then save.
A valid existing authorization may be reused without opening another browser.
Curated OAuth entries select this flow automatically; custom URLs can select it
explicitly. Turning it off returns to the existing token/header configuration.
Changing the mode clears the prior verification status and requires reconnecting.

A server in Settings has one sign-in, which every agent that uses it shares. A
server an agent added for itself is signed in by that agent: the sign-in is kept
in its `.adf` file, and no other agent uses it, also when two agents' servers have
the same name. The agent asks you to sign in when it installs the server or calls
`mcp_restart`, so turn that tool on if its server says that authorization is
required. When a server's URL changes, the old sign-in is not sent to the new
address, and you are asked to sign in again.

Versions up to 0.8.13 also stored the sign-ins of agents' own servers with those of
Settings. The daemon removes, when it starts, the stored sign-ins of servers that
are not in Settings and logs their names. It removes nothing while the owner's
secret storage is locked, or when it could not read the server list from the settings file.

This uses the existing HTTP OAuth client, including provider metadata discovery.
It cannot make an arbitrary HTTP endpoint support OAuth; connection errors should
be resolved against the provider's documented MCP setup. The stdio **Interactive
authorization** setting runs a local auth command and is a separate mechanism.

### Transports and Install Types

MCP servers connect over one of two transports:

- **`stdio`** — a local server process ADF spawns and speaks to over stdin/stdout (`npm`, `pypi`, or `custom` command).
- **`http`** — a remote **Streamable HTTP** MCP endpoint ADF connects to by URL.

The `mcp_install` `type` selects the source: **`npm | pypi | custom | http`**. For `http`, pass `url` (plus optional `headers`, `header_env`, or `bearer_token_env_var` for auth) instead of a package.

The `mcp_install`, `mcp_restart`, and `mcp_uninstall` tools are **disabled by default** in the tool set; the owner must enable them before an agent can manage its own servers. Agents can request this via [`sys_update_config`](tools.md#sys_update_config) (`tools.mcp_install.enabled`, HIL-gated: your principal approves).

### When a server starts

A server that runs on the host does not start with its agent when its tools are already known. The agent is offered the tools stored in `available_tools`, and the first call to one of them starts the server, waits for it, and then runs. That first call is slower. Calls made meanwhile wait for the same start.

- The status is **Idle** (`stopped` in the API) until then. That is not an error. **Restart** (`/mcp restart <name>` in the terminal app, `adf mcp <agent> restart <server>` in a shell) or the agent's `mcp_restart` starts it at once.
- The call waits at most its timeout (`tool_call_timeout_ms`, default 60 s) and stops waiting when the turn is interrupted. The start goes on for the next call.
- When the server does not start, ADF retries as it does at load, then the call returns the reason. The next call tries again.
- When the server reports another definition of the tool being called, the call is not run. The tool is turned off for [review](#tool-lifecycle-and-review), as after any discovery.

These servers still start with the agent: a server with no stored tools, one whose entry (or registration in Settings) changed since its tools were read, one whose package ADF installed or ships has another version since, one with a tool that has no declaration yet, a server in a container, and a remote (`http`) server. ADF records which entry the tools were read with in `adf_meta['mcp_tools_read_with']`; an agent last run by a version without that record starts its servers once more.

ADF cannot see that a script of your own, or a package that `npx` or `uvx` fetches at each start, has other tools now. After such a change, use **Restart** or `mcp_restart`: the agent is offered the new tools once the server has started.

A connected server that exits is restarted up to three times, after 2, 4 and 8 seconds. The count starts again once the server has stayed connected for a minute. If it exits again after the third restart, its status is **Error** and it is not restarted by itself any more. The next call to one of its tools starts it once more, and so does **Restart**.

Every start reads the server as it is set up at that moment: its entry in the agent, its registration in Settings, the host approval, the network limit and the credentials. This holds for a load, a first call, a retry, an automatic restart and **Restart**. A server that was removed does not start. A server that is neither registered in Settings nor installed by the agent (its entry has no `source`), or whose registration was removed, starts only when you restart it with `/mcp` in the terminal app or `adf mcp <agent> restart <server>`, or when the agent calls `mcp_restart`; until then, its tools are not offered. ADF Studio has no restart for it: choose **Add to runtime** in the server's menu in the agent's **Config** tab, if it is there, then stop and start the agent. A restart brings back the tools that were on, and each needs [your approval](#per-agent-server-attachment). Then it runs in a container unless its own approval, or the settings for host access, allow the host. A load, a first call and **Restart** start it where it belongs now: in a container, for example, when its host approval was revoked. A server that has already run stays where it ran: when it belongs elsewhere now, a retry, an automatic restart or a later call is refused, and the status and the call say why.

### Adding, removing or editing a server applies at once

Adding or removing a whole entry in `mcp.servers` — whether from the Agents screen or by the agent's own `sys_update_config` — reconciles a **running** agent live. A newly-added server connects immediately through the same pipeline as `mcp_install` (its tools surface [HIL-protected](#tool-lifecycle-and-review), no agent restart); a removed server is disconnected and its `mcp_{name}_*` tools are dropped from the live tool set at once, also while another server is still connecting. This extends to direct config edits the side effect `mcp_install` / `mcp_uninstall` already had. The reconcile is fire-and-forget, so saving config never blocks on a connect, and one server failing to connect just logs — it doesn't fail the save or the others.

**Editing a field of an existing server** (`command`, `args`, `env`, `run_location`, `tool_call_timeout_ms`, ...) reconnects that server, and only that one, through the same connect. The old connection closes at the save, so it does not run on when the new entry cannot start (a container that is not ready, for example): the server's status then says why. The entry is compared with the one the server was last connected or tried with, as the connect uses it, so a save that changes nothing about it (or only `available_tools`, `env_schema`, `env_keys` or `restricted`, which the runtime writes itself) reconnects nothing, and a broken entry is tried once, not at every save. An agent's edit through `sys_update_config` waits for the same approval as adding a server. A new or changed credential value lives in the keystore, not in the entry, so it still needs `mcp_restart`. Entries are name-addressable as `mcp.servers.<name>.<field>` — e.g. `mcp.servers.github.tool_call_timeout_ms` or `mcp.servers.<name>.run_location`.

> Live add/remove reconcile applies to agents run by the daemon and to an agent open in ADF Studio. A Studio background agent still picks up server add/remove on its next start (`mcp_install` / `mcp_uninstall` connect and disconnect there as normal). The fields of a server registered in Settings (its command, arguments, environment) are changed in Settings, not in the agent's `mcp.servers` entry.

### Status Dashboard

The MCP Status Dashboard shows all registered servers with:

- **Connection status** — Connected, disconnected, or errored
- **Tool count** — Number of tools the server exposes
- **Health checks** — Periodic pings to verify the server is alive
- **Logs** — Expandable log viewer per server (including tool call logs)
- **Actions** — Test connection, restart, view logs, remove

Click any server to expand its configuration panel where you can edit args, environment variables, and timeout settings.

### Per-Server Arguments

Each server supports a list of command-line arguments (one per row in the UI). Arguments support `~` expansion for home directory paths. Empty arguments are automatically filtered out.

### Per-Server Timeout

Each server can have a custom **tool call timeout** (in seconds). This controls how long the runtime waits for a tool call response before timing out. The default is **60 seconds**. Configure this in the server's expanded settings panel.

## Credential Management

Many MCP servers require API keys or other secrets. ADF Studio provides two levels of credential storage:

### App-Wide Credentials

Credentials stored at the application level (in Settings) are available to any agent that uses the server. They are stored as **plain text** in `adf-settings.json`, as are passwords or keys in a server's arguments, URL or static headers. Browser sign-ins (OAuth) are not: they follow the runtime's secret storage setting. To keep a value out of that file, store it per agent.

### Per-Agent (ADF) Credentials

Credentials can also be stored in an individual agent's `adf_identity` table using the naming convention `mcp:<server>:<key>`. These are encrypted with the agent's password (if set) and travel with the `.adf` file. Agents can store these themselves from code — `await adf.set_identity({ purpose: 'mcp:<server>:<KEY>', value })` — mirroring the adapter credential pattern in [Channels](channels.md).

### One server, several accounts

A server is identified by its **name**, not its package or URL. Everything it stores is keyed by that name: env values (`mcp:<name>:<KEY>`), credential files (`mcp:<name>:file:<path>`), HTTP sign-ins, and its home folder. So one package can be installed several times, each copy with its own credentials, and each copy's tools carry its own prefix (`gmail_search_emails`, `gmail-work_search_emails`).

**In Settings:** add Gmail, sign in with your personal account. Add Gmail again: its **Name** is filled in as `gmail-2`; change it while adding (say `gmail-work`) and sign in with your work account. The name is fixed once added; to rename, remove the server and add it again, then sign in again. Both stay signed in. Names use lowercase letters, digits, `_` and `-`. Whether a copy's credentials live in the app (one sign-in every agent shares) or per agent is set on each copy. A copy whose credentials live in the app is signed in from Settings only: an agent that attaches it uses that sign-in and cannot replace it (`mcp_install` refuses `auth` and `credential_files` for it).

**From an agent:** `mcp_install` attaches a Settings server by name. Without a name it attaches the package's server when exactly one is registered; when several are, it lists them and asks for one:

```json
{ "package": "@gongrzhe/server-gmail-autoauth-mcp", "name": "gmail-work" }
```

A name nobody uses installs the agent's own copy, with credentials only that agent holds:

```json
{ "package": "@gongrzhe/server-gmail-autoauth-mcp", "name": "gmail-team", "auth": true, "auth_args": ["auth"] }
```

**Home folders.** A server that declares credential files keeps them under `~`, so each copy runs with a home folder of its own and two copies never sign each other out:

| Credentials stored | On the host | In a container |
|---|---|---|
| In the app (Settings) | `<ADF user data>/mcp-home/app/<name>` — the files live here | `<agent home>/.mcp-home/<name>`, copied from the app folder before each start |
| Per agent | `<ADF user data>/mcp-home/agents/<agent id>/<name>`, written from the agent's `.adf` before each start | `<agent home>/.mcp-home/<name>` |

`<ADF user data>` is `~/Library/Application Support/ADF Studio` on macOS, `%APPDATA%\ADF Studio` on Windows and `~/.config/ADF Studio` on Linux (a development build, `ADF_INSTANCE` or `ADF_USER_DATA_DIR` uses its own folder, so it keeps its own sign-ins). Servers without credential files keep your real home on the host (so `~/.gitconfig`, `~/.aws` and similar keep working) and the agent's home in a container.

Removing a server deletes its folder: removing it in Settings (or signing it out) clears the app folder and its HTTP sign-in, and removing it from an agent clears that agent's folder along with its stored credentials. When an agent removes one itself with `mcp_uninstall`, its sign-in is removed, and credentials stored as `mcp:<name>:<KEY>` or as files stay. A server added later in Settings under the same name starts signed out.

The folders keep copies apart; they are not a security boundary. Every server on the host runs as you and can read every folder, and an app sign-in used by a server in a container is copied into that container, where the agent can read it.

**Names are fixed once created.** The name is the key to a copy's credentials, so Settings shows it read-only after the server is added. To rename, add a copy under the new name, sign in or enter its credentials, and remove the old one. An agent renames its own servers the same way, and can script it in a lambda: `mcp_install` under the new name, copy each env value (`adf.get_identity({ purpose: 'mcp:<old>:<KEY>' })` then pass it as `env` to that `mcp_install`), call it again with `auth: true` for anything that signs in, check that it connects, then `mcp_uninstall` the old name. `adf.get_identity` reads a value only when you allow code access to it (the agent's Identity panel); values given to `mcp_install` or entered in the credential panel start without it, so either allow it first or have the script supply them. Sealed credential files and sign-in tokens are never readable from agent code, so those are signed in again rather than copied.

### Credential Panel

The credential panel (accessible from the MCP Status Dashboard) lets you:

- Set app-wide credentials for each server's required environment variables
- Set per-agent credentials for specific ADF files
- See which servers have stored credentials (key icon indicator)
- See which servers need credentials ("Needs keys" badge)

When credentials are saved for an agent, the MCP server configuration is automatically attached to that agent. When credentials are removed, the server is detached.

### Add an agent's server to the runtime

**Add to runtime**, in a server's menu on the agent's **MCP Servers** section, copies the agent's own server into Settings. From then on every agent with a server by that name connects with the copy. Studio asks first when that changes something, and shows text from the agent file set apart from its own.

- **Location.** The copy runs in the container: the shared one, or the agent's own if it has one. No agent's server moves onto the host or out of its own container, also when **MCP servers on the host** is turned on later. Another agent's server of that name that runs on the host now leaves it. A server that runs on the host now is not copied: add it in Settings with **Location** set to **Host**, or first choose a container for it under **MCP server location** in the agent's Config tab.
- **Other agents with a server by that name.** The question names them and shows what the copy runs or connects to.
- **Credentials.** Values written into the server's headers are stored in the agent's own identity as `mcp:<name>:HEADER_<NAME>`, never in Settings. A template has no identity, so its values are left out: enter them in an agent's **Identity** tab with **Add Key**. Credential files stay with the agent, which stays signed in; other agents use their own.
- **Arguments and URL.** They are copied as they are, in plain text. Studio says so when one looks like it holds a password or key.

### Credential Security

- Credentials are decrypted at runtime only when connecting the server process
- A defensive copy prevents decrypted values from being written back to persisted config
- Environment variables are passed to the server process, not to the agent
- Reading config back via `sys_get_config` returns MCP `env` and `headers` values as `__redacted__` — the keys stay visible so the agent can see which credentials exist, but never the material

## Interactive Authentication (OAuth)

Some MCP servers require interactive authentication — typically an OAuth flow where the user authorizes access in a browser. ADF Studio handles this through an **auth preflight** step built into `mcp_install`.

### How It Works

When an agent installs an MCP server with `auth: true`, the runtime:

1. **Spawns the server once in auth mode** (not as an MCP transport) with any specified `auth_args` — **in the same place the server will actually run**: inside its compute container for containerized servers (the default), or on the host for host-routed servers. That way the tokens the flow stores land where the server later reads them.
2. **Forwards the OAuth callback** (containerized servers only): the auth URL's `redirect_uri` names a loopback port like `http://localhost:3000/callback`; the runtime auto-detects it and tunnels that host port into the container so the browser's redirect reaches the listener. Flows without a loopback callback (device-code) need no tunnel and get none.
3. **Detects the auth URL** in the server's stdout/stderr — but acts on it only after the auth process survives a short startup grace. An auth command that exits immediately (e.g. missing credentials) never gets a browser tab: the install fails with the command's full error output, so the agent can relay the provider's own setup instructions to the user. A server running on this computer opens the browser itself; for a containerized server (which can't reach your browser) or a headless runtime, the runtime opens the URL
4. **Waits for the auth command to finish**: sign-in is complete only when the command exits 0, after it has stored its token. Studio shows a "Finish signing in to <name> in your browser" dialog that closes by itself when that happens, with **Open sign-in page** (if no page appeared) and **Cancel**. Closing the browser or cancelling leaves the server not signed in; nothing waits longer than 5 minutes
5. **Connects** via the normal MCP transport

The server's OAuth flow saves credentials to disk (e.g., `~/.gmail-mcp/credentials.json`) — in the server's own home folder (see [One server, several accounts](#one-server-several-accounts)), which persists across restarts. Subsequent MCP connections use those saved credentials — no browser needed.

### Agent-Side Usage

The agent calls `mcp_install` with the `auth` and `auth_args` parameters:

```json
{
  "package": "@gongrzhe/server-gmail-autoauth-mcp",
  "type": "npm",
  "name": "gmail",
  "auth": true,
  "auth_args": ["auth"]
}
```

| Parameter | Purpose |
|-----------|---------|
| `auth` | Enables the auth preflight — spawns the server once (in its run location) before connecting |
| `auth_args` | Extra arguments passed to the server during preflight (e.g., `["auth"]` for servers with a dedicated auth subcommand) |
| `auth_port` | Host loopback port to forward into the container for the OAuth callback. Usually unnecessary — the port is auto-detected from the auth URL's `redirect_uri`; set it only for servers whose redirect port never appears in the printed URL |
| `credential_files` | File-shaped credentials (OAuth client keys, token stores): `[{ path, required?, write_back?, content? }]`. Content is sealed into the agent identity keystore, **materialized** into the server's filesystem before every spawn, and token files are **captured back** after a successful auth — so grants survive container rebuilds and move with the `.adf` |

> **Gotcha — `env` values are verbatim.** `~` expands in `credential_files` *paths*, but `env` *values* reach the server process untouched. A server env var pointing at a credential file must therefore use the same **absolute** runtime path as its `credential_files` declaration — a `~/...` env value ends up as a literal `~` directory under the server's working directory. The catalog Google Calendar server is the exception: ADF sets its `GOOGLE_OAUTH_CREDENTIALS` to the declared client file itself, and resolves a `~/` value you set for that one variable against the server's home.

### Re-running `mcp_install` on an installed server

Calling `mcp_install` again for a server that is already installed applies whatever you pass with it — nothing is silently dropped:

- `env` — stores/replaces credentials in the identity keystore (the recovery route after a locked envelope is unlocked)
- `credential_files` — merges declarations by path onto the server and seals any supplied `content`. The declared path is part of the credential identity (`mcp:<name>:file:<path>`), so a *renamed* path needs its content re-supplied at the new path — the sealed copy under the old path is not moved
- `auth: true` — re-runs the auth preflight and reconnects: the way to re-authorize an existing server without uninstalling it

Only a bare re-install (none of the above) is an `already_installed` no-op. Credential-only updates land in config and keystore immediately but need `mcp_restart` to reach the running server.

A **failed or timed-out** install reports what survived in its `persisted` field: the server registration and any sealed credentials are kept — nothing is rolled back. Fix the reported error, then `mcp_restart`, or re-run `mcp_install` with `auth: true` to retry an interactive flow.

### Prerequisites (Google OAuth Example)

Google API servers need the appropriate API enabled, a consent configuration, and
an OAuth client JSON. For Gmail's Studio setup, use the step-by-step
[Gmail setup article](../knowledge/gmail-setup.md), including private file selection, account
consent, and per-tool permissions. Do not paste client JSON or tokens into chat,
and do not publish an OAuth app merely to bypass a missing test user.

### Example: Gmail MCP Server

The simplest Studio path is **Settings → MCP servers → Add MCP Server → Gmail**.
The card prefills Host, the `auth` subcommand, and the two credential-file paths.
Installed Studio builds run this server with their own executable, so Node.js
is not needed for it on the host (it still is for other npm servers, an edited
Gmail command or package, dev builds and the npm-distributed daemon).
Select the client JSON using **Choose file…**, Connect, complete Google consent,
then save and make the registration available to the intended agents. An agent
can attach that existing registration without passing credentials through chat:

```js
mcp_install({ name: "gmail" })
```

This differs from installing a package directly with `mcp_install`: agent-created
installs normally run in a container. Such an install must have its client JSON
securely provisioned into the existing identity credential store and declare
`~/.gmail-mcp/gcp-oauth.keys.json` (required) and
`~/.gmail-mcp/credentials.json` (tokens). Do not supply a placeholder or expose
credential contents in model-visible arguments. If secure provisioning is not
available, use Studio's file picker instead.

For an agent's own server in a container, `auth: true` with `auth_args: ["auth"]`
runs the auth command in that container, forwards its loopback callback to the
host browser, and captures declared token files into the agent's identity store
after authorization. Later spawns materialize these files again. Revoked or
expired grants can still require renewed consent. A Settings server whose
credentials live in the app is signed in from Settings, and its files stay in
its app folder; agents that attach it read them from there and capture nothing.
Host credential paths must be `~/`-relative.

**Migration note (agent-scoped home)**: containerized servers now get an agent-scoped `$HOME` instead of the container root's `/root`. Two consequences for installs that predate this:
- **One-time re-auth**: tokens previously stored under `/root/...` are no longer read, so each agent authorizes once more; from then on the keystore carries the grant across rebuilds and machines.
- **Servers that ignore `$HOME`**: a few servers resolve their config dir via `getpwuid` or a hardcoded `/root` path rather than `$HOME`. For those, declare the **absolute container path** (e.g. `/root/.config/<server>/tokens.json`) in `credential_files` instead of a `~/` path — materialization and write-back then target the path the server actually uses.
- **Podman unavailable now fails loudly**: a container-routed server whose container cannot start no longer falls back to silently running on the host — the connect fails with a descriptive error and `mcp_restart` recovery guidance. When the cause is that Podman itself is not set up (not installed, a prerequisite missing, or its machine not set up or not running), the server's status is `needs_compute` and Studio offers the owner the fix.

The agent can now use tools like `mcp_gmail_send_email`, `mcp_gmail_search_emails`, `mcp_gmail_list_email_labels`, etc.

### Common Auth Patterns Across MCP Servers

| Pattern | How it works | `auth_args` example |
|---------|-------------|-------------------|
| **Auth subcommand** | Server has a dedicated auth mode that opens browser and saves tokens | `["auth"]` |
| **Device code flow** | Server prints a code + URL; user enters code in browser | `["--auth=device-code"]` or `["init"]` |
| **Env var / API key** | No interactive auth — just pass the key via `env` parameter | Not needed (use `env` instead) |
| **Remote HTTP (OAuth 2.1)** | Auth handled by the MCP client/transport layer, not the server | Not needed |

Servers with an `auth` subcommand (Google Drive, Gmail, Spotify) are the most common case. Device code flows (Microsoft, Auth0) also work — the URL is detected and opened automatically.

### Interactive vs Headless

| Scenario | Auth approach |
|----------|--------------|
| **Studio** (foreground or background agent) | `auth: true` on `mcp_install` → preflight → user confirms in dialog |
| **Headless** (daemon/CLI) | `auth: true` still works: the auth URL is opened best-effort and logged, and the runtime waits for the auth command to exit on its own (5-minute timeout, then a plain error with the URL and `mcp_restart` guidance) |
| **No human reachable at all** | Owner pre-authorizes externally, stores the token in the identity keystore via `env`, server reads from env |

OAuth needs a human in a browser at some point, but not necessarily at the Studio dialog: headless runtimes surface the URL and wait, so anyone who can open the logged URL can complete the flow. When no browser interaction is possible at all, fall back to the `env` parameter with a pre-obtained token.

## Per-Agent Server Attachment

After registering a server globally, you attach it to individual agents in their configuration panel:

- **Registered servers** show with their registry info (description, repo link, docs link)
- **Attach/Detach** buttons control whether the server is connected for the agent. On a running (Studio-run) agent, attaching connects it live and detaching disconnects it — no restart needed (see [Adding or removing a server hot-applies](#adding-or-removing-a-server-hot-applies-field-changes-dont))
- **Remove** button (for unregistered servers) includes a confirmation dialog warning about credential deletion
- Unregistered server blocks are collapsible (collapsed by default) with a count indicator

Only servers registered in Settings, or installed by the agent (the entry has a `source`), are connected during agent start. The tools of any other server in an agent's config, such as one whose entry you wrote by hand, are not offered to the LLM until you restart the server with `/mcp` in the terminal app or `adf mcp <agent> restart <server>`. In ADF Studio, choose **Add to runtime** in the server's menu, then stop and start the agent.

At each load, the tools that are on of such a server are set to need approval (`restricted: true`). After a restart, or when a server is registered under that name later, they are on again and every call by the model asks you, until you turn the approval of the tool off. Code that you authorized can call them without asking, as with every tool that needs approval. The reason is that it may be another server than the one you allowed them for: the agent file can come from someone else, and a server that is deleted in Settings and added again can have another command. A tool that you turned off stays off. To keep a tool without approval over a reload, register the server in Settings.

## Using MCP Tools

MCP tools appear in the agent's tool list with the naming convention:

```
mcp_<server_name>_<tool_name>
```

For example, a filesystem server might expose:

- `mcp_filesystem_read_file`
- `mcp_filesystem_write_file`
- `mcp_filesystem_list_directory`

When a server is (re)discovered, each `mcp_<server>_<tool>` declaration is reconciled against a stored hash of its schema:

- **New** tools are added **enabled, visible, and restricted** (HIL-gated) — usable immediately but never silently trusted. Set `mcp.new_tools_restricted: false` to have them start unrestricted instead (see [Approval for new tools](#approval-for-new-tools)).
- **Changed** tools (schema or description differs from the last reviewed hash) are set **disabled and restricted** until reviewed, so a server can't silently alter a tool the agent already trusts.
- **Removed** tools are disabled, hidden, and marked accordingly. One that is listed again is enabled again, and stays restricted if it was.

### Approval for new tools

`mcp.new_tools_restricted` (default `true`) decides whether tools discovered on a newly attached server start behind the HIL gate. With it `false`, an agent that can run `mcp_install` uses a new server's tools as soon as it connects, without anyone approving each call. The Full access template ships with it off; Standard and Sandboxed leave the default.

```json
{ "mcp": { "servers": [], "new_tools_restricted": false } }
```

- Forward-only: flipping it never rewrites tools already declared. Use the shield on a server header to change those in bulk.
- A tool whose schema changed since it was last reviewed is still disabled and restricted, whatever this is set to.
- It is an ordinary config field. An agent with `sys_update_config` changes it under that tool's own gate; lock `mcp.new_tools_restricted` (or the whole `mcp` section) to keep it in the owner's hands.

In Studio it is the **New tools need approval** checkbox at the top of the agent's MCP Servers section.

### Viewing MCP Tool Schemas

In the agent configuration panel, MCP tools are **clickable** — click any MCP tool name to open a modal showing its full JSON schema (parameters, types, descriptions). This helps you understand what each tool expects without needing to look up the server's documentation.

### Enabling/Disabling MCP Tools

Like built-in tools, each MCP tool can be individually enabled or disabled in the agent's tool configuration:

```json
{ "name": "mcp_filesystem_read_file", "enabled": true, "visible": true, "restricted": true }
```

Each MCP server header also provides bulk controls for all of its discovered tools:

- Shield: add or remove the HIL gate. Off also lifts it from the server itself (see [Tools](tools.md#mcp-servers)).
- Eye: show or hide all enabled tools from the model.
- Checkbox: enable or disable all tools.

Bulk controls respect locked tool declarations. A mixed-state control indicates that only some eligible tools currently have that property.

### Visible browser automation

Use the maintained `@playwright/mcp` server for an agent's visible browser. ADF owns Chromium and its persistent profile; Playwright attaches to the existing loopback CDP endpoint instead of launching a separate browser. This keeps the Studio viewer, the user, and automation on the same tabs, cookies, and login state.

Installing `@modelcontextprotocol/server-puppeteer` is treated as a compatibility alias and routed to the Playwright integration. See [Computer](browser.md) for lifecycle, authentication, and profile portability details.

### Disabled Tool Guard

If an agent attempts to call a tool that is not in its enabled set (including disabled MCP tools), the runtime **rejects the call** and returns an error to the model. This prevents the agent from using tools it shouldn't have access to.

### Unavailable Servers

While an MCP server has not started since the agent was loaded (it failed to start, or it is not set up), its tools are **not offered**. When the agent calls one all the same, the call is refused without asking you, and the answer says why and how to start the server. The same holds for `adf_shell`. The tools of a server that is Idle, or that started and then exited, are still offered: the next call [starts it](#when-a-server-starts).

### Media and Resource Content

MCP tools can return multiple content block types beyond plain text. The runtime handles all of them — nothing is silently dropped. All media (images, audio, resources) returned by MCP tools is automatically saved to `adf_files` at `mcp/{server}/{tool}_{timestamp}_{index}.{ext}` and referenced by durable VFS path in the tool result text. The agent can revisit saved media later via `fs_read`.

#### Multimodal Support (Image, Audio, Video)

Media from MCP tools and `fs_read` is saved to `adf_files`, and the tool result is followed by a `file_ref` reference to the file. Each request sends the file as a native content block when the corresponding modality is enabled in `model.multimodal`:

- **Image** (`multimodal.image`): `image_url` content blocks, same as the legacy `model.vision` toggle. Supports PNG, JPEG, GIF, WEBP. Size limit: `limits.max_image_size_bytes` (default 5 MB).
- **Audio** (`multimodal.audio`): `input_audio` content blocks. Supports WAV, MP3, OGG, FLAC, AAC, AIFF, M4A, WebM. Size limit: `limits.max_audio_size_bytes` (default 10 MB). Note: the AI SDK only natively supports WAV and MP3; other formats are coerced to WAV for the SDK's validator but the actual codec negotiation happens provider-side.
- **Video** (`multimodal.video`): `video_url` content blocks. Supports MP4, MPEG, QuickTime, WebM. Size limit: `limits.max_video_size_bytes` (default 20 MB). Note: the AI SDK doesn't support video natively — the runtime bypasses the SDK's message validation and injects raw OpenAI-format `video_url` parts directly into the HTTP request body. This works for providers that support the OpenAI chat completions format (OpenRouter, Gemini, etc.).

The tool result text includes the path (e.g., `[image: mcp/puppeteer/screenshot_1710000000_1.png (image/png)]`). When a modality is disabled, the request carries a text placeholder instead of the media; the reference stays in history. See [Media when changing models](../cli/models-and-providers.md#media-when-changing-models).

**In code/shell execution:** The full structured JSON response is always returned with raw base64 data regardless of multimodal settings (see below).

#### Resources and Resource Links

- **Embedded resources** with text content are inlined directly into the text response.
- **Embedded resources** with binary (blob) data are preserved in the structured JSON for code/shell access (see below). In the LLM loop, they appear as text summaries: `[resource 1: application/octet-stream, file:///path] — call this tool in code to access the raw data`.
- **Resource links** appear as: `[Resource link: <name> (<uri>)]`

#### Unknown Content Types

Any content type not recognized by the runtime is included as `[Unsupported content type: <type>]` rather than being silently dropped.

#### Structured JSON Response (Code/Shell)

When an MCP tool returns media or binary content (images, audio, resource blobs), code/shell execution contexts receive the full structured JSON:

```json
{
  "text": "Optional text content",
  "images": [
    { "data": "<base64>", "mimeType": "image/png" }
  ],
  "audio": [
    { "data": "<base64>", "mimeType": "audio/mpeg" }
  ],
  "resources": [
    { "data": "<base64>", "mimeType": "application/octet-stream", "uri": "file:///path/to/file" }
  ]
}
```

This allows agents to parse, modify, save (via `fs_write`), or forward data programmatically. Text-only MCP responses remain plain strings (no JSON wrapping).

#### File I/O Between Host OS and ADF

Agents can use MCP servers (e.g., `@modelcontextprotocol/server-filesystem`) to read and write files on the host OS. This works best from code execution contexts where the agent has access to the full structured response:

**Reading a file from the host into ADF:**
```javascript
// Read binary file from host via MCP filesystem server
const result = await adf.mcp_filesystem_read_file({ path: '/home/user/photo.jpg' });
// Resource blob data is in result.resources[0].data (base64)
await adf.fs_write({ mode: 'write', path: 'photo.jpg', content: result.resources[0].data, encoding: 'base64' });
```

**Writing a file from ADF to the host:**
```javascript
// Read file from ADF VFS
const file = await adf.fs_read({ path: 'photo.jpg' });
// Write to host via MCP filesystem server
await adf.mcp_filesystem_write_file({ path: '/home/user/output.jpg', content: file.content });
```

Text files work the same way but without the `encoding: 'base64'` parameter.

## MCP Server Lifecycle

- Servers start when an agent that uses them becomes active
- Servers are stopped when no active agents need them
- The **Emergency Stop** button disconnects all MCP servers immediately
- Server processes are managed by the runtime, not the agent
- **Auto-restart:** if a server crashes, the supervisor attempts to reconnect with exponential backoff (2s, 4s, 8s, up to 3 retries; then only the next tool call or a restart starts it). On successful reconnect, tools are automatically re-registered so the agent can use them again without a restart.
- Health checks use lightweight pings (not full tool listing) to minimize overhead
- A tool call while its server is down waits for the start in progress, or starts the server. When that fails, the agent receives an error with the server's status and reason (e.g., `"status: error: Connection lost"`) rather than a generic failure

### Per-Agent Scratch Directory

Each agent with MCP servers gets an isolated temporary directory at `{os-temp}/adf-scratch-{pid}/{agent-name}-{hash}/`. This directory is set as the working directory (`cwd`) for all MCP server processes spawned by that agent.

**Why this matters:** MCP servers that write files as side effects (screenshots, downloads, generated assets) would otherwise write to the app root. The scratch directory isolates these writes per agent.

- Created on agent start (both foreground and background)
- Transfers with the MCP manager on foreground ↔ background transitions
- Deleted on agent stop, after MCP servers are disconnected
- Scoped per process to support multi-instance Studio (`ADF_INSTANCE`)
- Stale directories from unclean shutdowns are cleaned up on app launch

The scratch directory is purely internal — it is not exposed to the agent or configurable. The agent interacts with MCP tools normally; the isolation is transparent.

### Background Agents

Background agents have full MCP support. When an agent with MCP servers configured is started from the sidebar, mesh, or directory start-all, its MCP servers start by the [same rules](#when-a-server-starts) as those of foreground agents. MCP managers and scratch directories move between foreground and background when switching files, and disconnect cleanly on agent stop or shutdown.

## Security

### Environment Variable Blocklist

MCP server configurations cannot override security-sensitive environment variables. The following are blocked:

- `ELECTRON_RUN_AS_NODE`
- `NODE_OPTIONS`
- `LD_PRELOAD`
- Other security-sensitive process environment variables

If a server config includes blocked variables, a warning is logged identifying which variables were filtered. The server still starts with the remaining environment.

A server on the **host** also doesn't get variables from the agent (its file or its stored credentials) that decide which code runs or where it is downloaded from: `PATH` and the home and config folders, `npm_config_*`, `UV_*`, `PIP_*`, `NODE_PATH` and other `NODE_*` loader settings, `PYTHONPATH`, shell settings such as `SHELLOPTS` and `PS4`, most `GIT_*`, `JAVA_*`, `DOCKER_HOST`, `KUBECONFIG`, certificate files, and similar (the list is `src/shared/utils/mcp-host-env.ts`; upper or lower case makes no difference). The agent's log names the ones left out. Ordinary names such as `GITHUB_TOKEN` or `API_URL` arrive as before. If a server needs one of these, set it on the server in **Settings → MCP servers**, or keep it in the agent's own server entry (`env`) and approve that with **Allow**, which shows its value. No such list is complete, so the approval of an agent's own server covers every value its file sets. For a server registered in Settings, you allow the variables an agent supplies, see [Allowing an agent to use a Settings server](#allowing-an-agent-to-use-a-settings-server). Servers in a container keep their whole environment.

### Input Validation

All MCP IPC handlers have Zod validation on their inputs, covering: probe, install, uninstall, restart, logs, credential set/get/list, attach, and detach operations.

### Path Traversal Guards

- Entry point resolution validates that the resolved path stays within the server's install directory
- Uninstall validates that the install path is within the managed base directory before deletion

### Tool Call Timeout

All MCP tool calls have a default **60-second timeout** to prevent the agent loop from hanging on unresponsive servers. This can be overridden per-server via the `tool_call_timeout_ms` config field (set in seconds through the Settings UI).

## Portability Note

MCP server configurations travel with the `.adf` file. However, the servers themselves may not be available on other machines — the required npm packages need to be installed. Register the missing servers in Settings (or let the agent reinstall them via `mcp_install`) when opening a file on a new machine.
