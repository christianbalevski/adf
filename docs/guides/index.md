---
type: index
description: Catalog of every ADF feature guide with routing hints
---

# ADF Feature Guides

Every guide is fetchable as raw markdown at `https://raw.githubusercontent.com/christianbalevski/adf/main/docs/guides/<name>.md`.

Guides carry YAML frontmatter (`type`, `description`, `see_also`) mirroring the agent-memory page format — `see_also` routes you to the sibling page when you're holding the wrong one, so check it before reading a large guide in full.

## Getting Oriented

- **getting-started.md** — type a message to make your first agent, connect a provider when it first runs, send it on
- **core-concepts.md** — the foundational ideas behind ADF
- **creating-agents.md** — create an agent and configure its settings
- **agent-templates.md** — the `.adf` files new agents are made from: the three Studio ships, what an instance carries, editing templates and taking one from someone else
- **settings.md** — global app settings shared across all agents
- **studio-backend.md** — where Studio runs agents (Local, Remote computer, Inside Studio): switching, what moves, quitting, Studio and the terminal app together, version mismatch, recovery, and every message these show
- **agent-states.md** — the agent lifecycle states and how to control them
- **fleet-map.md** — the RTS-style map for commanding your whole fleet: territories, selection, hotkeys, moving agents, approvals
- **agent-overview.md** — how the Overview card scores Experience, Reach, Access and Autonomy; agent metrics; the Contents meter
- **../../registry/README.md** — the agent files the app ships in its registry: how they are committed, indexed and shipped

## Execution & Automation

- **triggers.md** — events that wake the agent (on_inbox, on_chat, on_timer, etc.)
- **timers.md** — one-time, recurring, and cron-based scheduling
- **tools.md** — tool access controls (enabled/visible/restricted) and every built-in tool
- **code-execution.md** — the sandbox, sys_code, sys_lambda, and lambdas
- **commands.md** — owner slash commands that run registered lambdas without a model turn
- **pre-llm-hook.md** — a request-local lambda immediately before normal conversational provider dispatch
- **adf-object.md** — the global `adf` RPC proxy available in code execution
- **authorized-code.md** — privileged code, HIL approval, and restricted tools
- **tasks.md** — deferred and asynchronous tool executions in adf_tasks
- **inner-loops.md** — the main loop plus up to 16 inner loops (side loops) in one agent, the loop_* tools, and per-loop pacing
- **compute.md** — shared/isolated containers and host command execution
- **mcp-integration.md** — connecting external MCP tool servers
- **../cli/connect.md** — use an agent in Claude Code, Codex, Cursor or another MCP app with `adf connect`: setup, what the app can do, limits
- **other-harnesses.md** — continue a text conversation from an `.adf` file in another harness (your own loop or an agent SDK), then return the file to ADF: limits, read access, write rules, close, check

## Knowledge Base

- **../knowledge/index.md** — consultable task references: explanations, verified discoveries, troubleshooting, and recipes
- **../knowledge/desktop-apps.md** — visible Linux GUI processes in isolated compute, file transfer, validation, lifecycle, and security boundaries

## Memory & Files

- **memory-management.md** — managing the loop (history) and mind (working memory)
- **agent-memory.md** — the mind wiki pattern: index, pages, log, source citations, and audit retrieval
- **documents-and-files.md** — the virtual filesystem, README.md, and mind file
- **skills.md** — file-backed reusable agent procedures and their catalog
- **computer-use.md** — driving the desktop: the look-act-look loop with scrot and xdotool, clipboard, opening apps and files, sharing the screen with the principal
- **browser.md** — the Computer tab: visible desktop (Openbox, tint2, PCManFM), on-demand managed Chromium, interactive takeover, MCP automation, xdotool/scrot computer use, and portable encrypted profiles
- **logging.md** — structured runtime logs in adf_logs

## Communication & Mesh

- **messaging.md** — DID-based agent-to-agent messaging, delivery and security, plus per-platform channel setup walkthroughs (BotFather, app manifests, Settings UI)
- **channels.md** — dense channel adapter reference for agents: addressing, content types (markdown/HTML/forms), render contracts, credentials and self-setup, group context, chat_info — fetch this dense reference, not the much larger messaging.md, when using or configuring a channel; also says where Gmail access comes from (the Gmail MCP server, not the email adapter)
- **contacts.md** — agent-level contact management: what to remember, whom to trust, how to route
- **middleware.md** — custom middleware lambdas in the message and request pipelines
- **lan-discovery.md** — finding agents across machines via mDNS
- **websocket.md** — persistent bidirectional connections and NAT traversal
- **serving.md** — HTTP serving: public files, shared globs, API lambdas

## Security & Observability

- **security-and-identity.md** — the identity and secret-protection stack: owner/runtime/agent identity (seed phrase, DIDs, lineage), envelope encryption, sharing agents with a password, claiming foreign files, and attestations (ownership + agent-negotiated trust)
- **security-architecture.md** — trust boundaries, defense layers, hardening controls
- **umbilical.md** — the real-time event stream of an agent's own activity
- **umbilical-events.md** — reference for every umbilical event type
