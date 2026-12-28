# Identity and security

## Owner identity

Your owner identity proves the agents are yours. New agents are sealed under
it (their keys, owner and runtime attestations), as in ADF Studio. It
is derived from a **12-word seed phrase**: the same phrase in Studio and in
the CLI is the same owner, so agents made in either open in both.

| Status (`adf identity`, header badge) | Meaning | Next step |
|---|---|---|
| `none` | No owner on this machine yet | `adf identity new`, or `/identity create` |
| `restore-needed` | This machine has an owner (for example from Studio) but the daemon lacks the phrase | `adf identity restore`; the phrase must match that owner |
| `locked` | The phrase is in a passphrase-protected file that is not unlocked | `adf identity unlock` |
| `ready` | Agents can be created and unlocked | |

- **Create** shows the 12 words **once**. Write them down; confirm with `yes`
  (CLI) or `saved` (terminal app). Anyone with the phrase can act as you;
  without it the identity cannot be recovered. The daemon does not show it
  again (desktop Studio on the same machine can: Settings → Identity → Back up
  seed phrase).
- **Restore** reads the phrase at a hidden prompt (CLI) or a masked field
  (app). The phrase is not accepted as an argument and is not written to logs or
  the clipboard. For automation, pipe it on stdin.
- **Import** (`adf identity import`) replaces this machine's owner with the
  owner of another phrase. It asks first and needs the old phrase backed up.
- Create, restore and unlock only work on the daemon's own machine
  (loopback, not through a reverse proxy). Against a remote daemon, run
  them there (or over an [SSH tunnel](remote-daemon.md)); behind a proxy,
  on the server against its loopback port.

```bash
adf identity            # status
adf identity new        # first time
adf identity restore    # you already have a phrase
adf identity unlock     # passphrase-file storage, after a daemon restart
adf identity lock
```

In the app: `/identity [create|restore|unlock|lock]`, `i` on the Fleet, or
Runtime › Identity.

## Where the phrase is kept

| Storage | When | Notes |
|---|---|---|
| **OS keychain** | macOS Keychain, Windows Credential Manager, Linux Secret Service | Shared with Studio on the same machine (service `ADF`), so `adf identity` is usually `ready` right away |
| **Passphrase file** | No usable keychain (a headless Linux server; usually WSL) | `owner-secrets.json` next to the daemon settings. You choose the passphrase (8+ characters) on create / restore. After every daemon restart: `adf identity unlock`, or start the daemon with `ADF_OWNER_PASSPHRASE_FILE` (or `ADF_OWNER_PASSPHRASE`) |

`ADF_SECRET_STORE=file` or `ADF_KEYCHAIN=0` selects the passphrase file.
`ADF_SECRET_STORE=keychain` requires the keychain: with no usable keychain,
or with `ADF_KEYCHAIN=0` as well, the daemon does not start (exit code 1) and
leaves the passphrase file alone
([Requiring the keychain](../daemon/owner-secret-storage.md#requiring-the-keychain)).
Any other nonempty `ADF_SECRET_STORE` value also stops the daemon; unset or
empty lets the daemon choose. Provider API keys added
with `/provider add` go to the same store. `adf identity` shows which one is
in use (`storage`).

The boot passphrase only unlocks a file that already exists. On a fresh
daemon, `adf identity new` and `restore` still ask for a passphrase and seal
the file with what you type: type the same passphrase as in
`ADF_OWNER_PASSPHRASE_FILE`, or the next restart stays `locked`.

The passphrase protects the file at rest. While the file is unlocked, the
phrase is in the daemon's memory. There is no
variable or file for the seed phrase itself. Servers, systemd credentials,
containers, WSL, and what each secret file holds:
[Owner secret storage](../daemon/owner-secret-storage.md).

On macOS the first time the daemon (a `node` process) reads the phrase Studio
stored, the Keychain asks whether to allow it. Choose **Always Allow**, or it
asks again at every daemon start.

## Daemon access token

CLI and REST operations authenticate with a bearer token
(`Authorization: Bearer …`). Health, pairing and browser sign-in have their
own access rules. Browser Studio uses a cookie session, described below; it
does not ask for a token.

- On first start the daemon writes a random token to
  `<data dir>/daemon-token` (mode 0600). `adf` and the terminal app on the
  same machine read it themselves: nothing to configure.
- `adf daemon token` prints the host token (only the token on stdout, so it
  pipes). This supports advanced local, explicit SSH-tunnel and configured
  proxy clients with `--token <token>` or `ADF_DAEMON_TOKEN`. Remote-access
  listeners refuse the host token: use `adf pair` or issue a device token
  with `adf daemon devices add <label>` instead.
- `ADF_DAEMON_TOKEN` set for the daemon replaces the file; it is required
  when the daemon binds a non-loopback `--host`.
- The local token file is sent only to a loopback URL.
- The daemon also refuses requests whose `Host` is not its own (DNS
  rebinding) and any cross-site browser request.

The data dir is the folder of the daemon's settings file:
`ADF_DAEMON_SETTINGS`, else `<config dir>/ADF Studio` (when Studio's settings
are there) or `<config dir>/adf-studio`, where the config dir is
`~/Library/Application Support` (macOS), `%APPDATA%` (Windows) or
`$XDG_CONFIG_HOME` / `~/.config` (Linux). `adf daemon status` prints it.

For CLI/REST requests, a `401` means the credential is missing, wrong or no
longer authorized: see
[Troubleshooting](troubleshooting.md#401-run-adf-daemon-token).

## Browser access

`adf web` starts this
computer's daemon if needed and opens a one-use sign-in link. It requires
local proof as well as the host token; neither is entered into the browser or
printed by the launcher. The link expires after 60 seconds. Desktop Studio
is optional.

For another device, run `adf daemon remote on`, allow the intended network,
and run `adf daemon pair` on the host. Open a printed browser address, enter
the six-digit code and approve the request in the host terminal. Browser
sessions last eight hours. A paired browser is remembered by an HttpOnly,
SameSite Strict cookie for up to 30 days, allowing a new session after expiry
or restart; the cookie does not hold the device token. HTTPS adds the Secure cookie flag; plain HTTP on a
LAN does not encrypt credentials. Local launches do not persist a master
credential in a remembered-device cookie.

Signing out clears remembered browser access. `adf daemon devices revoke
<id-or-label>` invalidates that paired device; `adf daemon remote off` blocks
remote device access. None of these stops running agents. Browser login is separate from your owner identity and model
provider sign-ins: initialize those with the host CLI when needed.

See [remote browser setup](remote-daemon.md#browser-studio-on-another-device)
and the [Browser Studio guide](../guides/studio-web.md) for browser-local
recovery storage and the features that require desktop Studio.

## Credentials

Channel tokens and MCP server keys are sealed in the agent's own identity
store, under your owner identity. They are not stored in its config. Provider API keys are
in the daemon's secret store. The daemon does not send these values to the CLI
or the app, which receive metadata only (set or not, sealed, locked, length). `adf identities
<agent>` lists an agent's identity entries the same way. Forms show
`set • (hidden)`, `set • locked` or `not set`, and can replace a value but
do not reveal it.

### Locked credentials

An agent's saved credentials are **locked** when the daemon cannot open the
agent's credentials envelope, usually because the owner identity is not
unlocked here. Saving a channel or MCP credential then asks what to do:

| Key | Choice |
|---|---|
| `u` | **Unlock** first: opens the identity dialog, then resumes the setup |
| `r` | **Replace**: after one more confirm, stores the new values anyway. The old sealed value is discarded unread; the agent's log records the replace |
| `c`, `Esc` | **Cancel**: back to the form, as typed |

Nothing is replaced without that explicit choice.

## Review and trust

Agents you create here are reviewed and trusted automatically. An `.adf` from
someone else shows `needs review`: its review lists what it can do (owner,
compute, notable tools, authorized code, MCP servers, channels) before you
accept and load it. Templates from someone else are reviewed the same way. See
[Terminal app › Stopped agents](terminal-app.md#stopped-agents).

From the shell:

```bash
adf review ./agent-1.adf
```

It prints the review, what [limited access](../guides/security-and-identity.md#limited-access)
changes, and the two commands that accept exactly this file: `--limited` with
limited access, `--as-is` without. The exit code is 1 until the file is
accepted. An agent in a tracked folder can also be named by its name or id. A
long list of authorized files is shortened; `adf --json review` has all of it.

For an agent you accepted before, use `/limit-access` in the terminal app. It
shows the changes, asks, and stops the agent first when it is running. From the
shell, stop the agent, then:

```bash
adf limit-access agent-1
adf limit-access agent-1 --yes
```

The first command shows the changes, the second makes them.

An agent that you accepted before and that has the keys of a recorded previous
owner can be
[claimed](../guides/security-and-identity.md#claiming-an-agent-you-accepted-before)
in the same way, with `/claim` or:

```bash
adf claim agent-1
adf claim agent-1 --yes
```

Two uses of an accepted agent need a separate approval: an MCP server of your
settings that runs on the host or holds your credentials
([`adf mcp-access`](mcp.md#allow-an-agent-to-use-a-settings-server)), and a
stream binding that runs a program on the host
([`adf host-bindings`](../guides/tools.md#host-bindings)).
