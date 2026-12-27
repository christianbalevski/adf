# Lifecycle Assembly Contract

ADF has one canonical agent assembly path. The daemon and lightweight headless callers select an explicit capability profile and receive an assembled-agent handle. ADF Studio assembles no agents; it is a client of the daemon.

This contract keeps lifecycle behavior consistent. Differences between hosts are declared in the profiles.

## Construction and Dispatch

Production code constructs `AgentExecutor` in two files. `assemble-agent.ts` constructs the executor of the main loop. `loop-pool.ts` constructs one executor per inner loop (side loop); only the assembler creates a loop pool. `tests/lifecycle/architecture-fence.test.ts` fails if any other production file constructs an executor.

Hosts submit work only through the assembled handle:

```ts
dispatch(
  dispatch: AdfEventDispatch | AdfBatchDispatch,
  options?: DispatchOptions,
): Promise<void>
```

The argument is always a dispatch object; a bare message is not accepted. `dispatchTo(loop, dispatch, options?)` submits the dispatch to a named loop. Hosts must not call `executeTurn()` directly.

Dispatch is accepted only while the handle is `running`. Calls made while `created` or `starting` reject and are not queued; the assembler performs startup work in an explicit once-only startup sequence. Calls also reject after stopping begins.

## Profiles Are Exhaustive Data

Capabilities and profiles are defined as data in one module. `AGENT_CAPABILITIES` defines the complete capability union, and every entry in `AGENT_PROFILES` satisfies `Record<AgentCapability, boolean>`. Adding a capability therefore fails typechecking until every profile sets a value for it.

The profiles are:

- `daemon`
- `headlessLive`
- `benchmark`

Profiles enumerate observable subsystems such as timers, code and system scope, compute, MCP and MCP-management tools, adapters, npm tools, shell support, stream bindings, umbilical taps, and mesh/WebSocket integration. `headlessLive` enables timers; `benchmark` disables them explicitly when polling would distort measurements.

The runtime fallback (`RuntimeService.createAgent`) is a compatibility adapter. It delegates to the same `headlessLive` assembler that direct headless callers use and adds no profile. Its tests check that the delegation is equivalent.

## Handle and Host Attachment

An assembled handle owns stable executor, session, workspace, registry, evaluator, and manager references. `attachHost()` atomically replaces the single owning host attachment and returns an idempotent detach token. Telemetry observers are independent subscriptions and do not compete for host ownership.

Host attachment is framework-neutral: it contains no Electron window or daemon socket types. In the daemon, `RuntimeService` attaches itself as the host when it registers a loaded agent. Clients such as Studio connect and disconnect without touching the attachment, so in-flight turns and human-in-the-loop state are not disturbed.

`setWorkspaceOwnership()` moves workspace-close ownership between the handle and an open document. By default the handle closes the workspace when it is disposed. While a client holds the agent's file open as a document, the document owns the workspace: it stays open when the agent stops and closes when the last holder releases the document. If the agent still runs at that point, ownership returns to the handle.

Lifecycle states are `created`, `starting`, `running`, `stopping`, `stopped`, and `disposed`. `start()`, `stop()`, and `disposeAsync()` are idempotent and concurrency-safe; callers share an active lifecycle promise. A stopped or disposed handle cannot restart.

Synchronous `dispose()` is exposed only by sync-safe headless and benchmark types. Conditional types omit it from profiles with asynchronous teardown, and a runtime invariant rejects any supposedly sync-safe profile that enables MCP, adapters, taps, or another asynchronous teardown subsystem.

## Shutdown Modes

There are three stop modes (`AgentStopMode`). `DEFAULT_STOP_GRACE_MS` is `5_000` and is defined beside the type.

- `graceful` (the default) disables timer and trigger intake first, waits for tracked dispatches, and aborts remaining work at the grace deadline.
- `immediate` aborts without the wait. The owner's stop (`POST /agents/:id/stop`), daemon shutdown and the emergency stop (`POST /runtime/emergency-stop`) use it.
- `owner-off` aborts without the wait. It is used when the agent's state is set to `off`.

Cleanup runs in reverse startup order and continues after individual teardown errors. `disposeAsync()` is the canonical teardown for full profiles.

## Startup, Recovery, and Characterization

Core startup failures reject and roll back acquired resources. Optional MCP, adapter, and compute failures retain their degrade-and-log behavior. Configured `on_startup` targets and the default active-state startup turn each execute at most once; the suppression of both when a user message is pending is explicit (`dispatchStartup({ hasUserMessage: true })`).

Checkpoint recovery is a permanent conformance requirement. Every construction profile must pass seeded stale-checkpoint recovery, and CI must retain a child-process crash and reopen test.

Characterization differences are recorded in a ledger and must terminate as either `fixed` or `declaredByProfile`. The completed migration ledger is closed with **6 findings: 4 `fixed`, 2 `declaredByProfile`, and 0 `pending`** (`src/main/runtime/lifecycle-characterization.ts`). Three further `fixed` findings were removed with Studio's own profiles. The production status type has no `pending` member, and a CI assertion verifies those terminal counts. A new pending finding therefore fails typechecking, and a changed count fails the test.

## Ownership Bridge Removal

The migration used a temporary ownership bridge so legacy Studio aliases could reference assembled resources without owning them. Conformance fakes that count disposals check the rule that applied to it and still applies: teardown through competing entry points, including repeated and concurrent calls, disposes every shared resource exactly once.

The bridge has been removed. The architecture test (`tests/lifecycle/architecture-fence.test.ts`) scans production source and fails if its named identifiers or raw-adoption helper return. The same test enforces the two permitted `AgentExecutor` construction files and the single evaluator-to-`dispatch()` wiring path.

## Conformance Matrix

The lifecycle matrix covers three profiles: `daemon`, `headlessLive`, and `benchmark` where capability differences matter. The assembler tests are in `tests/lifecycle`; the daemon path through `RuntimeService` and the builder is covered by the `tests/runtime-service*.test.ts` and `tests/daemon-*.test.ts` files.

The suite in `tests/lifecycle` verifies startup once-semantics, dispatch refusal outside `running`, exact-once disposal, partial-start rollback, host replacement and idempotent detach, transfer of workspace-close ownership between the handle and an open document, graceful and immediate stop, crash checkpoint recovery, the closed ledger, and which profiles expose synchronous `dispose()`.
