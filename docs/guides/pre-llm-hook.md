---
type: guide
description: Transform a normal conversational provider request with a workspace lambda
see_also: [code-execution.md, authorized-code.md, inner-loops.md]
---

# Pre-LLM request hooks

`pre_llm_hook` optionally runs a workspace lambda immediately before each **normal conversational** provider request. It can rewrite the request-local system prompt, messages, provider-facing tool definitions, and model request options.

[Triggers](triggers.md) react to events and start turns. Hooks run during a turn. The pre-LLM hook transforms the request before it is sent to the provider.

Use it for transformations such as adding a policy reminder, presenting fewer tools, changing a provider option, or running a fast RAG lambda with the existing `adf.*` capabilities. A hook cannot grant capabilities.

## Configuration

```json
{
  "pre_llm_hook": {
    "source": "lib/request-policy.ts:transform",
    "scope": "all",
    "timeout_ms": 5000
  }
}
```

- `source` is a workspace `.js` or `.ts` lambda path, optionally followed by `:functionName`; omitted function name means `main`.
- `scope` is `all` (default: main and every current/future inner loop), `main`, or `loops`.
- `loops` is required only for `scope: "loops"`; it is a unique list of 1 to 64 named **inner** loops. It cannot contain `main`.
- `include_main` is optional and valid only with `scope: "loops"`; when true, the hook also runs for Main.
- `timeout_ms` is optional: an integer from 1000 to 300000. It is also capped by `limits.execution_timeout_ms`, which applies when `timeout_ms` is omitted.

Target named inner loops without requiring that they already exist:

```json
{
  "pre_llm_hook": {
    "source": "lib/request-policy.ts:transform",
    "scope": "loops",
    "loops": ["researcher", "reviewer"]
  }
}
```

In Studio, the hook is configured in the **Hooks** section of the agent config. Targets are shown as rows: a new hook starts with **Main**, and **+ Add target** adds a declared or future inner-loop name. The **All loops (including future loops)** option cannot be combined with specific target rows and is stored as `scope: "all"`. Main plus named loops is stored as `scope: "loops"`, `include_main: true`, and a `loops` array.

The hook does not require the `sys_lambda` tool and does not make it available to the model. Hook code may call `adf.sys_lambda` only when the `code_execution.sys_lambda` gate and the normal source-authorization rules allow it.

## Contract

The lambda receives one JSON-safe object:

```ts
async function transform({ request, loop }) {
  // loop.name is "main" or the current inner-loop name
  return {
    system: request.system,
    messages: request.messages,
    tools: request.tools,
    options: request.options,
  }
}
```

`request.options` may contain:

- `maxTokens`, `temperature`, `topP`, `thinkingBudget`
- `reasoning`
- `dynamicInstructions`
- `providerParams`

The lambda must return a complete replacement `request` object, without the outer `{ request, loop }` object. Returned values must be JSON, use valid conversational message/tool shapes, and preserve valid tool-use/tool-result pairing.

Example: present two existing tool schemas on conversational calls.

```ts
export function transform({ request }) {
  return {
    ...request,
    tools: request.tools.filter((tool) =>
      tool.name === 'fs_read' || tool.name === 'fs_write'
    ),
  }
}
```

### Fast RAG with an existing lambda

A hook can call an existing retrieval lambda and return its enriched messages
with the rest of the original request unchanged. This is a normal `adf.*` call:
the nested `sys_lambda` follows its own file authorization and execution gates.
For example, `lib/fast-rag.ts:enrichMessages` can retrieve from an approved
index and return `{ messages: LLMMessage[] }`.

```ts
export async function transform({ request, loop }) {
  const enrichment = await adf.sys_lambda({
    source: 'lib/fast-rag.ts:enrichMessages',
    args: {
      messages: request.messages,
      loop: loop.name,
    },
  })

  return {
    ...request,
    messages: enrichment.messages,
  }
}
```

The retrieval lambda must return valid conversational messages. The hook still
returns the full replacement request. If retrieval fails, the model call fails
and the original request is not sent. Hook workers are
fresh request-scoped sandbox workers, so do not rely on module/global state
persisting between tool rounds.

## Boundaries and failures

- The hook runs after context repair and immediately before each normal conversational call, including later calls after tool results.
- It does **not** run for `adf.model_invoke()` or automatic history compaction. Calling `adf.model_invoke()` inside a hook uses that direct path and does not recurse.
- Abort signal and streaming callbacks stay runtime-owned; a hook cannot replace them.
- Each hook invocation runs in a fresh, isolated worker and is destroyed on completion, failure, or abort. Cancellation terminates the worker. Hooks do not share workers with other callers, because termination cancels every execution in a worker.
- A malformed result, missing source, execution error, timeout, or cancellation fails the current call. The original request is not sent. Hook failures are recorded as a local structural `[Turn error]` in the loop and do not enter provider-auth, transient-provider, image, or tool-mismatch recovery. When the established bounded structural recovery is enabled, a later retry reruns the hook; retry notices are labeled `Turn error`, not as provider failures. An already-dispatched host-side `adf.*` RPC cannot be retracted by abort; worker termination prevents the sandbox continuation and late writes, but the host handler may finish independently.
- Hook code gets a private `adf.*` RPC bridge with the same live loop-specific restrictions, HIL rules, and source-file authorization semantics as other lambdas. Its nested `sys_lambda` backend is hook-local and independently gated by `code_execution.sys_lambda`; ordinary shared tool registration is unchanged. Inner-loop hooks use their loop's attenuated handler.
- Changing `request.tools` changes only what the provider is shown. Actual tool execution still uses the loop's original enabled-tool snapshot, validation, HIL, and file/protection checks. A hook cannot grant a tool or bypass authorization.

See [code execution](code-execution.md) and [authorized code](authorized-code.md) for lambda capabilities and file authorization.
