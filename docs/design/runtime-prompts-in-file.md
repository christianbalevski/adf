# Owner-customised runtime prompts in the file

**Status: proposal. Not implemented. It needs a format change, so it waits for an owner decision under AGENTS.md.**

## 1. Problem

An external evaluation tested whether a `.adf` file is a complete export of its agent, so that another runtime opening the file reproduces the agent's behaviour. It found that the prompts an owner edits in Settings → Prompts are stored outside the file, and the file keeps only their hash.

The three prompt settings are runtime-scoped keys in the runtime's `adf-settings.json` ([settings-scopes.md](settings-scopes.md) §3.2):

| Setting | Used for | Read at |
|---|---|---|
| `globalSystemPrompt` | the base prompt, first part of the system prompt | every prompt assembly (`AgentExecutor.setBasePromptSource`) |
| `toolPrompts` | conditional sections (`tool_best_practices`, `code_execution`, `_messaging`, `database`, `_serving`, `_serving_stub`, `_skills`, `_websocket`, `state_management`, `_browser`), the autonomous suffix (`_autonomous`, `_idle_reminder`) and the dynamic instruction templates (`dyn_*`) | agent start in Studio foreground and the daemon; Studio launch for Studio background agents (`BackgroundAgentManager` constructor) |
| `compactionPrompt` | the system prompt of the compaction call | same as `toolPrompts` |

What the file holds about them today:

| Place | Contents | After a move to another runtime |
|---|---|---|
| `adf_meta.adf_effective_runtime` | `prompts.base_prompt.{applied,is_default,sha256}`, `prompts.tool_prompts.{overridden,sha256}`, `prompts.compaction_prompt.{is_default,sha256}` (`src/main/runtime/effective-runtime.ts`) | Replaced. The next runtime rewrites the key with its own values when it starts the agent (`refreshEffectiveRuntime` in `assemble-agent.ts`). |
| `adf_loop` `[Context: system_prompt]` rows | the assembled system prompt, base prompt and sections included | Kept as history. Compaction and `loop_clear` delete them (§13.2, §13.3); `adf_audit` keeps a compressed copy when loop audit is on. No runtime reads them as input. |
| `adf_loop` `[Context: dynamic_instructions]` rows | rendered `dyn_*` templates | As above. |
| nothing | the compaction prompt text | Absent. The executor sends it as `system` of the compaction request (`createMessageWithLlmCall('compaction', …)` in `agent-executor.ts`) and writes it nowhere in the file. |

A runtime with default Settings that opens the file runs the agent with the default base prompt, default sections and default compaction prompt.

## 2. Whose prompts apply today

The loading runtime's. ADF_SPEC_v0.2.md §16 lists runtime settings as not guaranteed to transfer, and §15 leaves "prompt assembly, beyond what §1.5 and §5.1 require" to the runtime. §5.1 calls the base prompt and conditional sections runtime-authored text; the file's `include_base_prompt` and `bare_prompt` choose how much of that text surrounds `instructions`. `effective-runtime.ts` describes the prompt settings as inherited "from whichever runtime loaded it".

## 3. Options inside the current format

Each option is checked against the evaluator's test (another runtime reproduces the prompts) and against AGENTS.md (no new fields, keys, tables or reserved paths).

| Option | Another runtime applies the text | Result |
|---|---|---|
| A. Bake base and sections into `instructions`, with `include_base_prompt: false` (or `bare_prompt: true`, which also drops the identity, loops and multimodal blocks) | Yes | Rejected. Sections are conditional on enabled tools and config (`prompt-builder.ts`), so the baked copy is wrong after the next tool or serving change. The `dyn_*` templates and the compaction prompt have no place in `instructions`. |
| B. Ordinary files plus `{{path}}` placeholders | No | Rejected. A placeholder resolves inside prompt text the runtime already uses, and the runtime's base prompt comes from its Settings. A fixed path such as `prompts/base.md` that replaces it is a new reserved path, a format addition the contract test does not see. |
| C. A new `adf_meta` key | Only a runtime that learns the key | Rejected. `adf_meta` keys are a registry (§3.3). A key that changes prompt assembly is a format field. |
| D. Full text in `adf_effective_runtime` | No | Rejected. The loading runtime rewrites the key at start. |
| E. Read the last `[Context: system_prompt]` row back | No | Rejected. The row holds rendered text for one tool set with `{{mind.md}}` expanded, and compaction deletes it. Reading transcript rows as configuration is a new rule. |
| F. `pre_llm_hook` (§5.21) plus ordinary files: `include_base_prompt: false`, owner text in files, a lambda that prepends the base prompt and the sections derived from `request.tools` on every request | Yes, for the base prompt, sections and dynamic instructions | Works as an owner-authored setup, and is the existing route for an owner who needs it now. Rejected as the fix: the runtime records the system prompt before the hook runs (`recordRequestContext` precedes `transformPreLlmRequest` in `agent-executor.ts`), so `adf_loop` would show text the model did not receive, against §1.5. It takes the agent's one hook slot, needs code execution, and does not reach the compaction call. |

F narrows the gap. The compaction prompt has no carrier in the current format. The base prompt has one only through a hook whose output §1.5 recording does not cover.

## 4. Proposed format change

Add two optional strings, each beside the field it belongs with:

```jsonc
{
  "include_base_prompt": true,
  "base_prompt": "…",              // new: replaces the runtime's base prompt
  "context": {
    "compaction_model": null,
    "compaction_prompt": "…"       // new: replaces the runtime's compaction prompt
  }
}
```

Rules:

1. When `base_prompt` is present, a runtime MUST use it as the base prompt of §5.1. When `context.compaction_prompt` is present, a runtime MUST use it as the compaction prompt of §13.2 step 1. An absent field means the loading runtime's own prompt.
2. A runtime MUST NOT rewrite either value. Settings migrations that repair `globalSystemPrompt` (the `{{soul.md}}` and `{{mind.md}}` backfills in `settings-migrations.ts`) do not apply to file values.
3. Rule 1 for `context.compaction_prompt` depends on the compaction prompt being recorded (section 6).

Tool sections and `dyn_*` templates are left out. Owner text that belongs to one agent goes in `instructions`, as it does now.

`base_prompt` and `context.compaction_prompt` are agent-writable through `sys_update_config` unless the owner locks them in `locked_fields`, as `instructions`, `include_base_prompt` and `bare_prompt` are. `providers` is on that tool's denied list. `sys_create_adf` does not take the new fields, as it does not take `include_base_prompt` or `bare_prompt` today, so its input schema is unchanged.

Rationale: two strings named after the spec's own terms ("base prompt" in §5.1, "compaction prompt" in §13.2) and after the existing snapshot keys (`base_prompt`, `compaction_prompt`) add no key registry. The tool section keys are Studio's catalog, which the spec does not define and which Studio renames and repairs through settings migrations (`MOVED_TOOL_PROMPT_KEYS`, `OUTDATED_TOOL_PROMPT_DEFAULTS`, the `_skills` placeholder backfill); carrying them would make that catalog part of the format. Only owner text is stored, so an agent without the fields keeps tracking its runtime's defaults and `autoApplyPromptUpdates`. Studio copies the whole default provider entry into each new agent; prompts differ on purpose. `providers` is denied to the agent because it routes requests and keys to endpoints. Prompt text gives the agent no power that `instructions`, `bare_prompt` and the `instructions` input of `loop_compact` do not already give, so the new fields follow `instructions`. Without rule 3, a received file could supply summarizer text that nothing records.

Cost: two config fields (the `adf-config.contract.json` snapshot changes); spec §5.1 and §13.2; `adf-v02.types.ts` and `adf-schema.ts`; `CreateAgentOptions`, the field list in `AdfDatabase.create` and `mergeTemplateWithOverrides` in `adf-template.ts` (it builds options from a fixed list and would drop a top-level `base_prompt`, as it drops `include_base_prompt` and `bare_prompt` today); the executor's prompt sources; the effective-runtime snapshot; a control in the agent's config panel (`AgentConfig.tsx`) and the `INSTRUCTIONS_LOCK_KEYS` lock groups in `AgentConfig.tsx` and `tui/views/inspect/settings-model.ts`; the Settings list in section 5; tests. Difficulty 7/10, about an hour of coding.

## 5. How values reach a file

Existing patterns cover both moments:

- At creation: Agent templates. A template is an `.adf` file, and `instantiateTemplateFile` (`src/main/adf/agent-templates.ts`) copies its config, `locked_fields` included, into each new agent.
- Later: an "Agent overrides" list on Settings → Prompts, built like the one on Settings → Providers (`ProviderAgentOverrides.tsx`). Adding an agent writes the current Settings value into that agent's file, only where it differs from the shipped default (`currentPromptDefaults()` in `settings-migrations.ts`).

Share and Save a copy copy the file as it is and add nothing from Settings.

The decision left to the owner is whether to accept the format change at all.

## 6. Compaction prompt recording

The compaction prompt is sent to a model and recorded nowhere in the file. §1.5 requires a runtime to record every piece of prompt text it adds to a model request. The comment in `effective-runtime.ts` that prompts are recorded "by hash (their text reaches the loop as persisted entries)" does not hold for the compaction prompt.

This is a conformance fix independent of the proposal, and it is not a format change: the runtime writes a `[Context: compaction_prompt]` row, as it already writes `[Context: status]` and `[Context: provider_context …]` rows that §13.1 does not list, and §13.1 adds the marker to its examples. It belongs in a separate change.
