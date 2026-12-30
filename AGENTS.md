# ADF compatibility

The ADF schema is a public file-format contract used by other people and
applications. Preserve it. Schema changes are exceptional and justified only
by the most necessary, extreme circumstances; do not introduce them for routine
features or convenience.

Build features with existing ADF systems: files in the existing filesystem,
existing tables, tools, and runtime facilities. Do not add format fields, built-in tables,
schema versions, or migrations when existing facilities can represent the data.
This compatibility boundary includes tool definitions and their input schemas,
not just SQLite tables or format versions. Tools are primitives: introduce a
new tool only for a capability that cannot be composed from existing tools.
Convenience workflows belong in skills, prompts, agent-authored lambdas, ordinary
files, or agent-created local tables. For example, copying a file does not
justify fs_copy when existing file operations compose the behavior.

Persistent investigation state must use these existing capabilities, with no
new built-in investigation tool or investigation-specific runtime injection.

`tests/unit/adf-format-contract.test.ts` snapshots this contract: built-in
tables, the agent config schema, and every built-in tool's input schema. A
failing snapshot there is a format change; update it only with that
justification.

# Running tests

- After a change: `npm run test:changed`. It runs the tests that import a file
  changed since the branch left `main`, committed or not.
- One file: `npm test -- tests/unit/foo.test.ts`.
- Once before pushing: `npm test`. Some tests read source files or docs without
  importing them, and only the full suite runs those.

Keep a test file under about 20 seconds. Split a slower one: put its tests in
`foo.cases.ts` as exported functions, and call them from `foo.<part>.test.ts`
files, which run in parallel.
