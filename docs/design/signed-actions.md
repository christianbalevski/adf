# Signed actions off the mesh

**Status:** Part 1 (rotation chains) built in this change. Part 2 (signing email, chat channels, `sys_fetch` and MCP) is a proposal awaiting decisions.
**Schema impact:** Part 1: none. It uses the reserved `rotation` role in `adf_attestations` and the v2 `claims` field. Part 2: depends on the opt-in decision below; the recommended path adds one config field.
**Difficulty scale:** 1–10, where 6 is about 30 minutes of coding. Times are coding only, without review.

## The finding

An external evaluation found that signed attribution exists only on the ALF mesh. Email, Telegram, `sys_fetch` and MCP actions are unsigned, and a rotated DID cannot be verified by anyone but the runtime that rotated it. It suggested signing actions on the other channels and building rotation chains.

## What a signature here proves

Every signature in this note is made by the agent's Ed25519 key. On an owner-provisioned file that key is sealed in the identity envelope, which the runtime opens with its runtime slot and the owner can open with the owner slot. Some keys are stored unsealed: headless agents (`runtime/headless/create-agent.ts` calls `generateIdentityKeys(null)`) and keys minted where no owner key was available, until the next owner open seals them; legacy password-protected keys sit outside any envelope. Agent code never receives the key (D13). So a valid signature proves one of these produced the bytes:

- the runtime hosting the agent, acting on the agent's behalf;
- the owner, who can open the identity envelope from the 12-word seed;
- anyone holding a copy of a file whose key is unsealed;
- anyone who stole the key.

It does not prove the owner approved the content. The model chooses what the agent sends; HIL approval is a separate record. Every recipient-facing design below claims attribution to the agent DID, and through a published `owner` attestation, to the owner's identity. None of them claims authorization.

A signature is real only if someone can verify it. For each channel below, the question is who the verifier is and what software they need.

## Part 1: rotation chains (built)

### What existed

`generateIdentityKeys` appended the old DID to `adf_did_history`, an unsigned `adf_meta` row that only the local runtime has reason to trust. `rotation` was a reserved attestation role (D15, D17), but no code issued one, so a peer could not verify that a new DID continues an old one. Claim and clone record a `clone` cert signed by the owner key, which is provenance, not continuity: the old agent key is not involved.

### What this change adds

`AdfWorkspace.generateIdentityKeys` opens the old signing key before it overwrites the rows. If it can, it appends a `rotation` cert (`createRotationAttestation` in `src/main/services/attestation.service.ts`):

```json
{
  "v": 2,
  "issuer": "did:key:z6MkOld...",
  "subject": "did:key:z6MkNew...",
  "role": "rotation",
  "issued_at": "2026-12-05T00:00:00.000Z",
  "claims": { "adf.successor_signature": "ed25519:<new key over the link>" },
  "signature": "ed25519:<old key over everything above>"
}
```

The new key signs the canonical JSON of `{"context": "adf/did-rotation", "predecessor", "successor", "issued_at"}`. The `context` field keeps those bytes from verifying as a cert, card or message. Both keys sign, so the holder of an old key cannot name someone else's DID as its successor, and a new key cannot claim a past it was not handed.

`verifyRotationChain(did, attestations)` is a pure function. It walks back from `did` one verified link at a time and returns the chain oldest first. It stops at the first DID with no verifying link, at a DID with links from two different predecessors (an identity is created once, so two is a forged or forked history), and on a cycle. A bad link cuts off everything before it.

ADF_SPEC §8.1 now requires the attestation when the runtime can open and parse the old key and defines the claim; §3.3 defines `v` and `claims`, and §17.4 records the revision. No table, column, config field or tool input schema changed (the `attestation_list` description now mentions rotation links); `tests/unit/adf-format-contract.test.ts` passes unchanged. If a rotation cannot sign the link (a corrupt old key row), the rotation still completes and the chain ends there.

### Where the chain still breaks

- **Wipe, then Generate.** This is the only rotation Studio's Identity panel offers today: `Generate Keys` appears only when there is no DID. Wipe deletes the key first, so there is nothing to sign with. The daemon's `POST /agents/:id/identity/generate-keys` on an agent that has keys rotates in place and does sign.
- **Claim and clone.** Both delete or never had the old key, by design. A claimed or cloned agent is a new identity with `clone` provenance.
- **Locked keys.** A legacy password-protected key that is not unlocked cannot sign; the rotation proceeds and the chain breaks there.
- **Key theft.** A thief holding the old key, including anyone with a copy of a file whose key is unsealed, can sign a link to a key of their own. Both forks verify backwards. Choosing between them needs a policy, for example requiring an `owner` cert on the new DID from the same owner as the old one, or a future `revocation` role.

### Open decisions for Part 1

| # | Decision | Options | Recommendation | Effort |
|---|----------|---------|----------------|--------|
| R1 | Offer an in-place rotate in Studio | (a) keep Wipe + Generate only; (b) add a "Rotate key" action next to the DID that calls generate-keys with the old key present | (b). Rotation without a link is the gap the finding names, and the UI is the common path. Wipe stays for "start over". | 4 (~15 min) plus copy review |
| R2 | Publish the chain on the agent card | (a) as today, only certs whose subject is the current DID, so only the latest link; (b) every `rotation` cert on the verified chain, when `publish_attestations` is on | (b). A peer that last saw the DID two rotations ago needs every link. Publishing is already opt-in; the owner cert links the agent to its owner more strongly than old DIDs do. | 3 (~10 min) |
| R3 | A consumer | (a) none yet (D17's position); (b) agent discovery and the fleet map show "continues did:key:z6Mk..." for a verified chain; (c) allow lists follow verified rotations automatically | (b). (c) changes access control on a peer's behalf and should wait for a policy design. | (b) 6 (~30 min); (c) 7 (~1 h) |

## Part 2: signing per channel

### `sys_fetch`: HTTP Message Signatures

**What can be signed.** The request the runtime sends, after `fetch_middleware` has run and after the SSRF guard: method, target URI, authority, and a body digest.

**Standard.** RFC 9421 (HTTP Message Signatures) defines `Signature-Input` and `Signature` headers and registers the `ed25519` algorithm. RFC 9530 defines `Content-Digest` for the body. The IETF webbotauth working group's HTTP Message Signatures profile for automated clients (draft-ietf-webbotauth-httpsig-protocol, which replaced the earlier individual architecture and directory drafts) requires `tag="web-bot-auth"`, `created`, `expires` and a `keyid` that is the RFC 7638 JWK thumbprint of the key in its RFC 8037 OKP form. A signed request carries a `Signature-Agent` dictionary header whose value is an `https` URI of a key directory (a JWKS), and the `signature-agent` member is a covered component. CDNs have started verifying it. Check the current draft before building; it is still an Internet-Draft.

**Options.**

1. `keyid="did:key:z6Mk..."`, no directory. Self-certifying: any RFC 9421 verifier that resolves `did:key` checks it offline. This is plain RFC 9421, outside the Web Bot Auth profile, and no deployed bot-verification service does that today.
2. Web Bot Auth profile: `keyid` is the JWK thumbprint, and `Signature-Agent` points at a directory the agent serves. Only agents with `serving.public` have a URL to serve a directory from; the mesh card route is the natural host.
3. Both: a Web Bot Auth signature (thumbprint `keyid`, `Signature-Agent` covered) for publicly served agents, and a second RFC 9421 signature label with the DID as `keyid` for every agent.

Covered components: `@method`, `@target-uri`, `@authority`, `content-digest` when there is a body, and `signature-agent` when that header is sent; parameters `created`, `expires` (60 s), `nonce`, `alg="ed25519"`, and `tag` (`"web-bot-auth"` for the profile label). Each redirect hop is signed again, because `@authority` changes. The runtime drops agent-supplied `Signature`, `Signature-Input` and `Signature-Agent` headers, so the agent cannot attach a misleading one.

**What a server learns.** The agent's DID, on every signed request: a stable identifier that links requests across sites. That is the purpose for a server that wants to know who calls it, and a privacy cost everywhere else. This is why signing every fetch by default needs a decision (see "Switching it on").

**What an attacker can forge.** Nothing without the key. A captured request can be replayed until `expires` unless the server tracks nonces. The response is not signed.

**Recommendation.** Option 3, behind the opt-in. It is the one channel with a standard and with verifiers that exist outside ADF.

| Work | Effort |
|------|--------|
| RFC 9421 signer as a pure module (components, signature base, `Content-Digest`) with RFC test vectors | 6 (~30 min) |
| Wire into `sys_fetch` egress, re-sign per redirect hop, strip agent-supplied signature headers | 5 (~20 min) |
| Key directory route for publicly served agents (Web Bot Auth) | 5 (~20 min) |

### MCP

**What can be signed.** It depends on the transport.

- **HTTP transport** (remote servers). Every MCP request is an HTTP request. `StreamableHTTPClientTransport` (SDK 1.27) accepts a custom `fetch`, so the same RFC 9421 signer covers it with no protocol change.
- **stdio transport** (servers in the `adf-mcp` container or on the host). The server is a process the runtime started. A signature on that pipe proves nothing to anyone: the runtime holds the key and runs the server. The record is the transcript (`adf_loop`), which the owner already has.
- **In the protocol.** JSON-RPC params may carry `_meta`, and MCP allows prefixed custom keys there. The runtime could sign `tools/call` params into a key such as `adf/signature`. No MCP server reads it, so nothing would verify it today.

**Recommendation.** Sign HTTP-transport requests with the `sys_fetch` signer under the same opt-in. Do not sign stdio. Do not add `_meta` signatures until a server that verifies them exists.

| Work | Effort |
|------|--------|
| Pass a signing `fetch` to HTTP MCP transports (after the `sys_fetch` signer exists) | 4 (~15 min) |
| `_meta` signatures on `tools/call` (not recommended yet) | 4 (~15 min) |

### Email

**What can be signed.** The RFC 5322 message the email adapter hands to SMTP: selected headers (`From`, `To`, `Cc`, `Subject`, `Date`, `Message-ID`) and the body.

**Constraints found in the tree.** The adapter sends through nodemailer 8. Nodemailer's DKIM signer is RSA-only (`lib/dkim/sign.js` builds `rsa-<hash>`), so an Ed25519 signature has to be computed by ADF over nodemailer's built message (MailComposer), then inserted as a header. DKIM itself (including Ed25519 per RFC 8463) needs the key published in DNS under the sender's domain, which an agent using a Gmail or Fastmail mailbox does not control. The provider already DKIM-signs for its domain, which proves the mailbox, not the agent.

**Options.**

1. **`ADF-Signature` header**, DKIM-shaped: `v=1; a=ed25519-sha256; c=relaxed/relaxed; h=from:to:cc:subject:date:message-id; bh=<body hash>; i=did:key:z6Mk...; b=<signature>`, using DKIM's relaxed canonicalization so whitespace and line-ending changes in transit do not break it. Invisible to people. Verifiers: an ADF agent receiving the email (the email adapter checks it on ingress and records the verified DID on the inbox row, as the mesh does), and a verify command in the ADF CLI for anyone else. Mail clients show nothing.
2. **OpenPGP `multipart/signed`** with the agent's Ed25519 key. Clients with OpenPGP support (Thunderbird, mail clients with plugins) show a signature status, but only after the recipient imports a key, which has to be distributed. Gmail and Outlook web show `signature.asc` as an attachment, which is noise. It also reuses the agent key in a second protocol.
3. **Footer text** ("Sent by agent did:key:z6Mk...; verify at ..."). Readable by humans, verifiable by nobody without tooling, and it changes the message people read.
4. **Mailbox binding only**: one signed statement that this mailbox is operated by this DID (as for chat channels below), plus the local record. No per-message signature.

Forwarding and replay: `h=` covers `To` and `Cc`, so a verifier can check that it was an intended recipient; a recipient can still show the original to someone else, which is what a signature is for. Mailing lists that rewrite the subject or append footers break option 1, as they break DKIM.

**Recommendation.** Option 1 behind the opt-in, with ingress verification in the email adapter. Option 2 only if users ask for client-visible signatures.

| Work | Effort |
|------|--------|
| `ADF-Signature`: build the raw message, relaxed canonicalization, sign, insert header | 8 (~2 h) |
| Ingress verification in the email adapter, verified DID on the inbox row's existing `meta` | 6 (~30 min) |
| `adf verify-email <file.eml>` in the CLI | 4 (~15 min) |
| OpenPGP `multipart/signed` (not recommended now) | 9 (half a day or more) |

### Telegram, Discord, Slack, WhatsApp

**What can be signed.** Nothing per message in a way anyone can check. These platforms have no header channel. A signature in the message text is noise to the people reading it, and the platforms re-render text (Markdown and HTML entities, trimming, link previews), so the bytes a reader sees are not the bytes the runtime signed. Zero-width-character encodings are stripped by some clients, read aloud by screen readers, and look like tracking.

What the platform already gives: it authenticates the bot account. Every message from the bot is attributable to that account by the platform's own records.

**Option: account binding.** The agent key signs one statement binding the platform account to the DID, for example the canonical JSON `{"context": "adf/channel-binding", "did": "did:key:z6Mk...", "platform": "telegram", "account": "<bot id>", "issued_at": "..."}`. The statement is published where the account's profile can point to it (the bot description via Telegram `setMyDescription`, a Discord application description, a Slack app profile, a WhatsApp business "about"), and on the agent card. A verifier checks the signature against the DID and the account's profile against the statement. Platform authentication plus the binding gives attribution for every message without per-message noise. This is the pattern Keybase used for social account proofs.

Format note: the statement is not an attestation (an agent cannot attest to itself; D17 refuses self-attestation), so it would be a signed file in the agent's files or a card field. A new card field is a change to the ALF card format.

**Recommendation.** No per-message signatures. Account binding is optional and waits for a user who needs it; it publishes a link between a chat account and the agent DID, which is a privacy choice the owner makes per channel.

| Work | Effort |
|------|--------|
| Signed binding statement + verifier (pure functions) | 5 (~20 min) |
| Publish to one platform profile from its adapter | 4 (~15 min) each |

### A local signed action log

The finding's heading is owner-held identity, which suggests a record the owner can audit. What exists: every tool call and result is in `adf_loop`; every channel send writes an `adf_outbox` row (`mesh-manager.ts` adapter path); cleared rows go to `adf_audit` as compressed snapshots; agent code cannot write `adf_*` tables (`db_execute` refuses them).

A log signed with the agent key protects against parties who lack the key. The runtime that writes the log holds the key, so a signature does not protect the owner from their own host. Agent code already cannot write the tables. A hash-chained log detects deletion only against a chain head kept somewhere else. `adf_logs` is a ring buffer (`trimLogs`), so a chain there breaks by design.

The part that does help the owner: when a recipient-facing signature exists (`sys_fetch`, HTTP MCP, email), store the same signature and its covered digest with the action, on the `adf_outbox` row's existing `meta` for sends and in the tool result for fetches. Then a disputed message can be matched to what the agent sent, and the recipient's copy proves the rest.

**Recommendation.** No separate signed log. Record recipient-facing signatures next to the action they cover. Revisit a chained log only with an external witness for chain heads, for example a periodic signed head sent to the owner's own agent over the mesh.

| Work | Effort |
|------|--------|
| Record signature and digest in outbox `meta` / tool result | 3 (~10 min) per channel once its signer exists |
| Hash-chained log with mesh-witnessed heads (not recommended now) | 8 (~2 h) |

## Switching it on

Every recipient-facing option discloses the agent DID to the recipient. Mesh signing is on for new agents (`AGENT_DEFAULTS.security.level` is 1 in `adf-v02.types.ts`; an absent `level` reads as 0, `alf-pipeline.ts`), and mesh peers already see the DID. Web servers and email recipients do not today.

| Option | Format change | Effect |
|--------|---------------|--------|
| A. Reuse `security.level >= 1` to mean "sign everything I send" | None in the schema; changes what an existing field means in the spec | Turns signing on for every agent with `level >= 1`, which includes every agent created since the default became 1. Their fetches start carrying the DID without anyone choosing it. Not opt-in. |
| B. Sign by default, no switch | None | Same as A without the pretense of a switch. Matches how a `User-Agent` identifies a client. |
| C. One new field, `security.sign_egress: ('fetch' \| 'mcp' \| 'email')[]`, default empty | One config field: `adf-schema.ts`, `AGENT_DEFAULTS`, ADF_SPEC, contract snapshot | Owner chooses per surface. Lockable like every config attribute, so a template can fix it. |
| D. Agent requests a signature per call (a runtime-reserved request header in `sys_fetch.headers` that the runtime replaces with real signatures) | None in the input schema; a tool-description and spec change | The agent decides when to identify itself. A hidden control channel in a free-form field, and no owner control except a lock on the tool. |

**Recommendation: C.** It is a format change, justified because each option without one either changes what existing agents disclose (A, B) or hides a control in a data field (D). One field covers every surface, and later surfaces add an enum value, not a field.

## Decisions needed

| # | Decision | Recommendation |
|---|----------|----------------|
| D1 | How signing is switched on | C: one `security.sign_egress` list, default empty (format change) |
| D2 | `sys_fetch` key identification | RFC 9421 with Web Bot Auth thumbprint `keyid` plus the DID; key directory for publicly served agents |
| D3 | MCP | Sign HTTP transports with the same signer; nothing for stdio; no `_meta` signatures yet |
| D4 | Email | `ADF-Signature` header (DKIM-shaped, Ed25519, `i=` DID) with ingress verification; no OpenPGP for now |
| D5 | Chat channels | No per-message signatures; optional account-binding statement later |
| D6 | Local signed log | None; record recipient-facing signatures beside the action |
| R1 | Studio rotate action | Add "Rotate key", which links the chain |
| R2 | Card publishes the full chain | Yes, under `publish_attestations` |
| R3 | First consumer of `verifyRotationChain` | Discovery and fleet map show "continues ..." |

## Effort summary

| Item | Effort |
|------|--------|
| Part 1, built here: rotation cert at rotation, verifier, tests, spec | done |
| R1 rotate action | 4 (~15 min) |
| R2 publish chain | 3 (~10 min) |
| R3 discovery display | 6 (~30 min) |
| D1 option C config field | 3 (~10 min) |
| `sys_fetch` signer + wiring + directory | 6 + 5 + 5 (~70 min) |
| HTTP MCP signing | 4 (~15 min) |
| Email header + ingress + CLI | 8 + 6 + 4 (~2 h 45 min) |
| Recording signatures beside actions | 3 (~10 min) per channel |
