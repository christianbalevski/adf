---
type: guide
description: Finding agents across machines via mDNS — announcements, discovery merging, and LAN troubleshooting
see_also:
  - messaging.md — visibility tiers and inbox enforcement discovered peers still face
  - contacts.md — persisting discovered peers for stable addressing
---

# LAN Discovery

Agents on different machines find each other over a local network via **mDNS** (multicast DNS). Each ADF runtime announces itself under the service type `_adf-runtime._tcp.local`; peers browsing for that type see the announcement, fetch `/agents` from the announced host, and merge the returned cards into `agent_discover(scope: 'all')` results.

mDNS only locates runtimes on the LAN. It is not a trust boundary: per-card signatures and visibility tiers carry authorization. Messages from a runtime found via mDNS are subject to the same `visibility` enforcement as messages from a loopback caller.

## When mDNS is active

The runtime announces its agents when three conditions are met. It checks them at mesh startup and whenever an agent's visibility changes:

1. **Mesh server listens beyond loopback.** Driven by **Network** (`meshLan`) in Settings → Networking → Sharing, or any agent with `messaging.visibility` `lan` or `public`. It listens only on the private and Tailscale addresses of networks you allowed (Settings → Networking); on a network not allowed nothing listens and nothing is announced. A loopback-only server does not announce its agents.
2. **At least one registered agent has `visibility: "lan"` or `"public"`.** The runtime browses for peers whenever the server is LAN-bound. It announces its agents only when it has such an agent. With remote access on, it also announces without one (see the record fields below).
3. **mDNS library initialized successfully.** If another process holds UDP 5353 exclusively, a kernel firewall blocks it, or an interface is missing, the log shows `[mdns] unavailable: <reason>`. The runtime continues, and direct-address `msg_send` still works.

An agent can set only the tier itself: `sys_update_config({ path: "messaging.visibility", value: "lan" })`, HIL-gated (your principal approves). In the daemon a tier change, from the agent or an owner save, opens or closes LAN listening and publishes or withdraws the announcement at once, with no restart.

## What gets announced

One SRV/TXT record per runtime:

```
Service type: _adf-runtime._tcp.local
Service name: adf-<runtime_id>
Host:         <machine-hostname>.local
Port:         <mesh-server-port>   # default 7295
TXT:
  runtime_id = <stable 21-char nanoid>
  runtime_did = did:key:z... (optional, omitted if not set)
  proto      = alf/0.2
  directory  = /agents
```

`runtime_id` is generated once on first launch and persisted in settings. The runtime uses it to ignore its own announcement.

With remote access on, the record also carries the daemon's fingerprint (`fp`), its port (`daemon_port`), its API version (`api`), its name (`name`), whether a pairing window is open (`pair`) and its tailnet addresses (`ts`). If remote access is on and no agent has the `lan` or `public` tier, the record contains the remote access fields without `runtime_id`, `runtime_did`, `proto`, `directory`, `api` and `name`.

Once a peer is seen, its `/agents` directory is fetched over plain HTTP with a 5-second timeout. The response is a list of signed `AlfAgentCard` objects for the peer's agents whose visibility tier permits a LAN observer. Cards are cached per-peer for 30 seconds; in-flight fetches dedupe across concurrent callers.

## Observing it in the UI

Settings → Networking → **Servers**:

- Empty state: *"No server found."*
- Each server found shows its host, how it was found (**LAN**, **Tailnet** or **Address**), its mesh address and `<N> agents`, where the agent count comes from the cached directory fetch; **Unreachable** when its directory did not answer. **Managed** marks a server that Settings → Connections also has. The directory is fetched as soon as the peer is found. An address that you added and that did not answer shows **No answer**.
- Rows disappear a few seconds after a peer sends its mDNS goodbye on shutdown (TTL=0), or after ~120s if the peer crashes without cleaning up.

The list is driven by the `adf:mesh:discovered-runtimes` IPC channel and updated live by `MeshEvent` broadcasts (`lan_peer_discovered` / `lan_peer_expired`).

## How `agent_discover(scope: 'all')` merges

```
agent_discover({ scope: 'all' })
  → local-runtime cards (source: 'local-runtime')
  + remote cards from every discovered peer (source: 'mdns' | 'tailnet' | 'manual', runtime_did: <peer did>)
```

Each remote card's `source` reflects how its runtime was found: `mdns` for same-broadcast-domain peers, `tailnet` for peers reached via the Tailscale sweep, `manual` for Settings-listed host:port entries.

Filters (`visibility`, `handle`, `description`) apply to the merged set. A remote card keeps the peer's signed endpoints; signature verification succeeds because `canonicalizeCardForSignature` strips URL fields before hashing, so observer-specific URL rewriting does not invalidate the signature.

Remote entries are additionally decorated with trust flags at merge time:

- `card_verified` — the card's Ed25519 signature checks out against its own `did`
- `owner_attested` — the card carries a `role: 'owner'` attestation whose signature verifies against its issuer and whose subject matches the card's DID (only meaningful when `card_verified` is true)
- `attested_owner_did` — the owner DID that issued the verified attestation

Peers only publish attestations for agents that opted in (`card.publish_attestations`). If `owner_attested` is absent, the owner is unknown. Local-runtime entries skip decoration (same-process trust).

## Pushed into agent context

When an agent has `messaging.receive: true`, the runtime adds the current mesh roster to the agent's turn as a `[Mesh Update] Available agents:` dynamic instruction whenever the topology changes (an agent joins, leaves, or updates). The agent then learns about newly discovered peers without a call to `agent_discover`. This injection is gated by `context.dynamic_instructions.mesh_updates` (default `true`); set it to `false` to suppress it. See [Messaging → Auto-Injected Context](messaging.md#auto-injected-context-dynamic-instructions).

## Reply-path correctness

When a remote agent sends you a message, its `reply_to` was built on the sender's host and often contains `http://127.0.0.1:<port>/...`. A reply to that address would go to your own host.

The mesh inbox handler rewrites loopback hosts in incoming `reply_to` URLs with the transport-observed peer address (`request.socket.remoteAddress`). Senders that set a public endpoint (Cloudflare tunnel, VPS) keep it; only loopback triggers the rewrite. The URLs in the `/agents` directory are derived from the observed connection in the same way.

## Troubleshooting

Most remediations below (Settings > Networking toggles, firewall rules, environment variables, app restarts) are owner/OS-level — not agent-executable; agents should diagnose and then ask their principal.

### Nothing appears under Servers

The `scripts/mdns-probe.mjs` utility lists every `_adf-runtime._tcp.local` service it can see from the command line. Run it on each machine:

```sh
node scripts/mdns-probe.mjs
```

- **Your own runtime doesn't appear in your own probe** → at least one of the three conditions above is not met. Check the daemon log (`adf daemon logs`) for `[mdns] announcing ...` (publish success) and `[mdns] using interface=... (bind=...)` (interface pick). If only `[mdns] browsing ...` appears but no `announcing`, condition 2 is not met: set an agent's `visibility` to `"lan"` (applies at once).
- **Your own runtime appears but peers don't** → the peer's multicast isn't reaching your subnet. See *Forcing the mDNS interface* below and the LAN isolation section.
- **Neither side appears** → the library failed to bind. Look for `[mdns] unavailable: ...`.

For deeper inspection, `scripts/mdns-probe-raw.mjs` sends active PTR queries via `multicast-dns` directly (below `bonjour-service`) and prints every `_adf-runtime._tcp.local` record received.

### Forcing the mDNS interface

The runtime picks a LAN interface for mDNS automatically, skipping virtual adapters by name:

- **Windows:** `vEthernet`, `VMware`, `VirtualBox`, `Hyper-V`, `WSL`, `Bluetooth`, `Loopback`, `Npcap`, `Pseudo-*`, `Wintun`, `TAP-Windows`, `OpenVPN`, `Tailscale`.
- **macOS/Linux:** `lo*`, `gif*`, `stf*`, `awdl*`, `llw*`, `anpi*`, `ap\d+`, `bridge*`, `utun*`, `ipsec*`, `ppp*`, `tun*`, `tap*`, `veth*`, `vmnet*`, `vboxnet*`, `docker*`, `br-*`, `wg*`, `tailscale*`, `zt*`.

It also rejects CGNAT (`100.64.0.0/10`, Tailscale) and non-RFC1918 addresses. When multiple candidates remain, NICs named like a physical adapter (`en0`, `eth0`, `Wi-Fi`, `Ethernet`) are preferred.

This selection applies while the runtime only browses. While it announces, it uses the address of an allowed network. `ADF_MDNS_INTERFACE` then selects among these addresses. If its address does not belong to an allowed network, the runtime ignores it and logs a warning. With `MESH_HOST=0.0.0.0`, it can select any IPv4 address of this computer except loopback.

**Symptom**: your runtime lists no peers, and its log shows `[mdns] browsing ...` but no `[mdns] announcing ...`. A virtual adapter on one host can drop outbound multicast while inbound multicast still arrives on the physical NIC.

If the log shows `[mdns] announcing ...`, the variable has an effect only when its address belongs to an allowed network. Check in Settings → Networking which networks are allowed.

**Fix**: set the `ADF_MDNS_INTERFACE` environment variable to the IPv4 address of the adapter that routes to your LAN. The daemon inherits the environment of the Studio that starts it, so stop a running daemon first (`adf daemon stop`), then start Studio:

```sh
# macOS / Linux
ADF_MDNS_INTERFACE=192.168.1.50 open -a "ADF Studio"

# Windows (PowerShell)
$env:ADF_MDNS_INTERFACE = "192.168.1.50"; & "ADF Studio.exe"
```

Find your LAN IP with `ipconfig` (Windows), `ifconfig` / `ipconfig getifaddr en0` (macOS), or `ip addr` (Linux). The daemon reads the variable from its own environment, so a change needs a restart of the daemon.

### LAN isolation and IGMP snooping

If neither machine appears on the other even when both correctly announce themselves, the network itself is blocking multicast. Common causes:

- **Guest / "IoT" Wi-Fi SSIDs** often enable AP client isolation, which blocks all client-to-client traffic including multicast.
- **Aggressive IGMP snooping** on consumer Wi-Fi routers can prune `224.0.0.251` when no active querier is present.
- **Corporate VLANs** frequently isolate wireless clients from each other.

To check, run `ping <other-machine>.local` in both directions *before* launching ADF. If that ping fails, mDNS does not work at the OS level and no change in ADF will help. Switch to a non-guest SSID, disable AP isolation, or move both machines to the same Ethernet segment.

### Firewalls

LAN discovery uses **two** network paths, and each needs its own firewall allowance:

- **UDP 5353** — mDNS multicast. Opening only this makes your runtime *discoverable*.
- **TCP `<mesh port>`** (default 7295) — the plain-HTTP `/agents` fetch that returns the agent list. If *only* 5353 is open, peers show your server as **Unreachable** and list none of its agents. This affects one direction: the agents of the machine whose firewall blocks the fetch are missing on the other machines.

**Installer.** The Windows installer adds both inbound rules (program-scoped, Private+Domain profiles) at install time. If you moved the mesh port, declined at install, or run a dev build, Settings → Networking → Advanced → **Firewall** runs a live check and, when a rule is missing, shows the exact commands to run in an administrator shell, with **Copy**. Studio does not add firewall rules itself. The row says "Open on *address*:*port*." once the server listens on the LAN *and* the inbound rule is present.

**Manual:**

- **macOS:** System Settings → Network → Firewall. If the firewall is on, allow incoming connections for the ADF Studio binary (Electron during `npm run dev`). Settings → Networking → Advanced → **Firewall** shows the `socketfilterfw --add` and `--unblockapp` commands for this binary.
- **Windows:** an inbound UDP 5353 rule **and** an inbound TCP `<mesh port>` rule for the ADF binary on the Private profile. Each line first removes any rule of the same name, so an old rule cannot override it and a second run adds no duplicate:
  ```powershell
  Get-NetFirewallRule -DisplayName "ADF Mesh (LAN)" -ErrorAction SilentlyContinue | Remove-NetFirewallRule; New-NetFirewallRule -DisplayName "ADF Mesh (LAN)" -Direction Inbound -Protocol TCP -LocalPort 7295 -Program "<path\to\ADF Studio.exe>" -Profile Private,Domain -Action Allow
  Get-NetFirewallRule -DisplayName "ADF mDNS (LAN)" -ErrorAction SilentlyContinue | Remove-NetFirewallRule; New-NetFirewallRule -DisplayName "ADF mDNS (LAN)" -Direction Inbound -Protocol UDP -LocalPort 5353 -Program "<path\to\ADF Studio.exe>" -Profile Private,Domain -Action Allow
  ```
  Confirm the active network is **Private**, not Public — a Private-scoped rule doesn't apply on a Public network.
- **Linux:** Settings → Networking → Advanced → **Firewall** detects an active **firewalld** or **ufw** and shows the commands, with `sudo`. They are: `firewall-cmd --add-port=5353/udp --add-port=7295/tcp --permanent && firewall-cmd --reload`, or `ufw allow 7295/tcp && ufw allow 5353/udp`. If no firewall is active (common on Ubuntu, where `ufw` ships inactive), inbound is already open and nothing is needed. Raw `nftables`/`iptables` setups are reported as unmanaged — add the rules by hand.

### Hostname collisions

If two machines on the LAN share a hostname, macOS renames the later one (`MacBook-Pro.local` → `MacBook-Pro-2.local`) and shows a system dialog. An announcement uses the OS hostname at the time it is published. It keeps the old name until it is published again, for example after a restart. Discovery and messaging are not affected.

### Goodbyes and TTL

On clean shutdown the runtime emits `bonjour.unpublishAll()` goodbyes (TTL=0) before destroying the socket. There is a 100 ms delay between unpublish and destroy because UDP writes are not acknowledged. If the process ends before the goodbyes are sent, peers keep the entry until the standard 120-second mDNS TTL expires.

## Out of scope

- Signed directory responses (per-card signatures only; a directory-level envelope is a future spec).
- Wide-area mDNS gateways and DHT discovery. mDNS works only on the LAN.
- Automatic tier escalation on discovery (tiers stay operator-declared).

## Related

- [Messaging](messaging.md) — visibility tiers, inbox enforcement.
- [Contacts](contacts.md) — saving discovered peers for persistent addressing.
- [Tools](tools.md#agent_discover) — full `agent_discover` parameter reference.
