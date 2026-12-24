# Parity harness

The harness runs one renderer-side call sequence (a scenario) against Studio main on the built ADF daemon and records what the renderer would see. The recording against a local daemon is the committed baseline. The same scenario then runs against a remote daemon, and what differs from the local run is committed too, so a change in either shows in review.

## Running

```
ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe node_modules/vitest/vitest.mjs run tests/studio-daemon
STUDIO_DAEMON_RUNS=10 … run tests/studio-daemon        # every scenario 10 times; all runs MUST be identical
… run tests/studio-daemon -u                    # refresh recordings/ after reviewing the diff
STUDIO_DAEMON_SLICE_BOUND_MS=600 … run tests/studio-daemon   # a wider streaming bound on a loaded machine
```

The scenario suites need the built daemon bundle: `npx electron-vite build` first. Without `out/main/daemon.js` they are skipped, and the test report says so; `STUDIO_DAEMON_REQUIRE_BUNDLE=1` makes a missing bundle a failure. A bundle older than the newest file under `src/main` always fails (`daemon.test.ts`). The harness's own tests (`harness.test.ts`, `fence-write-safety.test.ts`, `fixture-date.test.ts`, `golden-form.test.ts`, `normalize-*.test.ts`, `reconnect-menus.test.ts`) run without the bundle.

`npm test` also runs it, under plain Node. CI leaves it out of the full suite (`STUDIO_DAEMON_EXCLUDE=1`, `vitest.config.ts`) and runs it in its own job, `studio-daemon`, on Windows, Linux and macOS under Electron-as-Node.

Two more variables: `STUDIO_DAEMON_LOG_DIR=<dir>` keeps a copy of each run's daemon log (an absolute directory inside the OS temp directory or `RUNNER_TEMP`); `STUDIO_DAEMON_REMOTE_STREAM_DELAY_MS` delays the event stream through the remote variant's proxy.

## Files

| File | Role |
|---|---|
| `harness/scenario.ts` | `Scenario`, `runScenario`, `streamingReport` |
| `harness/scenario-tests.ts` | `scenarioTests()`: the local and the remote check of every scenario of a domain |
| `harness/backend.ts` | `Backend` / `BootedBackend`, module stubs, resources of a run |
| `harness/env.ts` | One isolated machine per run: directories, env, fingerprints, link-safe delete |
| `harness/fence.cjs` | Spawn and network fence, in process or as `-r fence.cjs` |
| `harness/fake-compute.ts` | `FakePodmanService`: a machine without Podman |
| `harness/electron-fake.ts` | Strict `electron` stand-in: captured `ipcMain`, recorded pushes and native calls |
| `harness/mock-llm.ts` | Scripted OpenAI-compatible model on loopback |
| `harness/fixtures.ts`, `identity.fixture.json` | Fixture agents, base settings, fixed owner/runtime identity |
| `harness/state-dump.ts` | `.adf` table dump, user-data JSON, file listing |
| `harness/recording.ts`, `format.ts` | Recording shape, per-agent timelines, text rendering, line diff |
| `harness/normalize.ts` | Every normalization rule, each with what it hides |
| `harness/signatures.ts` | Verifies the attestations in a recording (rule R10) |
| `harness/usage-flush.ts`, `lease-settle.ts` | What the state dump waits for: the token usage file, the lease registry |
| `harness/daemon-backend.ts` | `daemonBackend()`: the built daemon in a fenced child process, Studio's daemon-mode handlers in this process; `switchToLocalMode()` |
| `harness/relay-host.ts` | The loopback address of the remote variant's OAuth relay |
| `harness/multi-daemon-backend.ts` | `multiDaemonBackend()`: Studio in local mode with This computer and one saved connection, each a built daemon in its own fenced child process |
| `multi/multi.test.ts` | Two-runtime scenarios (docs/design/multi-runtime.md §9.1) |
| `scenarios/core.ts` | open, start, chat turn with a tool call; run by `daemon.test.ts` |
| `<domain>/scenarios.ts`, `<domain>.test.ts` | The scenarios of one domain (documents, mesh, settings, …) and the test that runs them |
| `recordings/<name>.local.txt` | The baseline: the run against the local daemon (golden form, the G rules of `normalize.ts`) |
| `recordings/<name>.remote.diff` | Line diff from the local run to the remote run |
| `mcp/agent-oauth.test.ts` | MCP sign-in from an agent's loop: its recording, and its outcome without the fake server's gates |
| `w1-d/handlers.test.ts` | Credential, envelope and claim handlers, with assertions instead of a recording |
| `kill-race.test.ts` | Opening or starting an agent while the Kill runs, local and remote; no recording |
| `daemon-reconnect.test.ts` | Daemon killed under a connected Studio, restarted: not-connected state, reconnect, resync; a dropped stream; a stream that loses frames |
| `daemon-respawn.test.ts` | The daemon Studio started is killed: exit notice, Studio starts it again (`revivable`: its own connector, `DaemonProcessController.ensure` on the bundle, fenced), re-holds the open file, starts the agents again |

## What a recording contains

- Steps: each invoke with its arguments, its result and the push watermark when it started and when it resolved. `[pushes 0→17]` means the invoke resolved after 17 pushes, i.e. after its whole turn.
- Timelines: per agent, every push across channels in send order, interleaved with step start (`> n`) and resolve (`< n`) markers. App-level pushes (approvals, templates, …) appear in every agent's timeline, marked `[app]`; FILE_RENAMED appears in the timelines of both files.
- Pushes per channel, in order.
- Local calls: dialogs, shell, notifications, application menu, tray, badge, recent documents.
- LLM requests: model, stream flag, tool names, system prompt, messages.
- State once the scenario is done, before shutdown: file listing of the run root, every top-level JSON file in user data, and a table dump of every fixture `.adf`.

Two kinds of push are exceptions (`recording.ts`). The coalesced refetch hint WORKSPACE_DATA_CHANGED (one per scope per 250 ms, on a trailing timer in the daemon) is rule R23: how many arrive and where they land depend on how far apart the writes were. A recording keeps the distinct scopes signalled, and leaves the hints out of timelines and watermarks. A hint after the scenario is done is not a quiet-window failure. When every APPROVALS_CHANGED snapshot of a run holds only finished notices, the snapshots are kept in order within their channel, but not their place among the other pushes.

Push times are recorded as well, but they are used only by the streaming assertions and never written to a recording.

## Isolation and fences

Every run gets its own root for user data, leases, temp, home and app data. Inherited `ADF_*` variables are removed. `ADF_KEYCHAIN=0` and `ADF_SECRET_STORE=file` are set, and `ADF_MACHINE_ID` is a random id per run (lease records never wait on reg.exe or ioreg). A run fails when:

- `fence.cjs` refused something, in this process, a worker or a child process: a filesystem mutation outside fresh isolated directories, a native SQLite open/statement/backup outside them, an unfenced shell or non-Node executable, a podman or wsl spawn, a TCP or UDP connection to a port other than the run's own loopback ports, port 7385, a non-loopback host, or a multicast join;
- `@napi-rs/keyring` was loaded;
- a real per-user file changed: settings, backend selection, daemon token and pid files, the lease registry, `~/.adf`, Claude or Codex credentials. The only allowed ambient change is the existing compute-users heartbeat: an unchanged `hosts/<pid>.json` record belonging to an unrelated process alive before and after the run may advance its mtime. Its bytes, inode, permissions, owner and size must stay identical, and its link count must remain exactly one. New/deleted records, dead PIDs, content changes and every other fingerprint change still fail. A test-origin heartbeat is blocked and logged, even when its exception is caught;
- the backend pushed or called the model after the scenario said it was done (`quietMs`);
- a streamed text slice did not arrive as its own `text_delta_batch` within 300 ms;
- a file watcher or other handle opened during the run is still open after shutdown;
- code under test used an `electron` member the fake lacks.

A child process spawned with its own `env` object (a "clean env" child) gets the fence variables and `NODE_OPTIONS=--require fence.cjs` added to that env, so it is fenced too. A fenced child also refuses to load `@napi-rs/keyring`. The filesystem fence covers sync, callback, promises, streams and file descriptors; resolves symlink aliases; and patches the shared SQLite native addon so cached constructors and prepared statements are protected. Only the bundled sqlite-vec extension is allowed. Other SQL file escapes (`ATTACH`, `VACUUM INTO`, `load_extension`) are refused. Harness control directories are allocated through `env.createIsolatedDirectory`, which exposes only fresh directories rather than allowing arbitrary existing paths. On Windows a named pipe is allowed only when it is the lease endpoint of a record in the run's own lease registry (`<root>/leases/{hosts,clients}`).

Tolerant runs (`runScenario(s, backend, { tolerant: true })`) record a rejected invoke, a push that never comes (`wait-timeout` step) and the quiet-window and streaming problems (a `## problems` section) instead of throwing. The streaming check is recorded as its category and slice counts only, never timing. The fences, the real-state check and leaks still throw. The remote runs of `scenarioTests` are tolerant, so a call remote mode refuses is part of the committed difference; so are tests that assert an outcome instead of a recording.

The real `PodmanService` is never constructed. A graceful shutdown of the real one stops every running `adf-*` container on the machine.

The run root is deleted only when it contains no symlink or junction.

## Adding a scenario

Write a `Scenario` in `tests/studio-daemon/<domain>/scenarios.ts`. Wait explicitly (`ctx.waitForPush`) for every push the flow produces. Set `quietMs`. Run it with `scenarioTests('<domain>', SCENARIOS)` in `<domain>.test.ts`, which gives it two checks:

- local: Studio on the local daemon, the same in every one of the `STUDIO_DAEMON_RUNS` runs and equal to `recordings/<name>.local.txt`;
- remote: Studio in remote mode on the same daemon behind a proxy; the line diff from the local run equals `recordings/<name>.remote.diff`.

A new scenario writes both files on its first run (on CI a missing recording fails). Read them before committing: the local one is the expected behaviour, the diff is everything remote mode does differently. A scenario name is unique across domains, because it names the recording. When the machine needs setting up before the backend boots (a loopback server whose port the child's fence must allow), wrap the backend with the `backend` option, as `mcp/mcp.test.ts` does.

If a value varies between two correct runs, add a rule to `normalize.ts` scoped as narrowly as possible, with a comment saying what it hides.

## Daemon backend

The runs use the built daemon bundle in a child process, because that is what Studio ships and runs. `daemonBackend({ entry: 'source' })` runs `src/main/daemon/index.ts` through tsx in the child instead; it is a development loop only. `daemonBackend()` (`harness/daemon-backend.ts`):

1. Picks a free port P and calls `env.allowPort(P)`.
2. `switchToLocalMode()` runs the real switch to local mode (`src/main/backend/handover.ts`, design §4.3, §5.3, §11) before Studio first attaches: the client keys MOVE from `adf-settings.json` into `studio-client-settings.json`, and the owner phrase plus the `studio-runtime:<scope>` entry are written to a plaintext test keychain file (`ADF_TEST_KEYCHAIN_FILE`), so the daemon adopts the fixture's runtime identity. It leaves its marker, `studio-handover.json`.
3. Writes a sandbox standard-library manifest that says the packages are installed, and removes it once the daemon logged that it read it (module stubs do not reach the child; its real service would `npm install`).
4. Spawns `node_modules/electron/dist/electron.exe` with `ELECTRON_RUN_AS_NODE=1`, `--require <abs>/tests/studio-daemon/harness/fence.cjs` and `out/main/daemon.js`. The child inherits the run's environment (fence variables, `NODE_OPTIONS=--require "<fence>"`), plus `ADF_DAEMON_SETTINGS=<userData>/adf-settings.json`, `ADF_DAEMON_PORT`, `ADF_DAEMON_PIDFILE`, a per-run `ADF_DAEMON_TOKEN`, `ADF_TEST_SEAMS=1` with `ADF_COMPUTE=fake`, and the test keychain file; `ADF_KEYCHAIN` and `ADF_SECRET_STORE` are removed for the child only, so the test keychain file is the daemon's keychain, and the fence refuses the real keychain addon in the child. The pid file, the daemon log and the keychain file live in a separately allocated, write-fenced temp directory outside the run root. These variables are passed only to the spawn, never set on `process.env`.
5. `ADF_COMPUTE=fake` with `ADF_TEST_SEAMS=1` is a product test seam: the daemon uses a fake compute service instead of `PodmanService`.
6. Checks the child logged `[Compute] ADF_COMPUTE=fake` (else it is killed and the run fails), then registers `registerDaemonModeHandlers` into the same `FakeElectron`, pointed at `http://127.0.0.1:P`. A failure anywhere after the spawn kills the child (`finally`); a process-exit hook kills any child still alive.
7. `shutdown()` runs Studio's daemon-mode quit path (session end), then stops the daemon with `taskkill /T /F /PID <pid>` on Windows (a process-group SIGKILL elsewhere). Never `POST /daemon/shutdown`, `adf daemon stop` or another graceful stop. `killDaemon()` and `restartDaemon()` do the same mid-run (daemon-reconnect.test.ts).
8. `normalization()` names the daemon's port (`DAEMON_PORT`), pid and scratch root, and its port-named local-proof file.
9. Violations from the child and its descendants land in `<root>/violations.log`, which `env.assertRealStateUntouched()` already reads.

### Remote variant

`daemonBackend({ remote: true })` runs Studio in `mode: 'remote'` with the real remote connector (`remoteDaemonConnector`), on the same daemon behind a loopback proxy that acts as another machine: it forwards a public Host name (allowed by `ADF_DAEMON_ALLOWED_HOSTS`) and `X-Forwarded-For`, so the daemon treats no request as local, and it records any local proof as a leak. A path Studio asks for with its daemon-side picker is answered from the scenario's dialog script. The OAuth relay listens on its own loopback address (`harness/relay-host.ts`).

### State and shutdown

`runScenario` dumps the persisted state once the scenario is done and BEFORE shutdown (`state`, compared), and again after shutdown (`stateAfterShutdown`, raw only). Before the first dump it waits until the token usage file is written and the lease registry has settled. `stateAfterShutdown` is not compared, because the harness kills the daemon instead of stopping it: what is left is not what a real quit leaves. The pushes sent during shutdown are part of the recording.

### Reconnect

`daemon-reconnect.test.ts` kills the daemon child under a connected Studio: the Help menu shows the connection problem and "Reconnect to the ADF Daemon", one dialog says so, and a call fails with "Cannot reach daemon". A restarted daemon (a new epoch) is reconnected to by itself; the client stream reports `stream.gap`, the pushes include the resync set (tracked directories, the approvals snapshot), and FILE_GET_CURRENT still names the open file. A second test drops the client stream in the middle of a streamed turn: the resume is exact, the chat message's turn settles, and the chat and the written file end as they would have. A third test makes the stream lose frames mid-turn (a tool call over the frame limit): the focused session gets `stream.gap`, the resync set arrives (`DOC_AGENT_CONFIG_CHANGED`, tracked directories, approvals), and `chat_updated` replaces the chat with the daemon's once the turn settles. tests/backend/daemon-mode-bridge.test.ts covers the same resync, and the running-agent batch, against a scripted daemon.

## Multi-daemon backend

`multiDaemonBackend()` (`harness/multi-daemon-backend.ts`, docs/design/multi-runtime.md §9.1) runs Studio in local mode with two runtimes, each the built daemon bundle in its own fenced child process:

- `local` is the run's daemon, as in `daemonBackend()`: the run's user data, the master token, the local proof.
- The remote (`remote:host-1`) is a second daemon with its own root from `env.createIsolatedDirectory` (settings, user data, agents, lease registry, temp, test keychain file), its own loopback port and its own mesh port. Its settings are the run's settings with its own agents folder; its fixture agents (default agent-2) are created there.
- Studio reaches the remote through a loopback proxy that acts as the other computer: it forwards a public Host name (allowed by `ADF_DAEMON_ALLOWED_HOSTS`) and `X-Forwarded-For`, so the daemon treats no request as local, and records any local proof as a leak. By default the proxy answers `GET /remote/hello` with the remote's name and fingerprint while the daemon behind it answers `/health`, and refuses the connection otherwise, and the saved token is the remote's master token: remote access is off there. With `deviceToken`, remote access is on in the remote daemon through the fenced test seam `ADF_TEST_REMOTE_ACCESS_PROBES` (src/main/daemon/remote-access/test-probes.ts: no interface, Tailscale, firewall query or mDNS, so the daemon still listens on loopback only), the proxy forwards the real hello, and the saved token is a device token from `POST /remote-access/devices`.
- The saved connection is in a Studio connections folder of its own (`cli-remotes.json`; its token in the run's file secret store, `ADF_KEYCHAIN=0`, `ADF_SECRET_STORE=file`), pinned to that fingerprint. Studio connects with the real remote connector of a saved connection (`savedConnectionTarget`, the pin check, the handshake). A `SavedConnectionsCache` on that folder calls `runtimes.sync`, as main/index.ts does.

Options: `savedAtBoot: false` (the test saves the connection while Studio runs), `thisComputerOnly` (pushes tagged with a runtime are dropped from the recording as they arrive, so it compares with a single-runtime recording), `restrictTools` (in every fixture agent of both runtimes), `keepDaemonRunning`, `deviceToken`. The booted form exposes the proxy (`refuse`: 401 for every request; `blackhole`: requests are never answered; `refuseConnections`: connections are closed at once; `gateway`: 502; `upstream`, `hello`, `forwardHello`), `stopRemote(how)` (one of `blackhole`, `refuseConnections`, `gateway`, and the open connections closed), `saveRemote()`, `forgetRemote()`, `killRemote()`, `replaceRemoteWithImpostor()` (a third daemon with another fingerprint behind the same address), `openAgentWindow(runtimeId)`, and with `deviceToken` the `device` and `revokeDevice()`.

`multi/multi.test.ts` runs, each through `runScenario` (fences, real-state check, quiet window, leaks) and `STUDIO_DAEMON_RUNS` times where the run is a recording:

| Scenario | Asserts |
|---|---|
| Chat on each runtime at once | Each turn's chat holds its own reply only; the remote's events are tagged; no untagged push names the remote's agent |
| Approvals from both | One untagged `APPROVALS_CHANGED` list with both requests, the remote's carrying `runtimeId`; each answered with its own runtime's tag; both files written |
| Remote daemon killed mid-run | This computer's chat turn completes; its recording equals `daemonBackend()`'s for `chat-tool-call`. Compared without the application menu's repeated rebuilds and the local calls that name the remote (Help names the remote while it is down; its notices) |
| 401 from the remote | That runtime fails with `refusedTokenSentence`; This computer stays connected and answers; no dialog; a notification names the remote |
| Device token | `deviceToken`: Studio connects and chats with the token the host issued; revoked there (`DELETE /remote-access/devices/:id`), that runtime fails with `refusedTokenSentence`, no dialog, This computer answers |
| Pin mismatch | Another daemon at the remote's address: the runtime fails with `pinMismatchSentence`; no request with a token reaches it |
| Saved, then forgotten, while Studio runs | The connection joins the set and connects (`runtimeConnected`); forgotten, it leaves the set and a tagged call is refused |
| Remove with an agent window open | `closeAgentWindow(id, false)`; the window's and the main window's sessions end on the remote; calls from the window are refused |
| Quit with the remote unreachable | `shutdown()` returns within twice `AGENT_SESSION_END_TIMEOUT_MS` plus 2 s |
| Remote stops answering mid-run | For each `stopRemote` way: This computer's polls answer in under 2 s each, its turn completes in time, no dialog |
| Write on the remote while This computer is idle | The remote's workspace hints are tagged; no untagged one arrives |
