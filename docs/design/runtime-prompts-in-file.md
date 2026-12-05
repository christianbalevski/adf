# Owner-customised runtime prompts in the file

**Status: proposal. Not implemented. It needs a format change, so it waits for an owner decision under AGENTS.md.**

## 1. Problem

An external evaluation tested whether a `.adf` file is a complete export of its agent: another runtime that opens the file should reproduce the agent's behaviour. It found that the prompts an owner edits in Settings → Prompts are stored outside the file, and the file keeps only their hash.

The three prompt settings are runtime-scoped keys in the runtime's `adf-settings.json` ([settings-scopes.md](settings-scopes.md) §3.2):

| Setting | Used for | Read at |
|---|---|---|
| `globalSystemPrompt` | the base prompt, first part of the system prompt | every prompt assembly (`AgentExecutor.setBasePromptSource`) |
| `toolPrompts` | conditional sections (`tool_best_practices`, `code_execution`, `_messaging`, `database`, `_serving`, `_serving_stub`, `_skills`, `_websocket`, `state_management`, `_browser`), the autonomous suffix (`_autonomous`, `_idle_reminder`) and the dynamic instruction templates (`dyn_*`) | agent start (`assembleAgent` options) |
| `compactionPrompt` | the system prompt of the compaction call | agent start |

What the file holds about them today:

| Place | Contents | Survives a move to another runtime |
|---|---|---|
| `adf_meta.adf_effective_runtime` | `prompts.base_prompt.{applied,is_default,sha256}`, `prompts.tool_prompts.{overridden,sha256}`, `prompts.compaction_prompt.{is_default,sha256}` (`src/main/runtime/effective-runtime.ts`) | No. The next runtime rewrites the key with its own values when it starts the agent (`assemble-agent.ts`, `refreshEffectiveRuntime`). |
| `adf_loop` `[Context: system_prompt]` rows | the assembled system prompt text, base prompt and sections included | As history only. Compaction and `loop_clear` delete them (§13.2); `adf_audit` keeps a compressed copy when loop audit is on. No runtime reads them back as input. |
| `adf_loop` `[Context: dynamic_instructions]` rows | rendered `dyn_*` templates | Same as above. |
| nothing | the compaction prompt text | No. It is sent as `system` of the compaction request (`agent-executor.ts`, `createMessageWithLlmCall('compaction', …)`) and stored nowhere in the file. |

When a runtime with default Settings opens the file, the agent runs with the default base prompt, default sections and default compaction prompt. The owner's edits are gone, and the only trace is a hash that the new runtime then overwrites.

The spec states this today. ADF_SPEC_v0.2.md §16 lists "Runtime settings" as not guaranteed to transfer, and §5.1 calls the base prompt and conditional sections "runtime-authored text" that `include_base_prompt` and `bare_prompt` include or omit. The file controls how much runtime text surrounds `instructions`; it does not control what that text says.

## 2. Whose prompts apply today

The loading runtime's. Three places in the code and spec agree:

- [settings-scopes.md](settings-scopes.md) §2 puts `globalSystemPrompt`, `toolPrompts` and `compactionPrompt` in the Runtime scope.
- `effective-runtime.ts` describes them as settings an agent "inherits from whichever runtime loaded it".
- ADF_SPEC_v0.2.md §16 excludes runtime settings from portability.

## 3. Options inside the current format

Each option was checked against the evaluator's test (a different runtime reproduces the behaviour) and against AGENTS.md (no new fields, keys, tables or reserved paths).

| Option | Carries the text | Another runtime applies it | Why it does not work |
|---|---|---|---|
| A. Bake into `instructions` with `include_base_prompt: false` | base and sections, as of one moment | Yes | The sections are conditional on enabled tools and config (`prompt-builder.ts`). A baked copy is wrong after the next tool or serving change. The `dyn_*` templates, the autonomous suffix and the compaction prompt have no place in `instructions`. |
| B. Bake into `instructions` with `bare_prompt: true` | same as A | Yes | As A, and it also drops the identity, loops and multimodal blocks. |
| C. Ordinary files plus `{{path}}` placeholders | yes | No | A placeholder resolves inside prompt text the runtime already uses. The runtime's base prompt comes from its Settings, so nothing in the file tells it to use the file's text instead. A runtime that reads a fixed path such as `prompts/base.md` as an override is a new reserved path: a format addition that the format contract test does not see. |
| D. A new `adf_meta` key | yes | Only if every runtime learns the key | `adf_meta` keys are a registry in ADF_SPEC_v0.2.md §3.3. A key that changes prompt assembly is a format field. |
| E. Full text in `adf_effective_runtime` instead of hashes | yes | No | The key is a record the loading runtime rewrites at start. It records; it does not configure. The first start on the new runtime replaces it. |
| F. Read the last `[Context: system_prompt]` row back | rendered text only | No | It is output, not source: sections already resolved for one tool set, `{{mind.md}}` already expanded, deleted by compaction. Reading transcript rows as configuration is a new rule. |

None of A to F lets another runtime reproduce the prompts without either losing behaviour (A, B) or adding a behavioural contract to the format (C, D, F). E and F do not reproduce anything.

## 4. Proposed format change

Add one optional top-level config field, following the shape of `providers` (§5.16):

```jsonc
{
  "prompts": {
    "base": "…",                       // replaces globalSystemPrompt
    "tools": { "_messaging": "…" },    // replaces the named toolPrompts keys only
    "compaction": "…"                  // replaces compactionPrompt
  }
}
```

Rules:

1. A runtime MUST use each value present in `prompts` in place of its own setting of the same name. A key that is absent inherits the loading runtime's setting.
2. `tools` is partial: it replaces only the keys it names. An empty string removes that section, as a blank section in Settings does today (`assemblePrompt` skips blank text).
3. `include_base_prompt` and `bare_prompt` keep their meaning. `prompts.base` changes what the base prompt says, not whether it is included.
4. The runtime records the applied text through the existing rules: the system prompt and dynamic instructions in `adf_loop` (§1.5). The compaction prompt is recorded the same way (see §6).
5. `prompts` is covered by `locked_fields` like any other path.
6. `adf_effective_runtime.prompts` gains `source: 'agent' | 'app'` per prompt, as `provider.source` does today.

Precedence: the file's copy wins for every key it carries; the runtime fills the rest. This is the rule `providers` already follows: in `resolveEffectiveProviderConfig` (`provider-factory.ts`) the agent's own provider copy wins for every field it carries, and only a missing key comes from the runtime. It differs from MCP server registrations, where the runtime's registration pins the executable for security. Prompt text gives no comparable reason for the runtime to win: the file can already put any text in `instructions`.

Rationale: a single field keyed like the Settings page keeps one name per concept and needs no new table. Only owner overrides are stored. Defaults keep tracking the runtime that runs the agent, so tool guidance stays matched to that runtime's tools, as `autoApplyPromptUpdates` intends.

Cost: one config field (contract snapshot `adf-config.contract.json` changes), a spec section, `adf-v02.types.ts` and `adf-schema.ts`, the executor's prompt sources, the effective-runtime snapshot, a control in the agent's config panel, and tests. Difficulty 6/10, about 40 minutes of coding.

## 5. Open question for the owner

When does an owner's Settings edit reach a file? The code gives no answer, and each choice changes Settings behaviour:

- **At creation**, as Studio copies the default provider into each new agent. Later Settings edits stop reaching existing agents, which contradicts "running agents use it next turn" (SET-06 in [daemon-backend-user-testing.md](daemon-backend-user-testing.md)).
- **At every start.** The receiving runtime would overwrite the sender's prompts with its own on first start, which defeats the purpose.
- **By an explicit action** per agent ("Copy Settings prompts into this agent") and in Share / Save a copy. Settings keeps its current meaning; the owner decides which agents carry their own prompts.

The third keeps both behaviours intact and is the one this note recommends, pending that decision.

## 6. Separate gap found during this investigation

The compaction prompt is sent to a model and recorded nowhere in the file. ADF_SPEC_v0.2.md §1.5 says a runtime MUST record every piece of prompt text it adds to a model request. The comment in `effective-runtime.ts` ("prompts by hash (their text reaches the loop as persisted entries)") is not true for the compaction prompt. This can be fixed without a format change, by recording the compaction prompt text where §1.5 already puts prompt text, and is independent of the proposal above.
