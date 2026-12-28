---
type: guide
description: Using the Mesh view — reading the map, selecting and commanding agents, moving tiles, creating agents, and approvals
see_also:
  - agent-states.md — the state model behind what the tiles show
---

# Mesh view

The Mesh view of ADF Studio shows your agents on a map of hex tiles. Every agent in your tracked directories has a tile. Tracked folders are territories, and subfolders are districts. Lines between tiles, called traces, show messages. The channels of your agents are stations at the edge of the map. You can select agents, control them with hotkeys, and answer their approval requests on the map.

Open it with the hexagon button in the title bar, **Mesh**, or with View → Mesh. The view requires the mesh. If the mesh is not enabled, the view shows an **Enable Mesh** button.

## Overview

The map is intended for fleets with dozens of agents in several folders. The controls resemble those of real-time strategy games:

- **Single click selects, double-click opens.** A click does not move the camera.
- **Marquee, control groups, and batch commands** apply to many agents at once.
- **Alerts:** a "Needs you" queue flashes when an agent waits for your input.
- **Stable layout:** agents keep their hexes across sessions. New agents are added at the edges.

The map polls fleet status every 5 seconds and streams live events (messages, tool calls, state changes) between polls. Trace heat, token totals and the layout are saved to app settings every 60 seconds and when you close the map, so they are kept across restarts.

Press `?` for the keyboard command card.

## The map at a glance

![The Mesh view: two territories named squad and ops as tinted hex areas with agent tiles and voice chips, an internet gateway station on the left, the alert bar and the Burn panel top left, the terrain lens legend top right, map controls bottom left, and the minimap bottom right.](../assets/screenshots/fleet-map-overview.png)

| Element | What it is |
|---------|------------|
| **Territory** | A tracked folder: a contiguous area of tinted hexes, one hue per folder |
| **District** | A subfolder: a separate part of the same area, in a different shade of the folder's hue |
| **Agent tile** | One hex per agent: orbital, name + state dot, a live line (the current tool call while active, the status quote otherwise), token burn, and a context-window gauge. Dashed/grey when offline (a "ghost"). Detail text appears as you zoom in |
| **Station** | A platform at the edge of the map: one per configured channel adapter (Telegram, email, Discord…), plus the web gateway and one per discovered peer runtime |
| **Trace** | A message route along the hex grid. Its heat increases with traffic |
| **Street** | On a peer platform: the last part of a route, from the platform gate to a recipient tile |
| **Top bar** | The window title bar: app navigation (Home, Mesh, Settings, the notifications bell and, while an agent is open, its avatar) and the agent count. While an agent file is open, the bar shows that agent's name, state and status instead of the title. Click them to center the map on the tile, or the ✕ at the right to close the agent. The open tile also has a blue corner badge, and the bottom status bar shows the same name |
| **Map controls** (bottom left) | Zoom, fit view, `?` shortcuts, full screen (F), and the Log drawer |
| **Alert bar** | Fleet state counts, token burn, tool/message rates, named-group chips, the "Needs you" queue |
| **Left rail** | Stewards panel, **Burn** (agents by token rate) and **Timers** (the next timers of all agents, soonest first) |
| **Lens legend** (top right) | Explains the colors of the active lens; contains the lens cycle button |
| **Command bar** (bottom center) | Batch commands for the current selection |
| **Minimap** (bottom right) | Overview with state colors. An agent that needs input is amber in every state |

## Reading the map

### Agent states

Under the default **terrain** lens, each tile's color shows its live state:

| Color | State |
|-------|-------|
| Yellow, pulsing | **Active** — working |
| The folder's hue, with a green state dot | **Idle** — ready |
| Red | **Error** |
| Grey, dashed | **Offline** — not started (a ghost tile with a start button) |
| Amber ring / amber tile | **Needs your attention** — a pending approval or question |

A tile that waits for you is amber under *every* lens and has a `!` badge.

### Tile anatomy

The content of an occupied hex depends on the zoom level. Far out, a tile shows its color, then also its icon and state dot. Closer in, it shows the name and these details:

- **Name + state dot** — the dot repeats the state color; it pulses while the agent works.
- **The live line** — an *active* agent shows its latest tool call or message (`fs_write reports/patrol-log.md`); other agents show their status line, on up to two lines.
- **Burn** — total Σ tokens plus live rate (`Σ 16.3M · 37.3k/m`) when the agent has consumed any.
- **Context gauge** — a bar showing how full the agent's context window is against its auto-compact threshold: green, amber above 60%, red above 85%. At the threshold, the agent compacts.

The model id is in the hover card and the readout, and has its own lens.

![The Mesh view with one pending approval: the commander tile in the squad territory is amber, and the territory count shows one amber member. The alert bar on top shows fleet burn totals, the Burn panel lists commander's pending sys_update_config call, and a "Needs you (1)" queue chip reads "commander wants sys_update_config".](../assets/screenshots/fleet-map-needs-you.png)

### Lenses

A lens colors the same map by a different property. Press `L` to cycle, or click the lens name in the legend (top right). The legend shows the key of the active lens.

| Lens | Colors by | Notes |
|------|-----------|-------|
| `terrain` | Live state (default) | Voices show by default |
| `burn` | Token rate per agent | Log scale, cold blue → hot red; the hottest tile pulses |
| `model` | The model of each agent | One hue per model; legend lists models with counts |
| `health` | Problems | error / needs you / offline / fine |
| `lineage` | Agent families | One hue per family, darkest = founder, lighter = younger generations; dashed = broken chain, shared DID or offline; solo agents are neutral |

Foreign runtimes keep their own hue under every lens (see [Foreign runtimes](#foreign-runtimes)).

![The burn lens active: the legend top right shows a cold-to-hot key with the highest burn rate and a log-scale note, the commander tile is red-orange, the other tiles are orange or yellow, and the Burn panel on the left ranks the agents by rate with their up and down token rates.](../assets/screenshots/fleet-map-burn-lens.png)

### Voices

Voice chips show a status line over each territory. They are on by default for the terrain lens and off for the other lenses; press `V` (or the **voices** button in the alert bar) to change this. Changing the lens restores the default.

The chip shows the status line of the group's **steward** if one is appointed, otherwise that of the most recently active member. Click a chip to open the [group readout](#group-readout).

### Traces and streets

Messages are drawn as traces along the hex grid. The route between two cells is always the same, so routes with common sections overlap.

- **Heat.** Every delivered message adds heat to its trace. Heat is log-scaled by volume and decays over about 4 hours. It is kept across sessions for 7 days.
- **Direction.** Two agents share one trace. An **arrowhead marks each end that receives traffic**, and a dot marks an end that only sends.
- **Live pulses.** Each message is animated along the trace.
- **Selection.** Selecting an agent highlights every trace that touches it, at every zoom level. When you zoom far out, other traces with little traffic are nearly invisible.
- **Channel edges.** An agent with an open WebSocket to the outside has a dashed line to the web gateway.
- **Streets.** On peer-runtime platforms, delivered cross-runtime messages leave **delivery streets** from the platform gate to the recipient tile. Their heat decays in the same way.

Lineage is not drawn as lines; use the lineage lens.

### Say bubbles

When an agent ends a turn with plain text, the text appears in a bubble over its tile for up to 75 seconds. Clicks and drags pass through a bubble to the tiles beneath, except on its ✕ dismiss button. Hover cards do not appear while the pointer is over a bubble.

### Serving badges

An agent that serves a website has a 🌐 corner badge. Click it to open the page. Remote agents on peer platforms have the same badge; their link uses the runtime URL at which the peer was discovered.

## Selecting and commanding

### Selection

| Action | Effect |
|--------|--------|
| Click a tile | Select it (camera stays put) |
| ⇧-click | Add or remove from the selection |
| Left-drag on empty space | Marquee select |
| `A` | Select all running agents |
| `Esc` | Clear selection |
| `Space` | Jump the camera to the selection (or fit the whole world) |

Right- or middle-drag pans; two-finger scroll pans; pinch or ⌃/Ctrl-scroll zooms; `+`/`-` zoom from the keyboard; arrow keys pan. In full screen (`F`), holding the cursor at a screen edge pans the camera. This does not work in a window.

### Control groups

Control groups last until you close the map:

| Keys | Effect |
|------|--------|
| ⌘1–9 | Assign the selection to that group (replaces) |
| ⇧1–9 | Add the selection to the group |
| 1–9 | Select the group **without moving the camera** |
| 1–9, tapped twice quickly | Select the group and move the camera to it |

To keep a group, use **More ▾ → Save as group…** in the command bar. Named groups are stored in settings and appear as chips in the alert bar (in a dropdown when you have more than three). Click one to select its members and move the camera to them, or ✕ to delete the group.

### The command bar

When agents are selected, the command bar appears at the bottom:

| Command | Effect |
|---------|--------|
| **Open** (single selection) | Open the agent's document and right panel |
| **Details** (single selection) | Full agent readout (same as `I`) |
| **Center** | Center the map on the selection |
| **Start** | Start the selected offline agents |
| **Idle** | End the current turn. The agents stay ready for configured triggers |
| **Hibernate** | End the current turn and enter hibernation (see [Agent States](agent-states.md)) |
| **Off** | Stop the selected running agents. They run again only after a manual start |
| **Message** | Open the composer. The message is delivered to each selected agent. Offline agents are started |
| **More ▾ → Restart** | Stop, then start |
| **More ▾ → Steward of** | Appoint the single selected agent steward of its folder, a parent, or the tracked root (see [Stewards](#stewards)) |
| **More ▾ → Save as group…** | Save the selection as a named group |
| **More ▾ → Move → Agents… / Group… / Territory…** | Move by clicking a hex (see [Moving things](#moving-things)) |
| **More ▾ → Reset layout** | Clear all manual positions, after a confirmation |

### Command hotkeys

With a selection active:

| Key | Command |
|-----|---------|
| `M` | Message the selection |
| `G` | Start the selected offline agents |
| ⇧`S` | Stop the selected running agents (the same as **Off**) |
| `Enter` | Open the focused agent |
| `I` | Show the readout for the focused (or single selected) agent |

Mouse commands:

- **Right-click a tile** to open the message composer addressed to that agent (right-*drag* pans).
- **Double-click a tile** to open the agent's document and the right panel. The panel keeps its current tab.

### Cycling: `.` and `,`

- `.` — go to the **next agent needing you** (pending approval or question).
- `,` — go to the **next idle agent**.

Both center the camera and select the agent, so the command keys apply to it. If the approval modal is open, `.` shows the next request in it.

## Moving things

You can move tiles. While you drag, a hex **ghost** shows every target cell. It is **violet when the move is allowed and red when a target cell holds an agent that is not part of the move**. If the move is not allowed, no tile is moved.

| Drag | Moves |
|------|-------|
| Drag a tile | That agent, or every selected agent if you drag one of a multi-selection. Each is pinned to its new hex |
| ⌥-drag a tile | Its whole **group** (the district of its subfolder) |
| ⌘-drag a tile | Its whole **territory** (the tracked root) |
| Drag a station by its pads | The platform, to the cell where you drop it |

You can also use **More ▾ → Move → Agents… / Group… / Territory…**: the ghost follows the cursor, a click places it, `Esc` cancels. The same rules apply.

### Frozen geography

The layout is stored in settings and kept across sessions:

- **Region origins** — the position of each territory on the grid. A territory does not move when a neighbor grows.
- **District anchors** — the position of each subfolder within its territory. A district that grows does not move the other districts.
- **Cell pins** — the hex on which you created an agent or to which you dragged it.
- **Station pins** — the position of each platform.

New agents are placed at the edge of their district. New territories are placed in free space. Existing tiles do not move.

- **Separate districts.** You can ⌥-drag a district away from its territory. It keeps the tint of the folder and remains part of it.
- **Station conflicts.** If the position of a returning peer runtime is occupied, its station moves to the nearest free cell and keeps its pin. When the position is free again, the station returns to it. A position that you set by dragging has priority over a stored automatic position, and both have priority over a new station.
- **Reset layout** (More ▾) clears every pin, anchor, and origin. The map creates a new automatic layout and stores it.

## Founding agents

Double-click an empty hex to create an agent there. A card for the name appears on the hex. **Enter creates the agent; Esc or a click elsewhere cancels.** The agent is pinned to the clicked hex. Studio then closes the map and opens the agent's document and loop panel.

The hex decides the folder of the new agent:

| Click location | Result |
|----------------|--------|
| Empty hex inside a district | Agent created in that subfolder |
| Empty hex in a territory outside its districts | Agent created in the tracked root |
| Outside a territory, close to it | A **new group**: a new subfolder under the root of the nearest territory. A plain name is used for the group and the agent; `group-name/agent-name` names both |
| More than about 3.5 hex rows from every territory | A **new tracked root**, created beside the nearest existing root and tracked automatically |

You can create agents this way only in territories of this computer, not in those of a connected server. A name can contain `/` to create subfolders (`research/scout-1` creates `research/scout-1.adf` under the target folder).

![Creating an agent in the Mesh view: a violet dashed hex marks the clicked position outside the territories, with an inline card reading "Create an agent in a new root folder", a group-name/agent-name input, and the note "New tracked folder beside adf-docs".](../assets/screenshots/fleet-map-found-agent.png)

## Approvals on the map (HIL)

When an agent waits for a tool approval or an answer, the map shows it in these places:

- The tile is **amber under every lens**, with a pulsing ring and a `!` badge. It is amber on the minimap too.
- The **"Needs you" queue** appears at the right of the alert bar, with `handle wants tool` or `handle asks` chips. It flashes when a request is added. Up to two requests show as chips; more are in a dropdown.
- Press `.` to cycle through agents needing you.

### Answering inline

At close and medium zoom, the tile has a **pending card**:

- **Questions** (`ask`): you can answer a single free-text question on the card. For other forms, **Answer in agent** opens the agent's chat.
- **Approvals**: the tool call, the agent's stated reason, and Approve / Always approve / Reject with feedback controls. If the call is too long for the card, **Read and approve…** opens the modal.

Click the card outside its buttons and inputs to open the full-context modal. At far zoom there is no card; a single click on an amber tile opens the modal, and a double-click opens the agent.

### The full-context approval modal

The modal shows the complete tool call:

- The agent's orbital, handle and file path, and the tool name.
- The agent's stated **reason**.
- The **complete arguments**, with nested values as formatted JSON.
- **Approve**, **Always approve**, or **Reject with feedback**.
- **Open agent** opens the agent's document and loop. The approval stays pending.

Closing the modal (Esc, ✕, or a click outside it) does **not** resolve the approval. With the modal open, `.` shows the next pending agent.

![The full-context approval modal over a dimmed Mesh view: the scout agent "wants to call sys_update_config" with an awaiting-approval badge, the agent's file path, why the call needs approval, the formatted arguments (path: serving.shared.patterns, value: ["reports/*.md"]), Approve and Reject buttons with dropdown variants, and Raw and Open agent buttons.](../assets/screenshots/hil-approval-modal.png)

**Always approve** removes the HIL gate for that tool on that agent (the tool becomes enabled and unrestricted in its config), then approves the pending call. The change in the config remains until you undo it.

## Readouts and cards

### Hover cards

A preview card appears when the pointer is over a tile or station for **550 ms**. The card closes shortly after the pointer leaves the hex, so you can move the pointer onto the card and click it. Hover cards do not appear while you drag or on a tile with an open approval card.

### Agent readout

Press `I` (or click **Details**, or click through the hover card) for the readout of one agent.

![The single-agent readout modal for the scout agent: avatar, name, idle state dot, file path, Open and Open in new window buttons, the current status line with when it was set, model, token and mesh chips, a FAMILY row linking to its commander parent, the agent's DID, and a list of recent tool calls.](../assets/screenshots/fleet-map-agent-readout.png)

### Group readout

Click a voice chip to open the group readout: the complete group status line, the agent it comes from, group statistics (online, active, errors, need-you, Σ tokens, burn rate, last activity), and the member list. **Members are sorted needs-you → errors → active → idle → offline, alphabetically within each state.** Click a member to center the map on it.

### The alert bar

The bar under the top bar contains:

- **State counts** — active / idle / error / offline dots.
- **Fleet burn** — Σ tokens of all time plus live in/out tokens per minute (5-minute window).
- **Rates** — fleet tool calls and agent-to-agent messages per minute.
- **Highest burn** — the agent with the highest token rate; click it to center the map on it.
- **Named group chips** and the **Needs you** queue, described above.

### Stewards

A steward is one agent per directory whose status line is shown as the status of the whole group on voice chips, in the stewards panel (left rail), and in group readouts. Select a single agent and use **More ▾ → Steward of**. An agent can be steward of its own folder, a parent, or the tracked root.

The appointment is sent to the agent as an owner message in its chat. The message tells the agent to read the status of its group with `agent_discover`, write a group status with `sys_set_meta`, and update it with a recurring timer. When you remove a steward, a second message tells it to delete the timer. An offline agent is started first so that it receives the message. The appointment is stored in settings.

## Foreign runtimes

Other ADF runtimes that were discovered (see [LAN Discovery](lan-discovery.md)) appear as **platforms** at the edge of the map, with **one tile per remote agent**. If the peer's directory is unreachable, the platform has no agent tiles and an amber "directory unreachable" status. The agents of a server that is connected under Settings → Connections appear as territories, and you can command them.

How to read a peer platform:

| Signal | Meaning |
|--------|---------|
| **Violet** ground/border | A runtime with **your owner identity** |
| **Cool blue hue** | A foreign runtime, with one hue per runtime. The legend lists them under "other servers" |
| **Dashed perimeter** | You cannot control this runtime from the map. Territories have solid borders |
| **Green corner dot** on a tile | That agent's card signature verified |
| **🌐 corner badge** | The agent serves a site; click opens it |
| **"owned by …"** caption | Verified owner attestation. `name · unverified` marks a self-claim |
| **Green / amber status dot** | Directory reachable (agent count known) vs not |

The card of a remote tile appears after 550 ms, as for local tiles; a click opens the full readout. A click on the platform opens the runtime readout (alias, owner, agents, traffic).

A cross-runtime message is animated along the trace to the platform's gate and then to the recipient tile. It leaves a [delivery street](#traces-and-streets).

Channel stations (Telegram, email, Discord, the web gateway…) have fixed positions around the fleet, so a new channel does not move the others. A station gets **extra pads** when its traffic increases and loses them when it decreases. You can drag a station by its pads to a new position, which it keeps.

Clicking a station **selects** it: the platform gets a violet ring, and every trace and channel link connected to it is highlighted. A click on a channel or gateway station also keeps its card open; click the card for the full station readout (health, traffic, and the agents that use it). Esc or a click elsewhere clears the selection.

## Keyboard reference

The `?` command card shows the same list in the app. On Windows/Linux, ⌘ / ⌥ / ⇧ are **Ctrl / Alt / Shift**.

![The keyboard command card, opened with the ? key: commands in the groups Camera, Selection, Command, Move and View.](../assets/screenshots/fleet-map-keyboard-card.png)

### Camera

| Keys | Command |
|------|---------|
| ↑ ↓ ← → | Pan the map |
| Right- or middle-drag | Pan |
| Scroll | Two-finger pan · pinch or ⌃/Ctrl-scroll to zoom |
| `+` `-` | Zoom in / out |
| `Space` | Jump to selection / fit world |
| `F` | Full screen — cursor at edge pans |

### Selection

| Keys | Command |
|------|---------|
| `A` | Select all running agents |
| ⇧ click | Add or remove from selection |
| Drag | Marquee select |
| ⌘1–9 | Assign control group |
| ⇧1–9 | Add selection to group |
| 1–9 | Recall group · tap twice to jump there |
| `Esc` | Clear selection |

### Command

| Keys | Command |
|------|---------|
| `M` | Message the selection |
| `G` | Start selected (offline) |
| ⇧`S` | Stop selected (shut down) |
| `Enter` | Open focused agent |
| `I` | Inspect — full agent readout |
| Double-click | Open agent + panel |
| Right-click | Message that agent |

### Move

| Keys | Command |
|------|---------|
| Drag tile | Move agent to a free hex (stays there) |
| ⌥ drag | Move its whole group |
| ⌘ drag | Move its whole territory |
| Drag base | Move a runtime or channel platform |
| Double-click an empty hex | Create an agent there |

### View

| Keys | Command |
|------|---------|
| `L` | Cycle lens (terrain · burn · model · health · lineage) |
| `V` | Toggle voices (group status chips) |
| `.` | Next agent needing you |
| `,` | Next idle agent |
| `?` | Keyboard command card |

Each press of `Esc` closes one item, in this order: the card for a new agent, move mode, the command card, full screen, and then the focus and selection.

## Related

- [Messaging](messaging.md) — how messages between agents are delivered.
- [LAN Discovery](lan-discovery.md) — how peer runtimes are found.
- [Agent States](agent-states.md) — idle, hibernate, error, and the other states.
- [Serving](serving.md) — the pages that the 🌐 badge opens.
