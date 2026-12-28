---
type: guide
description: The identity and secret-protection stack — owner/runtime/agent DIDs, envelope encryption, sharing, claiming, and attestations
see_also:
  - security-architecture.md — trust boundaries and hardening controls around this stack
---

# Security and Identity

Every agent has a cryptographic identity from its creation. Its secrets are sealed, so an `.adf` file can move between machines without exposing keys. Agents can issue signed certificates about each other. This guide describes the identities, where identity data is stored, how secrets are protected, and how sharing and trust work.

## The Three Identities

| Identity | Scope | Key | Where |
|----------|-------|-----|-------|
| **Owner** | You, across all machines | Ed25519 derived from your seed phrase | Settings → Identity |
| **Runtime** | This Studio install | Fresh Ed25519 per install | Settings → Identity |
| **Agent** | One `.adf` file | Ed25519 per agent | Agent → Identity |

### Owner DID — who you are

Your user identity, derived from a **12-word BIP-39 seed phrase** generated on first launch (SLIP-0010 hardened Ed25519 at `m/44'/0'/0'`, DID format `did:key:z...`). The same phrase always derives the same owner DID, on any machine:

- **Backup:** Settings → Identity → **Back up seed phrase**. Until confirmed, the seed phrase row shows a **Not backed up** badge. Anyone with the phrase can act as you. If you lose the machine and have no copy of the phrase, the owner identity is lost, and so is the owner-side recovery of envelope-sealed secrets (below).
- **Multi-machine:** Use **Import identity** on a second Studio with the same phrase. Its owner DID becomes yours, local files stamped with its old owner DID are restamped, and envelope-sealed agents unlock via the owner recovery slot on first open.
- **Storage:** the daemon keeps the phrase in the OS keychain, or in a passphrase-encrypted file where there is none. Studio's settings file can still hold copies of its own secrets (phrase, runtime keys, MCP sign-ins) from a release that ran agents inside Studio. If some of them are stored as plain text, Studio asks at launch: encrypt them with the keychain, or explicitly keep them unencrypted on this computer. While that choice is saved, Settings → Identity → Secret storage shows a warning and offers **Encrypt with Keychain** once a keychain works. On Linux a keychain means a Secret Service keyring (GNOME Keyring, KWallet) that is running and unlocked. Where Studio and the daemon keep each secret: [Owner secret storage](../daemon/owner-secret-storage.md).

The owner identity also derives a separate **X25519 encryption key** (at the sibling path `m/44'/0'/1'`) used for envelope keyslots. Signing and encryption keys are separate. Only the *public* half is kept in settings, and wrapping secrets to the owner does not use the seed.

### Runtime DID — this install

Each computer's runtime generates its own Ed25519 runtime keypair. It is not derived from the seed, so the seed is not needed for daily operation. Two machines never share a runtime DID, even with the same owner. The owner key signs a **runtime delegation certificate** proving the runtime acts on the owner's behalf; its validity is shown in Settings → Identity. The runtime also holds its own X25519 encryption key for day-to-day envelope unlocking.

Do not base trust or allow lists on a runtime DID. It is operational metadata that names the install operating the file. Use the owner attestation for trust. A reinstall creates a new runtime DID. After you import the seed phrase, files are wrapped to the new key and restamped automatically.

### Agent DID — one per file

Every agent gets an Ed25519 keypair and a `did:key` DID **at creation**. The DID is the agent's identity for lineage, addressing, attestations, and the mesh. Files created by older versions are provisioned automatically on upgrade (existing DIDs are kept; only the at-rest protection changes).

The agent's `config.id` (a 12-character nanoid) is a **local runtime handle**. It does not change when the agent is re-keyed, and it is used in audit labels and logs. Identity features use the DID.

**Rotation and history.** Claiming or re-keying an agent creates a new DID. The old one is appended to `adf_did_history`, so references to the old DID, such as the parent references of child agents, still resolve. Lineage resolution is read-time (current DID → DID history → legacy `config.id`); child files are never rewritten when a parent rotates.

## Browser access and identity

Browser sign-in authorizes access to a daemon; it does not create another owner
or runtime identity or import the owner’s seed phrase into the browser. The
connected daemon holds the runtime keys and opens agent envelopes. Browser
operations retain remote-client restrictions, including from a browser on the
same computer; perform local-only identity operations on the host.

`adf web` and desktop **Open in browser** use a short-lived, one-use ticket
issued with the host’s master token and local proof. Other devices enter a
pairing code and need host approval, either in desktop Studio or the
`adf daemon pair` terminal. Session and remembered device credentials use
HttpOnly, SameSite=Strict cookies; the install master token never enters
browser JavaScript. A paired browser is a trusted administrative client, with
the ability to control agents and execute code as the daemon user.

Sign-out clears browser credentials; host-side `adf daemon devices revoke`
invalidates the device credential itself. Unsaved recovery drafts and pending
message text stored in the browser profile are not envelope-encrypted, and
remain accessible to someone with that profile. Remote transport encryption
requires configuration; the daemon does not automatically enable TLS. See
[Studio in a browser](studio-web.md) and [Security Architecture](security-architecture.md).

## Where Identity Data Is Stored

Identity data is stored in one of three tables:

| Layer | Store | Semantics |
|-------|-------|-----------|
| **Key material** | `adf_identity` | Secrets. Envelope-sealed at rest; unreadable when locked or foreign. |
| **Runtime-asserted facts** | `adf_meta` | Public, unsigned, single-valued claims by the runtime: `adf_did`, `adf_owner_did`, `adf_runtime_did`, `adf_parent_did`, `adf_did_history`. Readable without unlocking anything, protected `readonly` against agent tampering. Your own runtime wrote them, so they can be trusted locally. They are no proof to a remote peer. |
| **Signed proofs** | `adf_attestations` | Statements one identity signs about another, verifiable by anyone against the issuer's DID. |

Some statements are stored twice: `adf_owner_did` in `adf_meta` is the unsigned value, and the `owner` attestation is the verifiable proof of the same statement.

## Envelope Protection

Agent secrets are sealed with **dual-envelope keyslot encryption**. A random data-encryption key (DEK) encrypts each envelope's rows; the DEK is wrapped once per *keyslot*, and any slot opens the envelope. LUKS disk encryption and `age` multi-recipient files use the same pattern.

| Envelope | Protects | Slots |
|----------|----------|-------|
| **Identity** | The agent's signing private key | Owner + runtime. **Never** a password slot — identity is not transferable by file copy. |
| **Credentials** | Everything else: `set_identity` values, MCP credentials, provider API keys | Owner + runtime + an optional **share password** slot. |

Effects:

- **A leaked or copied `.adf` cannot impersonate the agent or expose its API keys.** The config, README and loop history remain readable: envelopes protect keys and credentials only.
- **Daily operation does not use your seed.** The runtime slot unlocks the envelopes when an agent opens or starts, without a password prompt.
- **Other machines of the same owner.** On a machine where you've imported your seed, the owner slot unlocks the file once, and a runtime slot for that install is added automatically ("re-wrap"). The seed is needed at most once per file per machine.
- **Foreign files stay sealed.** On someone else's machine, neither slot opens. Their Studio offers the claim flow (below).

Migration is automatic: a boot sweep provisions envelopes for existing files (with a lazy fallback on open), keeping DIDs intact and sealing previously-plain secrets in place. Password-protected files are left untouched until unlocked. The sweep decides read-only and does not open a file that needs a schema upgrade or has not been reviewed; such a file is upgraded and provisioned when you open it ([An agent file uses schema v2](../cli/troubleshooting.md#an-agent-file-uses-schema-v2)).

### Envelope states

| State | Meaning |
|-------|---------|
| **Protected** (unlocked) | Normal operation. The secrets are sealed in the file and open in this runtime. |
| **Password locked** | A share password slot exists; enter the password to unlock. |
| **Foreign** | Sealed to another owner — claim the agent, or unlock credentials with a share password if one was set. |
| **Not protected** | Pre-envelope file, not yet migrated. |

The Agent → Identity panel shows both envelopes' states.

### Headless daemons and the credentials envelope

The daemon's envelope key is always a file, whether or not it uses the OS keychain for the owner phrase: on first boot it writes an X25519 keypair to `runtime-enc-key` (0600) next to its settings file, prints the public half (also saved as `runtime-enc-key.pub`), and does not replace it at a start. A corrupt key file is reported as an error, because a new key could not open the existing slots.

To let a daemon that does not use the OS keychain unlock agents that were made in Studio:

1. On the daemon's machine, make the owner identity available: `adf identity restore` with the 12 words, or `adf identity unlock` when the passphrase file already holds them.
2. Open each agent once. The owner key opens its envelopes, and the daemon adds a runtime keyslot for its own key. From then on the daemon opens that agent without the passphrase, also after a restart with the owner identity locked.

An agent that was never opened this way stays locked while the owner identity is not available: it runs `degraded` with its credentials locked. Agents the daemon created have its runtime keyslot from the start. Anyone who can read `runtime-enc-key` can open every agent that has a slot for it.

**Trusting the daemon's key** (`adf identity trust-daemon`, `POST /identity/trust-daemon`) is not needed for this, and it never lets the daemon open credentials it could not already open. After a confirmation it adds the daemon's public key (`runtime-enc-key.pub`) to `trustedDaemonEncKeys` in the settings file. The daemon then also keeps a `daemon:<fingerprint>` slot on the *credentials* envelope of each agent it unlocks. It is refused when the daemon reads the OS keychain, where it uses Studio's runtime identity instead, and without the owner identity. Only a Studio that ran agents itself (0.7.x, or 0.8.x set to Inside Studio) acted on the list: it wrapped every agent it opened to the keys listed there. The slots it added keep working. The grant is an entry in the settings file, not a signed statement: while such a Studio uses the file, anyone who can write it can add a key.

**Revoking a daemon**: `adf identity untrust-daemon` (`POST /identity/untrust-daemon`, run on the daemon's machine) removes the daemon's key from `trustedDaemonEncKeys`, replaces `runtime-enc-key` with a new key, and records the old key's label in `runtime-enc-key.revoked` (`untrustDaemon` in `src/main/daemon/daemon-identity.ts`). The route then removes the revoked slot from the agents the daemon has loaded at once, and from the agents in the tracked folders in a background sweep (`sweepRevokedSlots`; `src/main/daemon/routes/identity-trust-routes.ts`). The sweep skips files this daemon holds open, files another runtime runs (their lease), and files it cannot open. Those, and copies outside the tracked folders (backups, files on other machines), keep the slot until the daemon opens them. Only the `daemon:<fingerprint>` slot is removed; owner, runtime and password slots are not touched. Because the key is new, an agent whose runtime slot was wrapped to the old key needs the owner identity once more; the daemon then wraps the slot to the new key. The daemon no longer holds the old key, but anyone with a copy of the old key file can open the slot in a file that still has it. For a compromised daemon key, also rotate the upstream credentials the envelope guards.

![The Agent → Identity panel: the agent's DID with a copy button, Identity keys and Credentials envelopes both marked Protected, a Set share password link, two attestations (owner and operator) with issuing DIDs and dates, and the identity entries list with locked crypto keys.](../assets/screenshots/agent-identity-panel.png)

## Sharing an Agent

### Before you send an agent

The **Share** dialog makes one of two copies. It starts at **Agent only** each time it opens. Dragging an agent out of the sidebar always makes an **Agent only** copy with lineage.

| Contents | Agent only | With history |
|----------|------------|--------------|
| Config, instructions, skills, lambdas and tool settings | Yes | Yes |
| README, memory (`mind.md`) and all other files | Yes | Yes |
| `local_*` tables | Yes | Yes |
| Timers | Active timers, with run counts reset | Yes |
| Chats of every loop | No | Yes |
| Inbox and outbox messages | No | Yes |
| Tasks and logs | No | Yes |
| Audit archive | No | Yes |

**With history** starts with everything. Open **Copy contents** to untick single tables: chats, the archive, inbox, outbox, tasks, logs, files, timers, peers and each table the agent made. Three to note:

- **Archive** can hold cleared chats and old messages. Untick it as well when you untick **Chats** or **Inbox**.
- **Files** holds the README, memory, skills and lambdas. Without them the copy keeps only its config and instructions.
- The choice applies to the agent the dialog was opened for. Copies of the other agents listed there leave out the same built-in tables, but keep the tables those agents made.

**Agent only** does not make the rest of the copy private. Anything the agent wrote to its memory, files, timers or tables during a chat is in both copies, and so are message attachments saved as files. Review them before you send the copy.

Clearing a chat does not remove it from a **With history** copy when the chat was archived. Whether a clear archives its rows depends on the agent's [loop audit setting](memory-management.md#audit), and existing archives remain in the `.adf` file. The archive can also hold messages and deleted files.

The choice applies to copies made with **Share**. The agent's own `.adf` file always contains its history and identity rows, so do not send that file in place of a copy.

**Lineage** is on each time the dialog opens. The copy then gets a DID of its own, names the original agent as its parent (`adf_parent_did`), and carries a `clone` attestation about that DID signed by the original agent's key. When the recipient claims the copy, their own `clone` attestation points to the copy's DID, so the two attestations link the claimed agent to the original. The recipient, and anyone the claimed agent publishes its attestations to, can see the original agent's DID. The attestation does not name you or your runtime. It covers one step: attestations the original agent holds about its own origin stay behind.

With **Lineage** off, the copy names no parent. A copy also has no lineage when the original agent's key is locked or missing; the dialog says so. Lineage is not enforced: whoever holds the copy can remove it.

A share password gives the recipient access to the credentials included in the file. It does not hide the other contents of the copy. Once the recipient unlocks the credentials, revoking access means rotating those credentials at the provider or service that issued them.

### Send and claim

To hand a configured agent to another person, including any credentials you intend to give them:

1. **Sender:** Agent → Identity → **Set share password…** This adds a password slot to the *credentials* envelope only. Use a strong passphrase; anyone with the file and that password can unlock its included credentials.
2. Make a copy with **Share**, send it, and tell them the password over a different channel.
3. **Recipient:** opening the file shows the review: the agent's capabilities (tools, triggers, network, compute), then a claim step. Entering the password unlocks the credentials; claiming then wraps access to their own owner/runtime keys. The share password remains valid until explicitly changed or removed in the Identity panel. They can also skip the password and enter it later in that panel.
4. **Claim & Open** completes the handover: the agent gets a fresh DID under their ownership, with `clone` attestations recording where it came from, unless **Lineage** was off. Your signing identity does not transfer. The agent runs under their ownership with the credentials they unlocked from the file; claiming does not replace those credentials with their own API keys. They can replace the included credentials with their own API keys before running it.

## Claiming a Foreign Agent

Opening an unreviewed file classifies its identity into one of four scenarios, which decide the steps of the review:

| Scenario | Meaning | Flow |
|----------|---------|------|
| **Yours** | Owned by you, provisioned on this install | Review → Accept & Open |
| **Yours · another install** | Owned by you, arrived from another machine — envelopes unlock automatically via the owner-slot cascade (seed phrase needed at most once per file per machine) | Review → Accept & Open |
| **From another owner** | Verified owner attestation (or owner meta) names someone else | Review → Claim & Open |
| **No identity** | No signing keys at all | Review → Claim & Open |

A file without an identity is not trusted: anyone can strip a file's identity before sharing it, and `adf_owner_did` meta alone is forgeable (the attestation that would prove ownership can't exist without an agent DID as its subject). It gets the same review-and-claim treatment as a foreign file. Until a file is reviewed and accepted, the runtime does not change it (no ownership stamp, no envelope provisioning), so rejecting a file leaves it as it arrived. A file whose database structure was edited in a way that SQLite or ADF never does, or whose built-in `adf_*` tables have rules that ADF never adds, such as a foreign key, is not opened at all.

Claiming:

- deletes the old signing keys and the previous owner's identity envelope,
- mints fresh keys sealed under *your* envelopes, with a new DID,
- records the old DID in `adf_did_history` (lineage stays resolvable),
- stamps your owner/runtime DIDs and issues fresh owner/operator attestations,
- appends an owner-signed **`clone` attestation** (`scope` = the prior DID) as permanent provenance,
- keeps an unlocked credentials envelope, or a locked one with a share password slot, including an empty envelope. A locked foreign envelope without a password slot cannot be recovered on this machine. Claiming drops that envelope and its unreadable rows, then provisions a fresh one under your keys so new credentials can be sealed.

Accepting covers exactly the file whose review you saw. If the file changes while its review is open, ADF accepts nothing and shows you the new review. A review covers the agent that was accepted, also one that you made. Another file with the same agent id is not covered unless your keys open its identity or it holds the agent's own private key: a copy or backup you make of your agent's file is, a file somebody else makes is not. An agent from before agents had an identity stays reviewed, and gets its identity at the next start of ADF. A backup of it from before then needs a review. While your owner key is locked, an agent that only this key can check waits, and starts after you unlock it. A **Share** copy has an agent id of its own, so it needs a review wherever it is opened, also by you.

While a claim is not possible, because the file's password is locked or your owner identity is not ready, the review cannot be accepted and the refusal says what to do first.

### Authorized code in the review

A file can contain [authorized code](authorized-code.md). The review lists the files it is in. That code uses tools without asking you, including tools that need your approval, whoever authorized it. Accepting the agent as it is keeps these authorizations. Limited access removes them.

### Limited access

**Limited access** in the review changes the agent's settings in the same step as the accept, before anything of the agent runs. It is on for an agent you have to claim and off for your own. Turn it off to accept the agent as it is. The review lists what it changes for this agent:

| Setting | With limited access |
|---------|---------------------|
| Authorized files | Not authorized |
| `compute_exec`, `fs_transfer`, `stream_bind`, `sys_fetch`, `ws_connect`, `msg_send`, `sys_update_config`, `sys_create_adf`, the tools that install, restart or remove MCP servers and npm packages, and every MCP tool | Need your approval for each call. For `sys_update_config` there is no **Always approve** |
| MCP tools of servers added later | Need your approval |
| `task_resolve`, `get_identity`, `set_identity`, `attestation_issue` | Only for code you authorized |
| Middleware | Runs only from code you authorized |
| Compute | No access to this computer. If this computer was the only place its commands could run, they run in the containers every agent has |
| Local MCP servers of the file | Run in a container. While a server is also in your Settings, it runs where Settings says |
| `stream_bind` | Starts no programs, opens no TCP connections |
| WebSocket connections and channels | Off |
| `sys_fetch` to your local network | Off |
| Tool calls that did not finish | Cancelled |

These are ordinary settings of the agent, changed once. You can change each of them later in the agent's config, and **Always approve** on another tool ends the approvals for that tool. Code that is not authorized cannot call a tool that needs your approval: the call is refused, and the agent has to call the tool itself.

What limited access does not change:

- An MCP server at a URL is still contacted at each start of the agent, with the address and headers in the file, even when the address is in your local network. The review names each one. To stop it, remove the server from the agent, or give the agent a [network limit](compute.md#network-limits-for-agents-and-templates).
- A local MCP server of the file still starts with the agent. Its command runs in the container. A server registered in your Settings that runs on the host or holds a credential of yours starts only after you [allow it for this agent](mcp-integration.md#allowing-an-agent-to-use-a-settings-server), with or without limited access.
- The agent uses the model provider that the file names or that you chose in the review.
- Tools that are off are marked for approval too. If you turn one on later, it asks. Code that you authorize later can call it without asking, also while it is off.
- With a network limit, local MCP servers run in the agent's own container. If you lift the limit, **Settings > Compute** decides where they run.

Limited access does not turn off the agent's own web pages and API routes, or its autostart. Tools that work inside the agent, such as its files and database, do not ask.

For an agent you accepted before, stop it and choose **Config → Security → Limited access → Show changes…**, run `/limit-access` in the terminal app, or run `adf limit-access <agent>`. Each shows the changes first. The terminal app and the CLI cannot loosen every one of these settings again; for the others, use Studio or `PUT /agents/:id/config`.

### Claiming an agent you accepted before

Versions of ADF before 0.9 could accept an agent from another owner without a claim. Such an agent still has the keys of that owner. To claim it, stop it and choose **Agent → Identity → Claim agent → Show changes…**, run `/claim` in the terminal app, or run `adf claim <agent>`. Each shows the changes first:

- The agent gets a new identity under your ownership, as in the review.
- All its code loses its authorization. Authorize the files again that you trust.
- Credentials that only the previous owner can open are deleted. The list names them. Credentials with a share password stay locked until you enter it.
- A file password is removed. For this the agent must be open in Studio with the password entered.

This claim is offered only for an agent whose file has keys and records a previous owner: a file that records no owner is not recognized as an agent of someone else. It is also not offered for a file that names a former DID of yours, which you had before you changed your seed phrase.

The settings, files and history of the agent stay as they are. [Limited access](#limited-access) is a separate change, which you can make before or after the claim. After the claim, another file with the same agent id, such as a copy from the previous owner, needs its own review.

An agent is claimed only when you confirm it.

## Attestations

An attestation is a signed certificate: an issuer identity signs a statement about a subject DID. Attestations are stored in the `adf_attestations` table in plain form, so they are readable while the file is locked. When published, they are covered by the card signature.

### Runtime-issued (reserved) roles

| Role | Issuer | Meaning | Lifecycle |
|------|--------|---------|-----------|
| `owner` | Owner DID | "This agent is mine" | Replaced on re-key |
| `operator` | Runtime DID | "This runtime operates this agent" | Replaced on re-key |
| `clone` | Owner DID | "This identity was claimed over a prior one" (`scope` = old DID) | Append-only, permanent |

Reserved roles (`owner`, `operator`, `runtime`, `clone`, `rotation`) can only be written by the runtime, so an agent cannot create an ownership certificate. The signature covers every field including the subject, so a certificate cannot be replayed onto a different agent.

**Publishing is opt-in per agent.** By default the agent card omits attestations, so peers cannot link an agent to you by card inspection. Enable **Publish owner attestation on agent card** in Config → Security (or the On card / Private badge in the Identity panel). The config path is `card.publish_attestations` — agent-writable via [`sys_update_config`](tools.md#sys_update_config), HIL-gated (your principal approves). Peers discovering a publishing agent see `card_verified` / `owner_attested` flags after verifying the chain.

### Peer attestations — agent-negotiated trust

Agents can negotiate their own certificates: group membership, roles, capabilities. Three code-execution methods (documented in the [adf object guide](adf-object.md)):

- `attestation_list` — read your own certs.
- `attestation_add` — store a cert someone issued about you. The signature must verify, the subject must be your own DID, and reserved roles are rejected. Adding the same cert again has no effect.
- `attestation_issue` — sign a cert about **another** DID with your agent key. The cert is returned and not stored, because attestations are stored in the subject's file. The method is in the default `restricted_methods` list, so it requires [authorized code](authorized-code.md).

A cert can carry `claims`: any JSON object the issuer signs (up to 4 KB, 8 levels deep), such as a grant, a membership tier or the issuer's name. The runtime only checks the signature and the limits; it does not interpret claims, and a claim proves only that the issuer's key signed it.

Certs are version 2: the signature covers every field but `signature`, so a field added or changed after signing breaks it. Version 1 certs (which signed only issuer, subject, role, issued_at, expires_at and scope) still verify. When a runtime opens an agent file, it re-signs as v2 every v1 cert that its own owner or runtime key issued; certs from other issuers stay as they are.

Agents negotiate certificates with ordinary messages: request, issue, send back, add. There is no built-in verification policy. The verifying agent decides what a `member` cert from a given DID means, for example in an inbox middleware lambda that checks certs before accepting group messages.

## The Identity Store (adf_identity)

A general-purpose secret store, sealed by the envelopes above.

| Purpose | Envelope | Description |
|---------|----------|-------------|
| `crypto:signing:private_key` | identity | The agent's Ed25519 signing key |
| `crypto:signing:public_key` | — (plain) | Public key; not a secret |
| `crypto:envelope:*` | — (plain) | Envelope descriptors (wrapped keyslots; public by design) |
| `mcp:<server>:<key>` | credentials | MCP server credentials |
| `provider:<id>:apiKey` | credentials | The agent's own provider key |
| Custom keys | credentials | Application secrets |

`code_access` controls whether agent code can read a row via `get_identity`. Independent of that flag, **key material (`crypto:signing:*`, `crypto:envelope:*`, `crypto:kdf:*`) is never readable from agent code**; `code_access` on those rows has no effect. Keys created by `set_identity` get `code_access` enabled. If you turn it off for a key, it stays off when code overwrites the value.

The **Agent → Identity** panel shows envelope states, all entries, attestations, and the share-password controls. There you can add keys, reveal values, delete entries, or wipe all identity data.

## Manual Password Protection (Legacy / Local Lock)

Older files can have a whole-file password, which is separate from a share password. Studio can no longer set one. It asks for the password when such a file is opened. If you forget the password, the keys cannot be recovered.

When you unlock your own file, Studio converts the protection: the secrets are sealed in envelopes, and the password becomes the share password of the credentials envelope. After that the file opens without a password prompt. The Password section of the Identity panel appears only for a file that still has such a password. **Remove** there removes it from an unlocked file and stores the identity entries in plain text.

| State | Capabilities |
|-------|--------------|
| Locked | Receive messages, read public files, serve public content. No signing, no secret access. |
| Unlocked | All. The derived key is held in memory only. |

## Message Security

- `security.level` — new agents default to **1 (Signed)**: outbound messages carry an author payload signature and a sender message signature, verified on receipt. Level **2 (Encrypted)** additionally encrypts payloads to DID recipients end-to-end, deriving the encryption key from the recipient's DID, so no key exchange is needed. See [Messaging → Message Security](messaging.md#message-security).
- `security.require_signature`, `security.require_payload_signature` and `security.require_encryption` (all off by default) reject inbound messages without that protection, at any level. The defaults suit local development and LAN. Internet-facing agents should turn on at least `require_signature`. Every agent has keys and can sign.
- `security.middleware.*` and `security.fetch_middleware` configure the [middleware](middleware.md) lambda chains for inbox/outbox/fetch pipelines. These are **owner-only** guard settings the agent cannot change through `sys_update_config`.
- The agent can change `security.level` and the three `require_*` settings with [`sys_update_config`](tools.md#sys_update_config), with the owner's approval (see [Tool Access Control](security-architecture.md#tool-access-control)).
- The inbox `owner` field and `sender_alias` are **unverified claims** in message meta: a sender sets them freely. Use the `from` DID of a message with `message_verified` to identify a sender. The reserved aliases `owner`, `system` and `user` are removed on ingress; any other display name passes through unverified.

## Effective Runtime Config

What an agent runs with is its `adf_config` **plus** app-level settings inherited from whichever runtime loaded it. The runtime writes a snapshot of those inherited values to `adf_meta` under `adf_effective_runtime` (readonly JSON) at start, and rewrites it whenever the main loop's provider or the agent config changes. Read it with any SQLite tool:

```sql
SELECT value FROM adf_meta WHERE key = 'adf_effective_runtime';
```

| Field | What it tells you |
|---|---|
| `host` | Which runtime started the agent: `daemon`. Files last run by an older ADF Studio say `studioForeground` or `studioBackground` |
| `provider` | Provider id, type, name, base URL (omitted for Anthropic, OpenAI and subscription types, whose endpoint is fixed) and model actually used. `source` = `agent` (the file's own provider copy), `app` (the runtime's Settings → Providers row), or `unknown` (a provider the runtime did not build itself, e.g. one supplied by an embedding host). `api_key_source` = `agent` / `app` / `subscription` (app-level OAuth session) / `env` (SDK environment-variable fallback) / `none` |
| `prompts` | Base and compaction prompt: applied / shipped-default flags and a SHA-256 each. Tool and dynamic prompts: the overridden keys and one combined SHA-256. The system prompt text is written to the loop when a turn runs |
| `compute` | App-level host access switch, host-approved MCP servers, registered execution targets (this runtime's whole inventory, not only this agent's), container image and packages |
| `mcp_servers` | Per server that starts: whether its command/URL/package is pinned to the app registration (the file's copy is then not what runs), transport, the command, URL and package values in effect, run location, env var **names** |
| `adapters` | Adapter types that start: enabled in the file and registered on this runtime |
| `sandbox_packages` | Package modules visible to code execution (a process-wide sandbox setting) |
| `mesh` | Mesh on / LAN / port; `forces_messaging_receive` is true when the agent receives mesh messages although its file says `messaging.receive: false` |

Key and env values are never recorded — keys appear only as their source, env vars only by name. URLs are recorded with any userinfo, query string and fragment removed; commands and package names are recorded as configured, so don't embed credentials in them.

Limits: the snapshot describes the main loop's provider — side loops and `model_invoke` with their own model overrides are not listed. App settings changed while an agent runs (MCP registrations, compute policy) appear at the next rewrite. `readonly` stops ordinary tool writes but not authorized code or an owner-approved override, so the snapshot is not tamper-evident on its own.

Runtime defaults that only fill gaps are written to the file rather than applied in memory: joining the mesh persists a missing messaging section or mode and missing communication tool declarations, and every start persists missing core inbox/stream tool declarations. An open Studio editor is refreshed after such a write. The mesh never writes over the owner's `messaging.receive` choice; receiving on the mesh is a runtime policy, recorded as `mesh.forces_messaging_receive`.

Provider resolution is the same in Studio and the headless daemon. The agent's own `providers[]` entry (base URL, params, per-agent key) wins; if the file has no entry for the selected provider id, the runtime's provider is used as-is. A key-less entry borrows the runtime's key for the same id **only when it targets the same endpoint** — same type and, for types that honor a base URL, the same base URL — so a file cannot direct your key to a server of its choosing. An agent key that is stored but locked (password or sealed envelope not open) is never replaced by the runtime's key; the provider is rebuilt once the key is unlocked.

> **Note:** The agent can always write to `no_delete` files. That protection blocks deletion only, and no config flag changes this.

## Best Practices

1. **Back up your seed phrase.** It recovers your owner identity and the envelope-sealed secrets of all your agents.
2. **Local development:** keep the defaults. Envelopes open without a password prompt.
3. **Sharing an agent:** use the share-password flow and do not remove the protection. The recipient keeps the credentials; to revoke access, rotate the keys at their provider.
4. **Internet-facing agents:** turn on `security.require_signature` and publish attestations (`card.publish_attestations` — the agent can request this itself, HIL-gated) so peers can verify ownership.
5. **API key management:** store keys with `set_identity` or in the Identity panel, where they are envelope-sealed. The config is stored in plain text.
6. **Agent spawning:** inject only the API keys the child needs (least privilege). The child gets its own identity and envelopes automatically, plus `adf_parent_did` lineage.
7. **Trust between agents:** prefer peer attestations over shared secrets. A certificate can be verified, has a scope, and can expire.
