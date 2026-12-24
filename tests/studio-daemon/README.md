# Studio against a real daemon

These tests drive Studio's main process (`src/main/backend/daemon-mode`, imported from source) against the built daemon bundle in a fenced child process, with a fake `electron` and a scripted model. They cover what neither side's own tests see: the renderer's calls and the pushes it gets for whole flows (open, chat, rename, settings, sign-in, a queued message, …), on a local daemon and on one that looks like another computer; a daemon that is killed or drops its stream; and two daemons at once.

## Running

```
npx electron-vite build      # the suite runs out/main/daemon.js
ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe node_modules/vitest/vitest.mjs run tests/studio-daemon --testTimeout=240000 --hookTimeout=120000
```

`npm test` runs it too, under plain Node. CI leaves it out of the full suite (`STUDIO_DAEMON_EXCLUDE=1`, `vitest.config.ts`) and runs it in the `studio-daemon` job on Windows, Linux and macOS.

Without `out/main/daemon.js` the tests that need it are skipped; a bundle older than the newest file under `src/main` fails (`daemon.test.ts`). Changes under `src/main/backend/daemon-mode` need no rebuild to take effect, changes to the daemon do.

| Variable | Effect |
|---|---|
| `STUDIO_DAEMON_REQUIRE_BUNDLE=1` | A missing bundle is a failure |
| `STUDIO_DAEMON_SLICE_BOUND_MS=600` | A wider bound (default 300) for a streamed text slice to arrive, for a loaded machine |
| `STUDIO_DAEMON_LOG_DIR=<dir>` | Keeps each run's daemon log (an absolute directory inside the OS temp directory or `RUNNER_TEMP`) |
| `STUDIO_DAEMON_REMOTE_STREAM_DELAY_MS` | Delays the event stream through the remote variant's proxy |

## Tests

| File | What |
|---|---|
| `scenarios/core.ts` (run by `daemon.test.ts`), `<domain>/scenarios.ts` | Scenarios: one renderer call sequence each, run on a local and on a remote daemon |
| `credentials/handlers.test.ts` | Provider test, credential lists, envelopes, claiming |
| `kill-race.test.ts` | Opening or starting an agent while the Kill runs |
| `daemon-reconnect.test.ts` | The daemon killed under a connected Studio and restarted; a dropped stream; a stream that loses frames |
| `daemon-respawn.test.ts` | The daemon Studio started is killed: Studio starts it again and re-holds the open file |
| `multi/multi.test.ts` | This computer and a saved connection at once (docs/design/multi-runtime.md §9.1) |
| `harness.test.ts`, `fence-write-safety.test.ts`, `state-dump.test.ts` | The harness itself; no bundle needed |

## Adding a scenario

Write a `Scenario` in `<domain>/scenarios.ts` and run it with `scenarioTests('<domain>', SCENARIOS)`:

- `run(ctx)` makes the renderer's calls. Assert each answer that matters where it is made. `ctx.refused` is a call that must be refused. `ctx.remote` says which daemon the run is on: assert what differs. Wait with `ctx.waitForPush` for every push the flow produces, and set `quietMs`.
- `check(run)` asserts what the run left: `agentEvents` and `backgroundEvents` (the events in order), `pushed`, `storedChat`, `storedFiles`, `storedConfig`, `rows` (`harness/checks.ts`).
- `warnings`, `shows` and `held` declare the warnings agents log, the dialogs and pages Studio opens, and the agents still running at the end; `repeats` the channels on which an equal push may come again (`check` then asserts the list).
- `reveals` declares where a secret is shown on purpose (the place and the value), `paths` where another computer's folder is, `secrets` what the scenario's own servers issue.

Assert the behaviour the scenario exists for, with `toMatchObject`, so that a new field breaks nothing. The exception is an answer a secret could leak through (the keystore list): compare that exactly. `expectCleanRun` runs after every scenario and fails on anything undeclared: a refused call, an error event, a repeated event or push, Studio's own config save pushed back to it, an agent file still held, a warning or error in an agent's log, a dialog, an opened page, a runtime tag, an invalid attestation signature, and leftover files.

`harness/rules.ts` runs in every `runScenario`, on every backend. It knows no scenario; it compares what Studio showed with what the model sent and the agents stored:

- **Secrets.** Every key, credential, password and token of the run, in any encoding, appears in no answer, push, native call, model request, agent table, log or other file.
- **Saves.** The stored settings, configs and keystores are read before and after each save (`harness/saves.ts`): what was sent is stored, everything else is unchanged, a refused save changes nothing. A new channel that saves goes into the table there.
- **Content.** Tool names, inputs, results, reply text, usage, approvals, agent names, handles and ids equal the scripted model's reply and the stored rows of that agent.
- **Folders.** Nothing a remote daemon answers, pushes or is sent names a folder of this computer, and none of its folders goes into this computer's own settings or native calls.

A machine that needs setting up before the backend boots (a loopback server whose port the child's fence must allow) wraps the backend with the `backend` option, as `mcp/mcp.test.ts` does.

### Recordings

There are none. Use one (`toMatchFileSnapshot`) only where the exact form is the contract, for example a wire format, and record that part alone, never a whole run: a recording of a whole run fails on every added field and nobody reads its diff.

## Isolation

Every run gets its own root for user data, leases, temp, home and app data; inherited `ADF_*` variables are removed. A run fails when:

- `harness/fence.cjs` refused something, in this process, a worker or a child: a write or a native SQLite open outside the run's directories, an unfenced shell or non-Node executable, a podman or wsl spawn, a connection to a port that is not the run's own, to port 7385 or to a non-loopback host, a multicast join;
- `@napi-rs/keyring` was loaded;
- a real per-user file changed (settings, daemon token and pid files, the lease registry, `~/.adf`, Claude or Codex credentials). The heartbeat of an unrelated live ADF process may advance the mtime of its own lease record, nothing else;
- the backend pushed or called the model after the scenario said it was done (`quietMs`);
- a streamed text slice arrived late or batched with another;
- a file watcher or other handle is still open after shutdown;
- code under test used an `electron` member the fake lacks.

A fenced directory outside the run root comes from `env.createIsolatedDirectory`. The run root is deleted only when it holds no symlink or junction.

`runScenario(s, backend, { tolerant: true })`, for tests that kill or cut the daemon, lets a rejected call resolve to `undefined` and skips the quiet window and the streaming check. The fences, the real-state check and the leak check still apply.

## Backends

**`daemonBackend()`** (`harness/daemon-backend.ts`) runs the real switch to local mode (`src/main/backend/handover.ts`), starts the bundle under Electron-as-Node with the fence preloaded and `ADF_TEST_SEAMS=1`, `ADF_COMPUTE=fake`, a test keychain file and its own port, and registers Studio's daemon-mode handlers into the fake `electron`. The run fails when the daemon did not log that it uses the fake compute service.

The real `PodmanService` is never constructed and the daemon is never stopped gracefully (`POST /daemon/shutdown`, `adf daemon stop`): both reach `PodmanService.stopAll`, which stops every `adf-*` container on the machine. `shutdown()` runs Studio's quit path and then kills the child's process tree.

**`daemonBackend({ remote: true })`** runs Studio in `mode: 'remote'` with the real remote connector. A loopback proxy forwards a public Host name and `X-Forwarded-For`, so the daemon treats no request as local; a local proof that reaches it is a leak. Paths Studio asks for with its daemon-side picker come from the scenario's dialog script. The OAuth relay listens on its own loopback address (`harness/relay-host.ts`).

**`multiDaemonBackend()`** (`harness/multi-daemon-backend.ts`) runs Studio in local mode with two daemons: the run's own, and `remote:host-1` with its own root, ports and keychain file, reached through such a proxy as a saved connection pinned to its fingerprint. Its options and the ways to make the remote fail (`stopRemote`, `killRemote`, `replaceRemoteWithImpostor`, `revokeDevice`, …) are documented in the file.

The state in `run.state` is read once the scenario is done and before shutdown, after the token usage file is written and the lease registry has settled.
