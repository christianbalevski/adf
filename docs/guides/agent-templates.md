---
type: guide
description: The .adf files new agents are made from, the three Studio ships, what an instance carries, and how to edit, share and pick a template
see_also:
  - getting-started.md — the home composer and its chips
  - creating-agents.md — the per-agent configuration an instance ends up with
  - settings.md — the other Settings pages
  - security-and-identity.md — identity, claiming and stored credentials
---

# Agent Templates

Every agent ADF Studio creates starts from a template. A template is an `.adf` file in the templates folder. New agents copy its config, files, local tables, timers, peers and stored credentials.

The templates folder is in the app's user data directory. Its path is shown at the bottom of Settings > Agent templates. It is not a tracked folder, so templates never appear in the sidebar and never run.

## The three Studio ships

Studio writes these three files the first time it lists the folder, and writes back any that go missing.

**Standard** is the default until you make another template the default. It contains the code defaults: code execution (`sys_code`, `sys_lambda`) and web fetch (`sys_fetch`) are on, container compute and host access are off, and every escalation, such as `sys_update_config`, asks you before it runs.

**Sandboxed** is an agent that can read and write its own files, talk to you, and message other agents. Off in this template: code execution (`sys_code`, `sys_lambda`), web fetch (`sys_fetch`), package installs (`npm_install`), MCP server installs (`mcp_install`), container execution (`compute_exec`), container compute and host access. The escalations that stay on still ask you first, and the agent can still ask you to turn any of the above back on.

**Full access** is an agent that runs code, fetches the web, uses a container and the host machine, installs packages and MCP servers, changes its own config and creates other agents, without asking you first. On with no approval prompt: `sys_code`, `sys_lambda`, `sys_fetch`, `compute_exec`, `npm_install`, `mcp_install`, `sys_update_config` and `sys_create_adf`. Container compute is enabled and host access is granted. Tools from MCP servers it installs skip the approval gate (`mcp.new_tools_restricted: false`). Start agents from this template only for work you would run yourself.

The guard block is unchanged in all three. `security.allow_local_fetch` and stream binding are locked in code for every agent, so no template can pre-grant them. See [Settings > Security Guard & Locked Fields](settings.md#security-guard--locked-fields).

## What a new agent gets

New agents get everything in a template except its identity and history.

Carried into the new agent:

- The config, with a new config id, the new agent's name, and the provider and model resolved as below
- Every file in the template's virtual filesystem, including its network limit (`adf/network-policy.json`)
- Agent-created `local_*` tables, with their contents
- Timers, with run counts reset and every wake time computed again from the time of creation, so the new agent has no past-due timers
- Peers (`adf_peers`)
- Stored credentials, which stay sealed to this install and open in the new agent

Not carried:

- Identity: signing keys, the identity envelope, attestations, DIDs and DID history
- History: loop, inbox, outbox, tasks, logs and audit
- The template's description and warning

The agent gets its own identity when it is created, and it is marked reviewed. There is no claim step. The template's DID is recorded as the new agent's parent DID.

The run state of the template file is not carried. The new agent starts in the state that `start_in_state` in its config names.

## Picking a template in the composer

The template chip in the home composer shows the name of the template the next agent is made from. Its menu lists the shipped templates first, then your own, with tags for the default and for templates that are **Not reviewed**, and a warning icon for templates with a warning. **Manage templates…** at the bottom opens Settings > Agent templates.

The chip next to it is the provider chip, which sets both the provider and the model the agent starts on. Its menu groups every connected provider and lists that provider's models underneath, with **Add provider…** to connect another in place.

The provider chip takes precedence, and the template pre-fills it. Picking a template sets the provider chip to the template's provider when this Studio has that provider connected, along with the template's model. Otherwise the chip falls back to the app default provider with no model. The agent starts with the provider and model that the chip shows when you send. Without a model, it uses the provider's default model. The provider is copied into the new agent's config without its key; the agent uses the key stored in the app. An agent uses its own provider, else its template's, else the server default. In the template editor, **Provider** starts with **Server default (*name*)**: a template set to it gives new agents the provider marked **Default** in Settings > Providers (**Make default for new agents**), or the first one. Settings > Agent templates shows that provider under **Provider › Server default**, with a link to Providers.

## Editing a template

Open Settings > Agent templates and click a row. The template's page has these parts:

- **Files in `<name>`**: the starting text of `README.md`, `mind.md` and `soul.md`, and **Extra files**, any other files copied into every new agent. **Add files…** copies files from disk into the template, up to 25 MB each, and `×` removes one. Seed files cannot be removed; clear their text instead.
- **Template notes**: a **Description** and a **Warning** (at most 500 characters each), shown wherever the template is offered. They are not copied into agents.
- **Network limit**: which sites new agents of the template can reach. Click **Save limit** to apply a change. See [Network limits](compute.md#network-limits-for-agents-and-templates).
- The agent config editor, the same one as on an agent's **Agent** tab: name, instructions, model, tools, triggers, limits and other settings.

Other edits are written to the template file as you type. The list is read again when the folder changes on disk. An edit in progress is not overwritten.

Each row's actions menu holds:

- **Rename…**: changes the template's name
- **Make default**: the template every new agent starts from unless you pick another in the composer, including blank agents made from the sidebar `+`
- **Duplicate**: a copy under a new name, with its own identity and no history
- **Reveal in Finder**: opens the templates folder with the file selected
- **Reset to shipped**: only on the three shipped rows, and it replaces your changes with the version Studio ships
- **Delete**: moves the file to the trash

**New template…** under the list creates an empty template from the code defaults.

A row also carries tags: **Shipped**, **Default**, **Not reviewed**, and **Has run** when the file has loop history. A template that has run still gives its agents no history.

## Templates from other people

Any `.adf` file in the templates folder is a template. Use **Reveal in Finder** to open the folder and drop one in; it appears in the list.

A file whose identity is missing or belongs to someone else is listed as **Not reviewed**. Its **Review** button opens the same review dialog a shared agent opens, showing what the file asks for. Accepting it claims the template, which gives it a new identity under your ownership.

When you send from the home screen with an unreviewed template, the review opens first and no agent is created before you accept. A template is reviewed once. Agents made from it need no review.

## Agents created by other agents

Settings > Agent templates > **Child agents** has a dropdown, **Template**, with a **None (code defaults)** option. With a template chosen, children made with `sys_create_adf` start from it. They get its config, its files and its local tables. Its credentials and identity rows are not copied. The choice does not apply when the parent names a template file of its own in the `template` parameter, described in [Tools > sys_create_adf](tools.md#sys_create_adf).

## The old Settings template

Earlier versions kept one agent template in app settings, as a set of config overrides plus seed files. It is moved once, the first time the templates folder is listed. A non-empty old template becomes a template file named **My defaults** and is made the default; an empty one is dropped. A banner at the top of the tab says where it went, with **Dismiss** to clear it. The old setting is not used afterwards.
