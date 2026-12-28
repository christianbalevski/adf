# Use an agent in another app

`adf connect` makes an agent available in Claude Code, Codex, Cursor and other
apps that support MCP. The app's own model works with the agent's
instructions, memory and files. What it saves is stored in the `.adf` file and
is available to other apps that use the agent.

No ADF provider or API key is needed: the app uses its own model and plan.

## Set up

In a terminal, give the agent's file and the app:

```bash
adf connect ~/agents/ava.adf --add claude    # or: --add codex
```

This checks the agent and adds it to the app for all your projects. Then start
a new chat there and say "Work with ava".

For Cursor and other apps, leave `--add` out. The command then prints the
settings to paste.

`adf connect ava` also works while ava is running. Added by name, ava works in
the app only while it runs in ADF. To use it at any time, add it by the path of
its file.

An agent that you have not reviewed on this computer is refused: its
instructions would reach a model that may run commands here. Review it first in
ADF Studio, in the terminal app or with
[`adf review`](identity-and-security.md#review-and-trust).

## Let the app use the agent's tools

```bash
adf connect ~/agents/ava.adf --add claude --tools
```

The app can then query the agent's tables, send its messages, run its code and
use its connected services. These calls act as the agent.

- The agent MUST be running in ADF. The app does not start it. To run, the
  agent needs a working model provider.
- A tool that is off stays off. A tool that asks you before each call works
  only in ADF. This also applies to tools that a shell command or a function of
  the agent uses.
- A write to a protected file waits for your approval in ADF. The app stops
  waiting after 5 minutes. If you approve later, the write is still made. The
  request names the app.
- Stopping the agent ends a call that is running. Interrupting the agent's turn
  does not.
- Each call is listed in the agent's log. That entry does not hold the input or
  the result. Other entries can: a failed call adds the start of its error, and
  a tool can log a part of its input or output, as when the agent uses it.

## Save the conversation in the agent's history

```bash
adf connect ~/agents/ava.adf --add claude --record
```

From the moment Claude Code loads the agent, what you write and the last reply
of each turn are added to the agent's history. The agent sees them in its next
chat in ADF. Conversations that do not load the agent are not saved.

- Text that starts like an entry of ADF itself, for example `[System]`, is saved
  with the app's name before it.
- Files that you attach, tool calls and replies before the last one are not
  saved.
- The text is stored in the `.adf` file. Anyone who gets the file can read it.
- When a turn cannot be saved, Claude Code shows the reason. ADF tries again
  after your next message in the conversation.
- If you write before Claude Code has connected to the agent, that first message
  is not saved. The reply and everything after it are.
- A forked conversation is saved only after it loads the agent again.

`--record` works only in Claude Code. You can combine it with `--tools`. If ava
is already in Claude Code, first remove it (see [Remove](#remove)).

## What the app can do

| Tool | Does |
|---|---|
| `load_agent` | Gives the app the agent's instructions, memory (`mind.md`) and file list |
| `list_files`, `read_file` | Read the agent's own files, skills included |
| `write_file` | Save to the agent's own files |
| `read_history` | Read the agent's history |
| `list_agent_tools`, `use_agent_tool` | With `--tools`: list and call the agent's own tools |

Without `--tools`, the app cannot read the agent's keys or credentials, change
its settings, or use its tools, accounts and channels. With `--tools`, it can run
the agent's code. Code can read the stored keys and credentials that are
unlocked for agent code in the agent's identity settings, and no others.

Read-only files stay read-only. If you turned `fs_read` or `fs_write` off for
the agent, or made it ask you first, the app cannot use it either.

## Limits

- Without `--record`, the agent remembers only what the app saves to its files.
- The app's own system instructions apply before the agent's instructions, so
  the agent can behave differently than in ADF.
- Timers and triggers run only when the agent runs in ADF.
- The app's model provider receives what the app reads from the agent.
- The connection uses the ADF daemon, which it starts when needed. Several
  apps, and ADF itself, can use one agent at the same time.

## Remove

Remove the server in the app, for example `claude mcp remove --scope user ava`.
An agent added with `--record` is a plugin: `claude plugin uninstall ava@adf`.
The agent file is not changed.
