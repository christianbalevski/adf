---
type: guide
description: Inner loops (side loops) — up to 16 named loops inside one agent, each with its own transcript, goal, tool subset and pacing
see_also:
  - triggers.md — event targets can name a loop (target.loop)
  - timers.md — timers can wake a specific loop
  - memory-management.md — per-loop compaction and the loop (history) stream
  - tools.md — the built-in tool catalog, including the loop_* tools
---

# Inner Loops

Every agent has a `main` loop, which handles the outside world: inbox, messaging, channels and its owner. An agent can also run up to 16 **inner loops** (side loops): named loops, each with its own transcript and goal, inside the same agent.

All loops live in the same file and share everything in [spec §1.3](../../ADF_SPEC_v0.2.md#13-one-file-one-agent) except their transcript, goal, tool subset, model and pacing. The system prompt of an inner loop is a short standing preamble plus its `goal`; the model and compaction threshold are optional overrides. Loops run concurrently. Loops do not nest.

> An inner loop has no DID, `.adf` file or mesh presence of its own. Work that needs any of those belongs in a separate agent.

## Main and inner loops

The governing rule is: **a loop inherits the whole agent and overrides a small delta.** An inner loop has no identity of its own: it shares the agent's identity, credentials, config, `.adf` body, memory tables, and files with main. What it overrides is small: its instructions (its `goal`), its tool set (any subset of the agent's enabled tools), optionally its model, optionally its compaction point, and which events wake it.

`main` is special: it always exists, is never deletable, and is the fallback target for anything not addressed to a specific loop. The standing preamble of an inner loop tells the model which loop it is, that it shares the agent's body, that `main` faces the outside world, how to reach the rest of itself, and when to stop.

## When to reach for an inner loop

Reach for a loop when a piece of thinking should run on its own stream rather than clutter main's. Four archetypes:

- **Upkeep / mind-tending.** A loop on a timer that tends the mind between events — consolidating memory, pruning notes, keeping a working summary current. One that runs every 30 minutes means main never has to stop and housekeep.
- **Context-preserving delegation.** Hand a sub-task to a loop that already shares your whole body, memory, and files — instead of a blank sub-agent that starts from nothing. It works with full context while main's stream stays clean. For example, a loop that drafts a long report from the agent's own notes and files, then hands the draft back.
- **Review.** A loop that reviews a draft, plan, or decision before main acts, and sends back what it found — a second opinion that lives on its own stream. Main consults it before sending anything important.
- **Background / reflective mind.** A default-mode loop that runs while nothing external is happening, so the agent keeps thinking instead of idling — the difference between a tool and something that feels alive.

Give each loop the tools its goal needs and no more. A review loop needs `fs_read` and `loop_send`: it reads the draft and sends main what it found, and main decides what goes out. A loop that answers a channel needs `msg_send` as well. If `msg_send` is restricted on the agent, each send from that loop asks for approval in the loop's tab.

## Creating and managing loops

There are two ways to create a loop.

**From Studio (the human).** Click **+** at the right end of the chat panel's loop strip. It adds a blank loop named `loop-N` (the first free number), enabled, with no goal, autostart off and the default tool seed, and switches to its tab. Type into that tab to give it its first piece of work: the composer in an inner loop's tab sends to that loop. The **+** is greyed out, with a tooltip saying why, once the agent has 16 inner loops.

Right-click an inner loop's tab (or focus it and press Shift+F10) for its menu:

- **Open config** — the same as double-clicking the tab (below).
- **Enable** / **Disable** — a disabled loop keeps its tab, dimmed. Its stream stays readable, and its composer is replaced by "This loop is disabled. Enable it to send." with an **Enable** button, because the runtime refuses a send to a disabled loop.
- **Turn autostart on** / **off** — greyed out with "Add a goal first" for a loop with no goal (autostart needs one), and with "Enable the loop first" for a disabled loop.
- **Delete** — asks first, and says what happens to the stream: with the agent running, the loop stops and its stream is archived to the audit log as `loop:<name>`; with the agent stopped, the stream is archived the same way when the config is saved.

The menu has no Rename: a loop's stream is stored under its name, so a renamed loop would start on an empty stream. `main` has no menu.

To change a loop, double-click its tab: the agent config opens on the **Loops** panel with that loop's card expanded. `+ Add loop` in the same panel adds the same blank loop. `main` is a fixed, uneditable row; each loop's card has its **name**, an **enabled** toggle, an optional **goal**, an optional **model override**, a **compaction threshold**, and a **tool checklist** (drawn from the agent's own enabled tools, with **Select all** and **Select none**). The compaction threshold is shown whether or not you override the model, and defaults to the agent's own. The panel summary reads `main + N inner`.

**From the agent itself (`loop_manage`).** The agent can create, inspect, update, and delete its own loops at runtime — the self-curating organism. `loop_manage` is enabled and ungated on `main` by default: a loop's tools are intersected with the agent's own enabled tools, and a restricted tool stays restricted inside the loop, so `loop_manage` **cannot expand the agent's capability surface, only subdivide it**. The owner can re-gate it with `restricted: true`.

An inner loop holds `loop_manage` only when its own `tools` list names it. The roster is flat: a loop that creates a loop adds a sibling, never a child. A loop cannot update or delete itself, because either would stop the turn making the call; it asks main or another loop with `loop_send`. A loop manages only loops whose tools it holds itself: it cannot create, update or delete a loop with a tool missing from its own list. Main can manage any loop.

`loop_manage` also respects the owner's locks. If you lock the `loops` config path with `locked_fields`, `create`, `update`, and `delete` all refuse with the same `'loops' is locked.` sentence [`sys_update_config`](tools.md#sys_update_config) uses — the agent cannot edit its own loop roster while the lock stands.

`loop_manage` takes an `action`:

| Action | Effect |
|--------|--------|
| `create` | Define a new inner loop and start it. `config.autostart` defaults to `true`: the calling loop immediately sends it a kickoff message with `wake: true`, so it runs its first turn on its goal right away, and it gets the same kickoff every time the agent starts. Pass `autostart: false` for a loop that should only run when a trigger, timer, or `loop_send` targets it. The goal is optional, but autostart needs one: a create with no goal must pass `autostart: false`, or it fails with `add a goal or turn autostart off`. |
| `get` | Return one loop's full definition, and why its saved model is not in use if it is not. (Use `loop_list` to enumerate them.) |
| `update` | Patch a loop's fields; the loop is re-derived. Loops cannot be renamed — the name binds the executor to its stream. `enabled: false` stops the loop **now**: an in-flight turn is aborted, not finished first. |
| `delete` | **Stop** the loop (mid-turn included), **archive** its stream to the audit log (under `loop:<name>`), then remove it. The history is retained in the audit log rather than dropped, so a deletion is auditable after the fact. Timers stamped to the deleted loop go with it — **except `locked` ones**, which are preserved and logged (see below). |

**A stop is never refused because the loop is busy.** A stop — by `delete`, by `enabled: false`, or by editing the loop out of the config — is never refused because the loop is busy. The runtime is condemned the moment the decision is made (no new turn can start on it), its in-flight turn is aborted, and the pool waits for that turn to settle before touching the stream. Nothing the loop wrote is lost: the stream is write-through on every step, and the settled turn flushes its retry buffer before any archive reads the rows. The tool's reply says when a turn was interrupted. Until a removal is over, messages to that loop and a `create` under its name are refused.

**Every teardown is archived.** Whether a loop is removed by `loop_manage delete` or by a config edit (Studio, a hand edit, `sys_update_config`), its stream is written to `adf_audit` under `loop:<name>` and then cleared, and an `adf_logs` entry (`loop_torn_down`) records how many entries went. This happens regardless of the `audit.loop` setting — that flag governs recoverable clears and compactions; a removed loop has no future to reconstruct its history from. Disabling a loop is not a teardown: its stream stays where it is, waiting for re-enablement. With the agent running, the loop pool does the archive after stopping the loop; with the agent stopped, Studio's config save does it (and drops the loop's timers, keeping locked ones), so a loop later added under the same name always starts empty. A hand edit of the file outside Studio is not covered. A loop's name can be edited on its config card only while the loop has no history; after that the name is fixed, because a rename would be a removal of the old name plus a new, empty loop under the new one. Create a new loop instead. A hand edit or `sys_update_config` that changes a name is still read that way, and the old name's stream is archived.

**Locked timers survive a deleted loop.** A `locked: true` timer is a human-only assertion: no agent path can delete it, `main` included. So when a loop is removed — by `loop_manage delete` or by editing it out of the config — its ordinary timers are cleaned up, but any locked timer stamped to it is **kept and logged**, never deleted. Removing one is still the owner's act, in Studio.

An agent may declare up to **16** inner loops (`MAX_SIDE_LOOPS`) — a structural brake, since loop concurrency is otherwise unbounded.

## The loop tools

| Tool | Who holds it | What it does |
|------|--------------|--------------|
| `loop_manage` | `main`, and any loop that lists it | Create / get / update / delete inner loops (see above). On and ungated on `main` by default; honours `locked_fields` on the `loops` path. A loop cannot update or delete itself. |
| `loop_send` | any loop that lists it | Send a message, insight, or request from one loop to another (or to `main`) by name. The content is appended to the target's stream stamped `[from loop:<sender>]`. `wake` controls *when it is read* — see [Delivery: what `wake` actually does](#delivery-what-wake-actually-does). Peer-to-peer — any loop may address any other; `main` is not a bus. Interior signalling only; it never leaves the agent. |
| `loop_list` | any loop that lists it | Read-only roster of the agent's loops — name, goal, whether each is enabled, whether it is running right now, and why its own saved model is not in use if it is not. Marks which loop you are. Discovery for `loop_send`. |
| `loop_compact` | every loop (default-on) | Compact this loop's own history. |
| `loop_clear` | every loop (default-on) | Clear this loop's own history. |

**The default-on exception.** `loop_compact` and `loop_clear` are the two tools a loop gets *without* naming them in its allow-list — every loop has them unless the host explicitly turned them off. The exception exists because history destruction is owner intent, not loop taste. In practice both ship **disabled** on the agent (`DEFAULT_TOOLS`), so no loop has them until you enable them on the agent itself; a host `restricted` flag on either carries into every loop, which then asks for approval before using it. Everything else is explicit — nothing else reaches a loop that its own allow-list did not name.

`loop_send` and `loop_list` are ordinary config-declared tools: they ship enabled and visible, you can turn them off in the Tools panel like any other, and the runtime registers them into `main` **whenever their declaration is enabled** — exactly like every other capability tool. There is no loop-count gate. A loop-less agent's model *does* see them, and they answer sensibly: `loop_list` returns just `main`, and `loop_send` errors on any target it names (there is nowhere to send). To be granted to a *specific* loop, a tool must appear in that loop's own allow-list. A new loop created with no explicit tool list is seeded with `loop_send`, `loop_list` and `sys_set_state` (`DEFAULT_NEW_LOOP_TOOLS`) so it can talk back to main and end its own turn; pass an explicit `[]` for a mute loop that only thinks.

Because `loop_manage` is also on by default, **every** agent's system prompt now carries a short *Inner Loops* section — the roster if it has loops, or an invitation describing what loops are for if it does not. Turning `loop_manage` off on a loop-less agent removes that section entirely, leaving the prompt exactly as it was before loops existed.

### Delivery: what `wake` actually does

`wake` decides when the target reads the message, not whether it arrives — the row is written to the target's stream either way.

- **Idle target, `wake: true`** — it runs a turn immediately. The session rehydrates from the durable row and reads it.
- **Busy target (`main` or an inner loop), `wake: true`** — the message is injected so the target reads it at its **next model boundary** (roughly, its next tool step), *mid-turn*. If the current turn ends before it reaches that boundary, the pool runs **one** extra "kick" turn to drain the message. Delivery is exactly-once: the kick never re-inlines the content, so the model reads the message once and the UI renders one card. The kick is owed **per target, not per message** — several sends inside one turn are drained by that one turn — and mid-turn compaction preserves anything still undelivered.
- **`wake: false` (the default)** — the message simply waits in the target's stream and is read whenever the target next runs. It never causes an extra turn. The same is true of `loop_inject` from sandbox code.

> **Operator note.** `wake: true` into a *busy* target can cost one extra model turn. That is the intended semantics, not a free ride — leave `wake` off for anything that does not need to be acted on promptly.

> There is also a code-execution method, `loop_inject`, that lets a loop's own sandbox code inject context into its **own** stream. It is not an agent tool and rarely needs to be reasoned about directly.

## Configuring a loop

A `LoopConfig` has these fields:

- **`name`** — 1–32 characters, lowercase letters, digits, `_` or `-`, starting with a letter or digit. Unique within the agent; `main` is reserved.
- **`goal`** *(optional)* — the loop's charter (up to 4000 characters). It is added to the loop's instructions, after the standing preamble that says which agent the loop belongs to and which tools it holds. A loop with no goal (absent, empty or only whitespace) runs on that preamble alone and takes its work from whatever addresses it; `main`'s roster lists it as `(no goal)`.
- **`enabled`** — whether the loop runs. A disabled loop still exists and can receive `loop_send` messages, but it will not run and will not read them until re-enabled.
- **`autostart`** *(optional, default `false` in the file and in Studio; `loop_manage create` defaults it to `true`)* — the loop-level counterpart of the agent's `autostart`. An autostart loop runs a first turn on its goal without waiting to be addressed: `main` sends it a kickoff message with `wake: true` at create time and again every time the agent starts (only when the agent starts active — a hibernating agent keeps its loops quiet). The kickoff is an ordinary stream row, audited like any other interior message. Ignored while `enabled: false`. Without it, a loop only runs when a trigger, timer, or `loop_send` targets it. Requires a goal: the schema rejects autostart with no goal, and if a config without one reaches the runtime anyway, the kickoff is skipped and a `loop_autostart_refused` warning is logged.
- **`autonomous`** *(optional, default `false`)* — the loop-level counterpart of the agent's `autonomous`, and **not inherited** from it. An autonomous loop keeps turning after a text-only response until it calls `sys_set_state` (or the narration breaker forces it idle after four tool-less replies). Grant `sys_set_state` alongside it; the default new-loop seed includes it.
- **`tools`** — an **absolute allow-list** of tool names, intersected with the agent's own enabled tools at derive time (up to 64 names). `loop_send`/`loop_list` are granted only if named here; the sole implicit grants are the default-on pair `loop_compact`/`loop_clear` described above, which every loop gets unless the host disabled them. Any enabled tool can be named, restricted ones included; a granted restricted tool asks for approval in the loop's tab. Naming a tool the agent has merely disabled is not an error: the loop carries the name ungranted and picks it up automatically if the tool is later enabled. Naming an unknown tool fails.
- **`model`** *(optional)* — a model override for this loop only. It may name any configured provider; the loop is built with that provider's own credentials. An override whose provider cannot be built fails the loop start rather than falling back to the agent's provider. A loop that already runs keeps the model it had, and the agent's config, the terminal app and Studio say so. Overrides also require code execution (`sys_code`/`sys_lambda`) to be enabled on the agent; without it the override is ignored and the loop runs on the agent model.
- **`compact_threshold`** *(optional)* — the token count at which this loop auto-compacts its own history. Absent = inherit the agent's threshold. Worth setting mainly alongside a model override, whose context window may differ from the agent model's.

## Pacing: how a loop wakes

An inner loop has no membrane of its own — it is woken by a timer, a trigger, or a `loop_send` from another loop. Both **timers** and **triggers** can name a specific loop with a `loop` field on the target; an absent `loop` means `main`, which keeps every pre-loops config routing exactly as it was.

**The loop stamp is agent-scope only.** Naming a loop only means something for the part of a timer or trigger that wakes a loop, that is, `agent` scope. A `system`-scope timer or target runs its lambda through the single agent-wide system handler, under `main`'s authority, and wakes no stream at all, so it carries **no loop stamp**; a system-scope trigger target that names an inner loop has that name stripped. A timer with `scope: ["system", "agent"]` keeps its loop for the agent half. This is enforced once at the workspace chokepoint (`addTimer`), so it holds for every caller — Studio, `sys_set_timer`, or any other path — and Studio simply hides the Loop selector when you pick system scope. Inner loops cannot create system-lambda timers or `locked` timers at all; they ask `main` with `loop_send`.

For example, an `on_timer` trigger whose target sets `loop: "gardener"` wakes the `gardener` loop every interval, where it runs its consolidation work and reports back to main with `loop_send`. This `on_timer(...) → target.loop → loop wakes → does its work → loop_send to main` pattern is the canonical background-loop shape.

See [triggers.md](triggers.md) and [timers.md](timers.md) for the full target syntax.

## What a loop holds, and what stays with main

A loop holds the subset of the agent's enabled tools that main or the owner gave it, and nothing else. Two loops on the same agent:

```json
[
  { "name": "gardener", "goal": "Consolidate mind.md every 30 minutes.", "enabled": true,
    "tools": ["fs_read", "fs_write", "loop_send", "sys_set_state"] },
  { "name": "triage", "goal": "Answer routine questions on the support channel.", "enabled": true,
    "tools": ["msg_send", "loop_send", "sys_set_state"] }
]
```

`gardener` cannot send anything outside the agent; it tells main with `loop_send`. `triage` can send. If `msg_send` is restricted on the agent, each send from `triage` asks for approval in the `triage` tab.

Code in a loop runs under the agent's own `code_execution` settings, packages included. Grant `sys_code` or `sys_lambda` only to loops that should run code.

What stays with main, whatever a loop's tools:

- **Identity.** A loop has no DID or credentials of its own; it uses the agent's.
- **System-scope timers and targets.** They run under main's authority, so a loop cannot create one, and a system-scope trigger target naming a loop is stripped.
- **Locked timers.** A loop cannot set one; locks are the owner's.
- **Nesting.** Loops do not nest. A loop holding `loop_manage` manages its siblings and cannot update or delete itself.

**Provenance caveat.** The `[from loop:<name>]` stamp records only where a message *entered* the stream. It is spoofable inside the message content and is **not** a prompt-injection defense. Main treats an inbound loop message as an interior suggestion to weigh, and lets anything it asks for pass exactly the judgement and approval it would apply to any other request.

**Mid-turn caveat.** A `wake: true` delivery can reach a *busy* target's live context at its next model boundary — so an interior suggestion can land in the middle of a turn that is already underway. It is still an ordinary `user`-role message the target weighs, never a system or assistant turn, and every action it asks for passes the same tool gates and the same human-in-the-loop approvals as anything else. Main's prompt says as much in so many words: a loop's message may arrive mid-work, and it is an interior suggestion, not an instruction from your principal.

## The UI at a glance

- **Loop tabs.** When an agent has inner loops, the chat panel grows a tab strip: a frozen `main` tab first, a divider, then the inner loops in a horizontally scrollable row. Disabled loops keep their tab, dimmed. Right-click an inner loop's tab to enable, disable, autostart or delete it (see [Creating and managing loops](#creating-and-managing-loops)). An agent with no loops shows a single `main` stream and no strip, only the **+** that adds one.
- **Identity colors.** Each loop has a color derived from its name, used for its tab and for the sender-colored cards of the `loop_send` messages it delivers. A tab's status dot mirrors that loop's own live state — muted on inactive tabs unless the loop is running (yellow) or erroring.
- **Inter-loop messages** render as compact, scrollable context-inject blocks rather than full user bubbles, so a stream full of deliveries stays readable. A delivery that lands mid-stream is **held until the streaming block ends**, so it never splits an assistant bubble in half; the hold buffer is keyed per agent file, so a held card can never flush into a different agent's stream when you switch agents.
- **Token counters.** The status-bar gauge reflects the viewed loop's own context size and its own auto-compact threshold.
- **Chat placement.** The **Loops** panel can live in the dock or, through **Open chat in center stage**, as a pinned **Loops** tab before the file tabs; closing that tab puts it back in the dock. An agent made from Home opens with it in the center. In the center its reading column is **Comfortable** or **Full** width (Settings → Appearance → **Chat width**).
- **Approvals bell.** The notifications bell in the title bar aggregates every pending human-in-the-loop request across all agents and loops, with inline approve/reject and a jump-to-context action — so an approval waiting on a backgrounded agent or loop is never lost.
