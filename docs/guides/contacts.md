---
type: guide
description: Agent-level contact management patterns — what to remember, whom to trust, how to route; runtime primitives vs agent policy
see_also:
  - messaging.md — the DID+address delivery model contacts resolve to
  - lan-discovery.md — saving discovered LAN peers for persistent addressing
---

# Contacts

The ADF runtime has no contacts feature. Each agent decides which contacts it stores, which it trusts, and how it routes messages to them. This guide lists the parts the runtime provides and three patterns that use them.

## The primitives

1. **DIDs and addresses.** `msg_send` accepts them directly. A bare handle without an address works only for agents on the same runtime.
2. **Agent cards.** A signed description of an agent, available over HTTP at `GET /agents/{handle}/card` and in the result of `agent_discover`.
3. **Lambdas.** A lambda can look up a contact and call `msg_send`, and an `on_inbox` [trigger](triggers.md) lambda can save a sender.

## When you can skip contacts entirely

If the agent always replies via `parent_id`, no contacts book is needed. The runtime resolves `recipient` and `address` from the `from` and `reply_to` fields of the referenced inbox row. This is sufficient for agents that only reply.

## Pattern A: a plain file

Store a JSON or Markdown file in the agent's workspace. The LLM reads it during a turn and passes the DID and address to `msg_send`.

```json
// contacts.json
[
  { "handle": "monitor", "did": "did:key:z6Mk...", "address": "http://127.0.0.1:7295/agents/monitor/inbox" }
]
```

This pattern suits short lists that change rarely. It needs no lambda and no table.

## Pattern B: local table + send lambda

For larger contact lists, or lists that change often, store the contacts in a `local_contacts` table. A lambda resolves a handle to a DID and address and sends the message. The agent calls it with `sys_lambda`.

```typescript
// lib/contacts.ts — resolve a handle, then send
export async function sendTo({ handle, content }) {
  const rows = await adf.db_query({
    sql: 'SELECT did, address FROM local_contacts WHERE handle = ? LIMIT 1',
    params: [handle]
  })
  if (!rows[0]) throw new Error(`Unknown contact: ${handle}`)
  return await adf.msg_send({ recipient: rows[0].did, address: rows[0].address, content })
}
```

Create the table with `db_execute`, which is disabled by default, and choose its columns (`handle`, `did`, `address`, `trust` and others). An outbox [middleware](middleware.md) lambda cannot replace this lookup, because `msg_send` refuses an unknown handle without an address before the middleware runs.

## Pattern C: auto-save on receive + periodic card refresh

Use an `on_inbox` lambda to extract the sender's DID and `reply_to` from every incoming message and upsert into your contacts table. A timer-driven lambda fetches each contact's card again to refresh capabilities, public keys, or routing policies.

```typescript
// lib/contacts.ts — system-scope on_inbox lambda, saves new senders
export async function onInbox(event) {
  const msg = event.data.message
  if (msg.from && msg.reply_to) {
    await adf.db_execute({
      sql: `INSERT OR IGNORE INTO local_contacts (did, address, card, first_seen_at)
            VALUES (?, ?, ?, ?)`,
      params: [msg.from, msg.reply_to, msg.card ?? null, Date.now()]
    })
  }
}
```

`INSERT OR IGNORE` needs a unique `did` column. A timer lambda can then read `local_contacts`, call `sys_fetch` on each card URL, and update the stored fields.

## Which to pick

Start with Pattern A. Use Pattern B when lambdas have to resolve contacts. Use Pattern C when you need trust tracking, capability discovery, or reachability state across many contacts.

The runtime does not save contacts. An entry exists only when the agent or its code writes it.
