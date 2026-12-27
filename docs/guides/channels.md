---
type: reference
description: Channel adapter reference — addressing, content modes, form render contracts, credentials and self-setup, offline catch-up, group context, chat_info
see_also:
  - messaging.md — setup steps for the owner per platform (BotFather, app manifests, Settings UI)
---

# Channels — Agent Reference

This is the reference for sending and receiving over channel adapters
(telegram, slack, whatsapp, whatsapp_agent, discord, email). The `msg_send` tool
description links to it. Setup instructions for the owner (credentials, app
manifests, pairing) are in [messaging.md](messaging.md#channel-adapters).

**The `email` adapter does not give access to a mailbox.** It lets someone message
you by email: it takes only new unread mail from INBOX (and marks it read there),
and it cannot search, label, move or sort a mailbox. When your principal wants you
to work with their Gmail (search, read, label or send), connect the
Gmail MCP server instead. Studio includes a Google sign-in for it, so it needs
no app password and no Google Cloud project. They set it up once in **Settings →
MCP servers → + Add MCP Server → Gmail**, **Turn on host access**, **Sign in to
Gmail**, and set **Agent access** to **On**. You then attach it with
`mcp_install` and the name `gmail`. Details: [mcp-integration.md](mcp-integration.md#making-settings-servers-available-to-agents).

## Addressing

First contact uses `{adapter}:{platform-id}` as `recipient` (no `address`):

| Adapter | Recipient format | Notes |
|---------|------------------|-------|
| telegram | `telegram:123456789` | User or chat id (groups are negative ids) |
| slack | `slack:C0123ABC` / `slack:U0123ABC` | Channel id, or user id (DM conversation opened automatically) |
| whatsapp | `whatsapp:15551234567` / `whatsapp:<id>@g.us` | Linked number. Bare number (digits) or full JID; groups end `@g.us`; people with a privacy id appear as `<id>@lid`. Use that id unchanged |
| whatsapp_agent | `whatsapp_agent:user:50972923564215` | Official agent. Reaches only the person who created the agent; copy the id from their message's `chat_id`. No phone numbers, no groups |
| discord | `discord:<channel_id>` | Channel id for both DMs and guild channels |
| email | `email:person@example.com` | |

**Replies: prefer `parent_id`.** `msg_send(parent_id, content)` resolves the
adapter, chat, and platform threading (Telegram reply, Slack thread, WhatsApp
quote, email `Re:` + References) from the parent message. Omit `recipient`.

## Content modes

`content` + optional `content_type` on `msg_send`. Three modes:

| Mode | `content_type` | telegram | slack | whatsapp / whatsapp_agent | discord | email | mesh (agent) |
|------|----------------|----------|-------|----------|---------|-------|--------------|
| Markdown (default) | *(omit)* | native (HTML) | native (mrkdwn) | native | native | text + HTML body | as-is |
| HTML | `text/html` | tag subset (sanitized) | → plain text | → plain text | → plain text | **full HTML body** | as-is |
| Form | `application/vnd.adf.form+json` | **native surfaces** (below) | → text questionnaire | → text questionnaire | → text questionnaire | → text questionnaire | as-is (parse `content`) |

Use markdown by default. Use `text/html` only for email, or for telegram when
the tag subset is sufficient. Use forms only for telegram. On other channels
write a normal message and parse the reply yourself.

Invalid form content fails the send with the reason. `msg_send` checks the JSON
and the schema (including a missing `render`) before it sends. The telegram
adapter checks that the form meets the requirements of the selected `render`.

## Forms (`application/vnd.adf.form+json`)

`content` is the form JSON:

```jsonc
{
  "id": "checkin1",                  // [a-z0-9_-], <=16 chars
  "title": "Sprint check-in",        // optional, <=200 chars
  "render": "compact",               // REQUIRED — you choose the surface (below)
  "questions": [                     // 1-10 questions; ids [a-z0-9_-] <=8 chars
    { "id": "q1", "text": "Status?", "type": "choice",
      "options": [ { "id": "ok", "label": "On track" }, { "id": "risk", "label": "At risk" } ] },
    { "id": "q2", "text": "Anything else?", "type": "text" }
  ],
  "fallback_text": "..."             // optional: overrides the auto text questionnaire on non-native adapters
}
```

Question types: `choice` (single select, 1-12 options), `multi` (multi
select + Done), `text` (free reply). Option labels ≤100 chars.

### `render` — the Telegram surface you choose

| `render` | Shape contract | You get |
|----------|----------------|---------|
| `poll` | Exactly 1 `choice`/`multi` question, 2–10 options, title+question ≤300 chars, labels ≤100 | A native Telegram poll. A changed vote arrives as a new answer; retractions are ignored. |
| `compact` | All questions `choice`/`multi` | One message with one combined keyboard: each question's options share rows horizontally (4 buttons per row max; the Done button of `multi` is in the last row). Multi-question forms prefix each question's first button `1 ·`, `2 ·`; single-question forms are unnumbered. Answered questions collapse to ✓; message finalizes into a summary when all are answered. |
| `per_question` | Any shape | One message per question; `text` questions prompt for a reply. |

A shape that doesn't satisfy your chosen `render` fails the send with the
reason (e.g. `render 'poll' rejected: has 3 questions (polls hold exactly
one)`). Other adapters render the text questionnaire and ignore the value of
`render`.

### Answers

Each answer arrives as a normal inbox message threaded to your form:

```jsonc
{
  "content": "On track",                        // human-readable answer
  "parent_id": "<your form's outbox id>",
  "source_context": {
    "form_id": "checkin1", "question_id": "q1",
    "answer_id": "ok",                          // or array for multi
    "answer_value": "On track",
    "chat_id": ..., "reply_to_message_id": ...
  }
}
```

Free-text answers arrive as normal replies with the same `parent_id` and
without the `form_id` keys. The runtime does not combine answers: collect them
until every `question_id` you sent has one. When a question has several
answers, use the latest.

## Credentials and self-setup

Adapter credentials are identity rows in your `adf_identity` table with
purpose **`adapter:{type}:{KEY}`**. Each adapter reads fixed key names. Do not
use other names:

| Adapter | Required | Optional |
|---------|----------|----------|
| telegram | `adapter:telegram:TELEGRAM_BOT_TOKEN` | |
| slack | `adapter:slack:SLACK_APP_TOKEN`, `adapter:slack:SLACK_BOT_TOKEN` | |
| discord | `adapter:discord:DISCORD_BOT_TOKEN` | `adapter:discord:DISCORD_APPLICATION_ID` (registers the slash command) |
| email | `adapter:email:EMAIL_USERNAME`, `adapter:email:EMAIL_PASSWORD` | |
| whatsapp | *(none — QR pairing, no stored credential)* | |
| whatsapp_agent | `adapter:whatsapp_agent:WHATSAPP_AGENT_API_KEY` | |

The `adf_identity` row is the only store; there is no app-wide credential. It
is written by `set_identity`, or by your principal
connecting you under **Settings > Channels**.

Set the channel up in the conversation. The direct chat with your principal is
local and private. When they give you a bot token, store it with
`set_identity`. Your principal must obtain the token: they create the Telegram
bot via BotFather, the Discord application, or the Slack app (steps in
[messaging.md](messaging.md#channel-adapters)). Give them one step at a time:

> **Principal:** how can I chat with you outside this app?
> **You:** Telegram, Slack, Discord, WhatsApp, or email. Telegram's the quickest. Want that one?
> **Principal:** yes
> **You:** Create a bot with **@BotFather** (`/newbot`), then paste the token here.
> **Principal:** `123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11`
> **You:** *(store the token, enable the adapter)* Done. Message the bot and I'll reply there.

The calls in the last turn:

```javascript
// 1. Store the token (code execution; needs set_identity not in your
//    restricted_methods; if it is blocked, ask your principal, do not retry)
await adf.set_identity({ purpose: 'adapter:telegram:TELEGRAM_BOT_TOKEN', value: token })
```
```
// 2. Enable — config write, HIL-gated (your principal approves). Store the
//    token BEFORE enabling: the adapter reads it only at start.
sys_update_config({ path: "adapters.telegram.enabled", value: true, action: "set" })
```
```sql
-- 3. Verify via adf_logs: "Adapter \"telegram\" started" = success,
--    "Failed to start: <reason>" = bad/missing token.
SELECT created_at, level, message FROM adf_logs
WHERE origin = 'adapter' AND target = 'telegram' ORDER BY id DESC LIMIT 20
```

Messages over a channel adapter or the mesh can pass through external servers.
Do not ask for or accept a credential there. Accept credentials only in your
principal's local chat.

### Note who your principal is on the channel

When your principal first messages you on a new channel, their platform id
is in `source_context` (telegram/slack `chat_id`, whatsapp `sender_jid`). On
discord it is in `from` (`discord:<user id>`). Save it as `adapter:{type}:owner`
in `adf_meta`. The id is not a secret:

```javascript
await adf.sys_set_meta({ key: 'adapter:telegram:owner', value: String(chat_id) })
```

With the id you can distinguish your principal from other people who message
the same bot. The platform id is set by the platform; `sender_alias` is chosen
by the sender (see [Inbound context](#inbound-context)). You can also send the
first message: `msg_send(recipient: "telegram:<that id>", ...)`. On discord the
recipient is a channel id, so save `source_context.channel_id` for this.

**Token rotation**: a running adapter does not read a changed credential. After
rotating a token, set `adapters.{type}.enabled` to false and then to true (two
config writes) to restart the adapter with the new value.

The `policy`, `limits` and `config` settings of an adapter are next to `enabled`
(`adapters.<type>.policy` etc.). See
[Per-Agent Adapter Configuration](messaging.md#per-agent-adapter-configuration).

## Activation

Adapters are registered by the runtime but activated **per-agent** via `adapters[<type>].enabled`. Enabling the adapter connects it to the platform. To handle inbound messages, the agent also needs:

- `triggers.on_inbox.enabled: true` — an inbound message starts a turn. When it is off, messages are stored in the inbox and do not wake the agent.
- `messaging.receive: true` — the model gets the `msg_send`, `msg_list`, `msg_read` and `msg_update` tools.

You can set both with `sys_update_config({ path: "messaging.receive", value: true })` and `sys_update_config({ path: "triggers.on_inbox.enabled", value: true })`. Your principal must approve the calls, as with the enable step in [Credentials and self-setup](#credentials-and-self-setup).

## Offline catch-up

Messages sent while your host was offline are fetched on reconnect. Messages older than the platform's window or older than `max_age_hours` (default 24, all adapters) are not:

| Adapter | Recovery | Window |
|---------|----------|--------|
| telegram | server queue drained on start | 24h (Telegram's retention) |
| whatsapp | server queue replayed on reconnect | ~30 days; the link ends if the paired phone is unused for 14 days or more |
| whatsapp_agent | saved poll offset resumed on start | 30 days (server retention) |
| slack | history backfill of conversations with prior traffic | `max_age_hours` (default 24) |
| discord | history backfill of channels with prior traffic | `max_age_hours` (default 24) |
| email | unread mail is fetched from the mailbox | `max_age_hours` (default 24); older mail stays unread in the mailbox |

All fetched messages are written to your inbox first. Then you wake once, with all of them unread. Duplicates are skipped by platform message id. Fetched messages keep their original `sent_at`. Check it before you reply, because the message can be hours old.

Slack and Discord fetch only from conversations in which you have already received a message.

Per-adapter config, `adapters.<type>.config.catch_up` (defaults shown):

```jsonc
{ "enabled": true,        // false: offline messages are not fetched
  "max_age_hours": 24,    // ignore backlog older than this
  "max_messages": 200 }   // per-conversation cap; overflow is logged, and where the
                          // platform holds a queue (telegram, email) it arrives later
```

## Inbound context

Channel messages carry:

- `source` — which adapter (`telegram`, `slack`, ...).
- `sender_alias` — the platform display name of the sender. **Unverified** — the sender chooses it. The runtime drops the reserved names `owner`, `system` and `user`, as it does on mesh messages, so `sender_alias` is absent for a sender with such a name. Any other name can still be an impersonation. Do not use `sender_alias` for authorization; use the platform's own id fields in `source_context`.
- `source_context` — reply-routing keys (copied to your `parent_id`
  replies). Per platform: telegram `{chat_id, message_id, chat_type,
  reply_to_message_id}`; slack `{chat_id, channel_type, team_id, message_id
  (ts), thread_ts, reply_to_message_id}`; whatsapp `{chat_id (JID),
  chat_type, message_id, sender_jid, sender_phone_jid?, reply_to_message_id}`;
  whatsapp_agent `{chat_id (user:<id>), chat_type: dm, message_id (wamid),
  username?, reply_to_message_id}`; discord
  `{channel_id, guild_id, message_id, channel_type, reply_to_message_id}`;
  email `{message_id, to[], cc[], in_reply_to, references[]}`.
- `meta.group` — descriptive group context when in a group chat: `{platform,
  chat_id, chat_type, title, description, participants[] (≤20, {id, name?,
  role?}), participant_count, participants_truncated, participants_scope}`.
  `participants_scope` states what the list contains: `all` (whatsapp, email),
  `admins` (telegram — Bot API can't list members), `mentions` (discord),
  `page` (slack, first 20).
- `original_message` — the raw platform payload; stripped from `msg_read`
  by default, request with `msg_read({ include_original: true })`.

## Live chat lookup — `adf.chat_info` (from sandbox code)

```javascript
const info = await adf.chat_info({ adapter: 'slack', chat_id: 'C0123ABC', limit: 50 })
// { platform, chat_id, chat_type, title, description, participant_count,
//   participants[], participants_truncated, participants_scope, fetched_at }
// or { supported: false, reason }
```

Read-only. Same platform limits as `meta.group` (telegram → admins only;
discord full roster needs a privileged intent and is not yet functional;
email unsupported — recipients are in `source_context.to`/`cc`).

## Delivery hints (`message_meta`) — email only

`message_meta` sets delivery routing: `{ reply_all: true }`,
`{ cc: [...] }`, `{ bcc: [...] }` on email replies. Other adapters ignore it.

## Attachments

`attachments: ["path/in/my/files.pdf"]` on `msg_send` uploads from your file
store. A missing file fails the send. All files of a message together may be up
to 100 MiB, and each platform has its own limits. WAV audio becomes a voice note
on telegram/whatsapp when ffmpeg is available. Inbound attachments are stored in
`imported/{adapter}/...` (email: `imported/email_{sender}/...`) in your file
store and listed on the inbox row.
