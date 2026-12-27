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

All loops are in the same file and share everything in [spec §1.3](../../ADF_SPEC_v0.2.md#13-one-file-one-agent) except their transcript, goal, tool subset, model and pacing. The system prompt of an inner loop is a short fixed preamble plus its `goal`; the model and compaction threshold are optional overrides. Loops run concurrently. Loops do not nest.

> An inner loop has no DID, `.adf` file or mesh presence of its own. Work that needs any of those belongs in a separate agent.

## Main and inner loops

An inner loop has no identity of its own: it shares the agent's identity, credentials, config, `.adf` body, memory tables, and files with main. It overrides its instructions (its `goal`), its tool set (any subset of the agent's enabled tools), optionally its model, optionally its compaction threshold, and which events wake it.

`main` always exists, cannot be deleted, and is the fallback target for anything not addressed to a specific loop. The preamble of an inner loop tells the model which loop it is, that it shares the agent's body, that `main` handles the outside world, how to reach the other loops, and when to stop.

## When to use an inner loop

Use an inner loop for work that needs its own transcript, separate from main's. Four common uses:

- **Memory upkeep.** A loop on a timer that consolidates memory, prunes notes, and updates a working summary. For example, a loop that runs every 30 minutes does this work outside main's turns.
- **Delegation with shared files.** A loop that does a sub-task with access to the agent's body, memory, and files. The steps of the sub-task are recorded in the loop's transcript and do not use main's context. For example, a loop drafts a long report from the agent's notes and files, then sends the draft to main.
- **Review.** A loop that reviews a draft, plan, or decision before main acts, and sends its findings to main.
- **Background work.** A loop that runs on a timer while there are no external events, for example to review open questions.

Give each loop the tools its goal needs and no more. A review loop needs `fs_read` and `loop_send`: it reads the draft and sends main what it found, and main decides what goes out. A loop that answers a channel needs `msg_send` as well. If `msg_send` is restricted on the agent, each send from that loop asks for approval in the loop's tab.

## Creating and managing loops

There are two ways to create a loop.

**From Studio.** Click **+** at the right end of the chat panel's loop strip. It adds a blank loop named `loop-N` (the first free number), enabled, with no goal, autostart off and the default tool seed, and switches to its tab. Type into that tab to give it its first piece of work: the composer in an inner loop's tab sends to that loop. The **+** is greyed out, with a tooltip saying why, once the agent has 16 inner loops.

Right-click an inner loop's tab (or focus it and press Shift+F10) for its menu:

- **Open config** — the same as double-clicking the tab (below).
- **Enable** / **Disable** — a disabled loop keeps its tab, dimmed. Its stream stays readable, and its composer is replaced by "This loop is disabled. Enable it to send." with an **Enable** button, because the runtime refuses a send to a disabled loop.
- **Turn autostart on** / **off** — greyed out with "Add a goal first" for a loop with no goal (autostart needs one), and with "Enable the loop first" for a disabled loop.
- **Delete** — asks first, and says what happens to the stream: with the agent running, the loop stops and its stream is archived to the audit log as `loop:<name>`; with the agent stopped, the stream is archived the same way when the config is saved.

The menu has no Rename: a loop's stream is stored under its name, so a renamed loop would start on an empty stream. `main` has no menu.

To change a loop, double-click its tab: the agent config opens on the **Loops** panel with that loop's card expanded. `+ Add loop` in the same panel adds the same blank loop. `main` is a fixed, uneditable row; each loop's card has its **name**, an **enabled** toggle, an optional **goal**, an optional **model override**, a **compaction threshold**, and a **tool checklist** (drawn from the agent's own enabled tools, with **Select all** and **Select none**). The compaction threshold is shown whether or not you override the model, and defaults to the agent's own. The panel summary reads `main + N inner`.

**From the agent itself (`loop_manage`).** The agent can create, inspect, update, and delete its own loops at runtime. `loop_manage` is enabled on `main` by default and does not need approval. A loop's tools are intersected with the agent's own enabled tools, and a restricted tool stays restricted inside the loop, so `loop_manage` cannot give the agent a tool that it does not already have. The owner can require approval with `restricted: true`.

An inner loop holds `loop_manage` only when its own `tools` list names it. The roster is flat: a loop that creates a loop adds a sibling, never a child. A loop cannot update or delete itself, because either would stop the turn making the call; it asks main or another loop with `loop_send`. A loop manages only loops whose tools it holds itself: it cannot create, update or delete a loop with a tool missing from its own list. Main can manage any loop.

`loop_manage` also respects the owner's locks. If you lock the `loops` config path with `locked_fields`, `create`, `update`, and `delete` all refuse with the same `'loops' is locked.` sentence [`sys_update_config`](tools.md#sys_update_config) uses. The agent cannot edit its own loop roster while the path is locked.

`loop_manage` takes an `action`:

| Action | Effect |
|--------|--------|
| `create` | Define a new inner loop and start it. `config.autostart` defaults to `true`: the calling loop immediately sends it a kickoff message with `wake: true`, so it runs its first turn on its goal right away, and it gets the same kickoff every time the agent starts. Pass `autostart: false` for a loop that should only run when a trigger, timer, or `loop_send` targets it. The goal is optional, but autostart needs one: a create with no goal must pass `autostart: false`, or it fails with `add a goal or turn autostart off`. |
| `get` | Return one loop's full definition, and why its saved model is not in use if it is not. (Use `loop_list` to enumerate them.) |
| `update` | Patch a loop's fields; the loop is re-derived. Loops cannot be renamed, because a loop's stream is stored under its name. `enabled: false` stops the loop immediately and aborts an in-flight turn. |
| `delete` | **Stop** the loop (mid-turn included), **archive** its stream to the audit log (under `loop:<name>`), then remove it. Timers that target the deleted loop are deleted, except `locked` ones, which are kept and logged (see below). |

**Stopping a busy loop.** A stop (by `delete`, by `enabled: false`, or by editing the loop out of the config) is not refused because the loop is busy. No new turn can start on the loop, its in-flight turn is aborted, and the runtime waits up to 30 seconds for that turn to end before it archives the stream. Rows are written to the stream at every step, so the archive contains what the loop wrote before the abort. The tool's reply says when a turn was interrupted. Until a removal is over, messages to that loop and a `create` under its name are refused.

**Every teardown is archived.** Whether a loop is removed by `loop_manage delete` or by a config edit (Studio, a hand edit, `sys_update_config`), its stream is written to `adf_audit` under `loop:<name>` and then cleared, and an `adf_logs` entry (`loop_torn_down`) records how many entries were archived. This happens regardless of the `context.audit.loop` setting, which applies to clears and compactions. Disabling a loop does not archive or clear its stream. With the agent running, the loop pool does the archive after stopping the loop; with the agent stopped, Studio's config save does it (and drops the loop's timers, keeping locked ones), so a loop later added under the same name starts empty. A hand edit of the file outside Studio is not covered. A loop's name can be edited on its config card only while the loop has no history; after that the name is fixed, because a rename would be a removal of the old name plus a new, empty loop under the new one. Create a new loop instead. A hand edit or `sys_update_config` that changes a name is still read that way, and the old name's stream is archived.

**Locked timers are kept when a loop is deleted.** Only the owner can delete a `locked: true` timer; the agent cannot, and `main` is no exception. When a loop is removed, by `loop_manage delete` or by editing it out of the config, its other timers are deleted, and each locked timer that targets it is kept and logged. The owner can unlock or delete it in Studio.

An agent may declare up to **16** inner loops (`MAX_SIDE_LOOPS`). The limit bounds the number of loops that run concurrently.

## The loop tools

| Tool | Who holds it | What it does |
|------|--------------|--------------|
| `loop_manage` | `main`, and any loop that lists it | Create / get / update / delete inner loops (see above). Enabled on `main` by default, without approval; respects `locked_fields` on the `loops` path. A loop cannot update or delete itself. |
| `loop_send` | any loop that lists it | Send a message of up to 48,000 characters from one loop to another (or to `main`) by name. The content is appended to the target's stream with the stamp `[from loop:<sender>]`. `wake` controls when it is read; see [Delivery: what `wake` does](#delivery-what-wake-does). Any loop may address any other loop directly. The message does not leave the agent. |
| `loop_list` | any loop that lists it | Read-only roster of the agent's loops — name, goal, whether each is enabled, whether it is running right now, and why its own saved model is not in use if it is not. Marks which loop is the caller. Use it to find a target for `loop_send`. |
| `loop_compact` | every loop, when enabled on the agent | Compact this loop's own history. |
| `loop_clear` | every loop, when enabled on the agent | Clear this loop's own history. |

**Tools granted without the allow-list.** A loop gets `loop_compact` and `loop_clear` without naming them in its allow-list. Both are disabled on the agent by default (`DEFAULT_TOOLS`), so no loop has them until you enable them on the agent. If either is `restricted` on the agent, every loop asks for approval before using it. A loop gets any other tool only if its own allow-list names it.

`loop_send` and `loop_list` are declared in the config like other tools. They are enabled and visible by default, and you can turn them off in the Tools panel. The runtime registers them into `main` whenever their declaration is enabled, even when the agent has no inner loops. On such an agent, `loop_list` returns only `main`, and `loop_send` returns an error for every target. A specific loop gets a tool only if the tool is in that loop's own allow-list. A new loop created with no explicit tool list gets `loop_send`, `loop_list` and `sys_set_state` (`DEFAULT_NEW_LOOP_TOOLS`), so it can reply to main and end its own turn; pass an explicit `[]` for a loop with no listed tools.

Because `loop_manage` is enabled by default, an agent's system prompt contains a short section about inner loops: the roster if it has loops, or a description of what loops are for if it does not. Turning `loop_manage` off on an agent without loops removes that section. An agent with `bare_prompt` does not get it.

### Delivery: what `wake` does

`wake` decides when the target reads the message. The row is written to the target's stream in both cases.

- **Idle target, `wake: true`** — it runs a turn immediately. It reads the message from its stream.
- **Busy target (`main` or an inner loop), `wake: true`** — the target reads the message during its current turn, before its next model call. If the current turn ends before that, the pool runs one extra turn to deliver the message. The model reads each message once, and the UI shows one card. The extra turn is per target: several messages sent during one turn are delivered in one extra turn. Compaction during a turn keeps messages that are not yet delivered.
- **`wake: false` (the default)** — the message stays in the target's stream until the target next runs. It does not cause an extra turn. The same is true of `loop_inject` from sandbox code.

> `wake: true` to a busy target can cost one extra model turn. Leave `wake` off for messages that do not need prompt action.

> The code-execution method `loop_inject` lets a loop's own sandbox code inject context into its own stream. It is not an agent tool. See [loop_inject](memory-management.md#loop_inject-code-execution-only).

## Configuring a loop

A `LoopConfig` has these fields:

- **`name`** — 1–32 characters, lowercase letters, digits, `_` or `-`, starting with a letter or digit. Unique within the agent; `main` is reserved.
- **`goal`** *(optional)* — what the loop is for (up to 4000 characters). It is added to the loop's instructions, after the preamble that says which agent the loop belongs to and which tools it holds. A loop with no goal (absent, empty or only whitespace) runs on that preamble alone and takes its work from whatever addresses it; `main`'s roster lists it as `(no goal)`.
- **`enabled`** — whether the loop runs. A disabled loop still exists and can receive `loop_send` messages, but it will not run and will not read them until re-enabled. Further messages are refused once its stream has 100 rows.
- **`autostart`** *(optional, default `false` in the file and in Studio; `loop_manage create` defaults it to `true`)* — the loop-level counterpart of the agent's `autostart`. An autostart loop runs a first turn on its goal without waiting to be addressed: `main` sends it a kickoff message with `wake: true` at create time and again every time the agent starts (only when the agent starts active; a hibernating agent sends no kickoff). The kickoff is a stream row like any other `loop_send` message. Ignored while `enabled: false`. Without it, a loop only runs when a trigger, timer, or `loop_send` targets it. Requires a goal: the schema rejects autostart with no goal, and if a config without one reaches the runtime anyway, the kickoff is skipped and a `loop_autostart_refused` warning is logged.
- **`autonomous`** *(optional, default `false`)* — the loop-level counterpart of the agent's `autonomous`, and **not inherited** from it. An autonomous loop keeps turning after a text-only response until it calls `sys_set_state` (or the runtime forces it idle after four consecutive replies without tool calls). Grant `sys_set_state` alongside it; the default new-loop seed includes it.
- **`tools`** — an allow-list of tool names (up to 64), intersected with the agent's own enabled tools. `loop_send`/`loop_list` are granted only if named here. `loop_compact`/`loop_clear` are granted without being named when they are enabled on the agent. Any enabled tool can be named, restricted ones included; a granted restricted tool asks for approval in the loop's tab. Naming a tool that is disabled on the agent is not an error: the loop carries the name ungranted and picks it up automatically if the tool is later enabled. Naming an unknown tool fails.
- **`model`** *(optional)* — a model override for this loop only. It may name any configured provider; the loop is built with that provider's own credentials. If the override names a different provider than the agent's and that provider cannot be built, the loop does not start; a loop that already runs keeps the model it had. If the override names only a different model of the agent's provider and cannot be used, the loop runs on the agent's model. In both cases the agent's config, the terminal app and Studio say so. Overrides also require code execution (`sys_code`/`sys_lambda`) to be enabled on the agent; without it an override cannot be used, and the same rules apply.
- **`compact_threshold`** *(optional)* — the token count at which this loop auto-compacts its own history. Absent = inherit the agent's threshold. Set it with a model override if the context window of that model differs from the agent model's.

## Pacing: how a loop wakes

An inner loop is woken by a timer, a trigger, a `loop_send` from another loop, or a message typed in its tab. Both **timers** and **triggers** can name a specific loop with a `loop` field; an absent `loop` means `main`.

**The `loop` field applies to agent scope only.** A `system`-scope timer or target runs its lambda through the agent's system handler, under `main`'s authority, and does not wake a loop. A system-scope timer therefore stores no loop, and a `loop` on a system-scope trigger target is ignored. A timer with `scope: ["system", "agent"]` keeps its loop for the agent part. The rule for timers is applied when the timer is stored (`addTimer`), so it holds for Studio, `sys_set_timer`, and other callers. Studio hides the Loop selector when you pick system scope. Inner loops cannot create system-lambda timers or `locked` timers at all; they ask `main` with `loop_send`.

For example, an `on_timer` trigger whose target sets `loop: "gardener"` wakes the `gardener` loop every interval, where it runs its consolidation work and reports to main with `loop_send`.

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
- **System-scope timers and targets.** They run under main's authority, so a loop cannot create a system-lambda timer, and a `loop` on a system-scope trigger target is ignored.
- **Locked timers.** An inner loop cannot set one.
- **Nesting.** Loops do not nest. A loop holding `loop_manage` manages its siblings and cannot update or delete itself.

**Provenance.** The `[from loop:<name>]` stamp records which loop sent a message. Message content can contain a forged stamp, so the stamp is not a defense against prompt injection. Main's prompt tells it to treat a message from a loop as a suggestion.

**Delivery during a turn.** A `wake: true` message can reach a busy target before its next model call, while a turn is in progress. The message has the `user` role. Every action it asks for passes the same tool gates and human-in-the-loop approvals as any other action. Main's prompt says that a loop's message may arrive during a turn and that it is not an instruction from the owner.

## The UI at a glance

- **Loop tabs.** When an agent has inner loops, the chat panel shows a tab strip: a fixed `main` tab first, a divider, then the inner loops in a horizontally scrollable row. Disabled loops keep their tab, dimmed. Right-click an inner loop's tab to enable, disable, autostart or delete it (see [Creating and managing loops](#creating-and-managing-loops)). An agent with no loops shows a single `main` stream and no strip, only the **+** that adds one.
- **Identity colors.** Each loop has a color derived from its name, used for its tab and for the sender-colored cards of the `loop_send` messages it delivers. A tab's status dot shows that loop's own state. It is dimmed on inactive tabs unless the loop is running (yellow) or in an error state (red).
- **Inter-loop messages** render as compact, scrollable blocks. A message that arrives while the assistant's reply is streaming is shown after the streaming block ends.
- **Token counters.** The status-bar gauge reflects the viewed loop's own context size and its own auto-compact threshold.
- **Chat placement.** The **Loops** panel is in the dock or, through **Open chat in center stage**, as a pinned **Loops** tab before the file tabs; closing that tab puts it back in the dock. An agent made from Home opens with it in the center. In the center its reading column is **Comfortable** or **Full** width (Settings → Appearance → **Chat width**).
- **Approvals bell.** The notifications bell lists the pending human-in-the-loop requests of all agents and loops, with approve and reject buttons and an action that opens the request in its loop.
