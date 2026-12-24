# Daemon backend: rules for workstream agents

**Status 2026-12-23**: the embedded backend is removed and the workstreams are finished, except W5-B's open items. The environment and safety rules still apply to work on the daemon.

Every workstream agent reads this file, `docs/design/daemon-backend.md` and its own section of `docs/design/daemon-backend-tracker.md` before writing code.

## Environment

- Work only in your own worktree, `<repo>\.claude\worktrees\db-<id>`, on branch `ws/<id>`. Never touch another worktree, the main checkout or `feat/daemon-backend`.
- `node_modules` is a junction shared by all worktrees. NEVER run `npm install`, `npm ci` or anything else that edits `node_modules`. `electron-builder` packaging rebuilds native modules by default, so do not run it unless your workstream says so and you have confirmed `npmRebuild: false`.
- Tests: `ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe node_modules/vitest/vitest.mjs run <paths>` (Git Bash). Run only the suites you touch plus the ones named in your acceptance criteria. Integration suites that bind ports MAY collide with parallel agents; retry once before treating it as a failure.
- Type-check: `npx tsc --noEmit -p tsconfig.node.json`. The baseline is the count on your branch's base commit (159 on `feat/daemon-backend` as of W1-F; it only goes down). Your branch MUST NOT add errors. Report before/after counts. For renderer code also run `npx tsc --noEmit -p tsconfig.web.json` and compare against its baseline on your branch's base commit.
- The owner's real ADF Studio and daemon may be running on this machine. Tests and manual runs MUST use isolated state (`ADF_USER_DATA_DIR`, a temp settings file, a non-default port, `ADF_SECRET_STORE=file` where supported). Never read or write the real keychain entries, the real `adf-settings.json` or port 7385. Stop every process you start; on Windows use `taskkill /T /F /PID <pid>` (plain kill leaves children).
- **Podman safety (incident 2026-10-14).** A graceful daemon or Studio shutdown (`DaemonHost.stop`, `POST /shutdown`, `adf daemon stop`, Studio `cleanupAllProcesses`) calls `PodmanService.stopAll`, which stops EVERY running `adf-*` container on the machine, including the owner's real agents. Processes you start MUST be stopped with `taskkill /T /F /PID <pid>`, never gracefully. Tests MUST inject a fake compute service and MUST NOT construct a real `PodmanService`. Never run `podman stop`, `rm` or `start` against containers you did not create.

- **Junction safety (incident 2026-10-14).** On Windows, Node's `rmSync`/`rm` with `recursive` follows junctions and deletes the target. Never delete a directory that contains or may contain a junction or symlink (for example a temp copy with a linked `node_modules`) without unlinking the link first (`fs.unlinkSync` on the junction itself) and checking the unlink succeeded. Never create links to the shared `node_modules` from tests.

- **Source CLI/TUI (incident 2026-10-15).** `adf` / `adf tui` from a worktree auto-starts a source daemon on the default port 7385. Always pass `--no-daemon --url <your test daemon>`.

## Code

- (Retired 2026-12-23: there is no embedded code.) Embedded-mode code changes only under rules E1-E3 (design §3.2). An E1 extraction lands with a characterization test written first, in the same commit.
- Stay inside the files your workstream owns (tracker §2). If you need a change elsewhere, stop and describe it in your report instead of making it.
- New daemon routes go in `src/main/daemon/routes/*-routes.ts` and are documented in `docs/daemon/openapi.json` in the same change (add entries only, never reformat). `tests/openapi-coverage.test.ts` MUST pass.
- Match the surrounding code: comment density, naming, idioms. No silent automatic actions: log them, and show them in the UI where the user triggered the flow.
- Test fixtures use handles/names `agent-1`, `agent-2`; ids are UUIDs.
- No sync work on main-process or daemon hot paths.

## Finishing

- Commit on your branch in logical commits. End every commit message with:

  ```
  Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01P15Vr7jNtmnxV9fGXqca7A
  ```

- Do not push, merge or open a PR.
- Final report (≤ 400 words): what you built, each acceptance criterion with its evidence (test name or command output), tsc before/after, deviations from the design and why, anything left undone, and changes you need from other workstreams.
