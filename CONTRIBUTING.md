# Contributing to ADF

Thanks for your interest in contributing.

## Development setup

Requires Node.js 22.23.4+, 24.22.1+ or 26.12.1+ (`^22.23.4 || ^24.22.1 || ^26.12.1`).
Earlier releases, and all of 23.x and 25.x, have a Brotli decoder memory
corruption bug (CVE-2026-111497); the CLI, the daemon and the tests refuse to
run on them. `npm run dev` runs the Studio on the Electron in `node_modules`
(43 or newer), whatever Node.js you have.

```bash
git clone https://github.com/christianbalevski/adf.git
cd adf
npm install
npm run build
npm test
npm run dev      # launches the Studio
```

To work on Studio in a browser without launching Electron:

```bash
npm run build:web
npm run adf -- web
```

The second command starts the local daemon if needed and opens an authenticated
browser session. Rebuild the assets and reload after renderer changes. For Vite
development and isolated runtime testing, see [Studio in a browser](docs/guides/studio-web.md#run-from-source).

Desktop and browser Studio share `src/renderer/`, the API method mapping in
`src/shared/adf-api.ts`, and the daemon-mode handlers in
`src/main/backend/daemon-mode/`. Add UI and runtime features in those shared
layers. `src/preload/` and `src/web/` supply their respective transports; native
services stay behind the injected desktop platform. Browser sessions do not
import Electron or receive the daemon's master token.

## Building for distribution

To build a packaged desktop app for the platform you are on:

```bash
npm run package
```

The output is in `dist/`: a `.dmg` and `.zip` for your Mac's architecture on
macOS, an x64 `.exe` installer on Windows, an x64 `.deb` and `.AppImage` on
Linux. Release builds add a universal macOS build in CI. Code signing on macOS
requires an Apple Developer account; see `electron-builder.yml` for
configuration.

`npm run build` builds both the desktop app and browser assets. To build the
standalone CLI and daemon package, including Browser Studio, run
`npm run build:npm`; its output is `dist/npm/`. The daemon serves the browser
assets at `/studio/`, so no separate production web server is required.

## Pull requests

- Keep PRs focused on a single change.
- All tests must pass before merge.
- New behavior should include tests.
- Match the existing code style (TypeScript strict mode, no implicit any).

## Documentation and design-doc status

Documents under `docs/design/` describe proposals. Readers and coding agents
use the status line of each document to decide what exists. A change that makes
a status line wrong must also correct it.

- Shipped: `**Status: SHIPPED.**` followed by the file that implements it.
- Not shipped: `**Status:** Proposal · Not yet implemented`.
- Unsure: say unverified. Do not guess.

Do not use a design document as evidence that a feature exists. Wrong status
lines under `docs/design/` have caused false claims in user-facing
documentation. Verify against `src/`.

The same rule applies to [docs/CAPABILITIES.md](docs/CAPABILITIES.md): every
claim there should trace to code, not to a proposal.

## DCO sign-off

All commits must be signed off under the
[Developer Certificate of Origin](https://developercertificate.org/).
This is a lightweight statement that you wrote the code or have the right to
contribute it under the project's license.

Add the sign-off automatically with:

```bash
git commit -s -m "your message"
```

This appends a `Signed-off-by:` line to your commit.

## Tests

Unit tests are in `tests/unit/`. `npm test` runs them and the tests under
`tests/integration/`, without `tests/studio-daemon/`, which needs a build and
runs in CI. `npm run test:changed` runs the tests that import a file changed
since the branch left `main`; `npm test -- <file>` runs one file. A test that depends on external infrastructure (network
relays, signing keys, third-party APIs) goes under `tests/integration/` and
must skip itself unless an environment variable enables it
(`describe.skipIf`); document the variable and the credentials needed at the
top of the test file.

## Checks

CI runs these on every pull request; run them before you push:

```bash
npm run lint           # ESLint, no warnings allowed
npm run typecheck
npm run check:ratchet  # counts that may only go down
npm test
npm run docs:cli -- --check  # docs/cli/reference.md matches the code
npm run docs:api:lint        # OpenAPI file; CI also checks that `npm run docs:api` changes nothing
```

- **Lint rules.** Several rules in `eslint.config.mjs`
  check something a reviewer would otherwise check (an agent's name comes from
  its file name; tools never import secret stores; UI copy wording). The error
  message says what to do instead. Write the reason for a suppression after `--`.
- **Ratchet.** `scripts/check-ratchet.mjs` counts patterns the code is moving
  away from: `any`, lint and TypeScript suppressions, workaround and
  back-compat comments, TODOs, timers and `useEffect` in the renderer. A count
  that rises fails. A count that falls also fails until you lock it in with
  `npm run check:ratchet -- --update`. `--list <id>` shows where each one is.
- **Format contract.** `tests/unit/adf-format-contract.test.ts` snapshots the
  built-in tables, the agent config schema and every tool's input schema. A
  failing snapshot is a change to the `.adf` format; see [AGENTS.md](AGENTS.md).
- **Property tests** (`*.property.test.ts`, [fast-check](https://fast-check.dev))
  check a rule against generated inputs or orderings: Kill, template locks.
  When the inputs are a short fixed list, test every one with `it.each`
  instead. When you add one, break the code it checks and confirm that it
  fails.

## Reporting bugs

Use the GitHub issue tracker. Include:
- ADF version
- Operating system
- Steps to reproduce
- Expected vs. actual behavior

## Security issues

See [SECURITY.md](SECURITY.md). Do not file public issues for security bugs.

## Questions

Use GitHub Discussions for general questions. Use issues for bugs and feature
requests.
