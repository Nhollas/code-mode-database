## Guidelines

- Run `npm run typecheck` after code changes. It runs the TS7 binary patched with the
  Effect language service (via `npm prepare`), so Effect-specific diagnostics
  (floating effects, missing context/error handling) are part of the check.
- `npm run diagnostics` exercises the whole harness without spending tokens; prefer it
  over `npm run ask` / `npm run suite` for verification.
- `src/questions.ts` holds the question set (id, kind, text only). There is no
  automated scoring — `npm run suite` prints compile-gate activity and writes
  transcripts to `runs/` for reading by hand.
- `sandbox/interpret.ts` is the security boundary. Do not widen the evaluated node
  subset or the environment map without treating it as a security change.
- Agent attempts typecheck against throwaway files in `sandbox/scratch/` (gitignored),
  so suite runs can execute concurrently. `sandbox/query.ts` is only rewritten by
  `npm run diagnostics` and only names the file in agent-facing errors. Leave it
  checked in with its trivial valid query so `npm run typecheck` passes at rest.

## Effect

- This project uses Effect v3 (`effect` package only — no `@effect/platform`).
- The full Effect source, with JSDoc on every API, is installed at
  `node_modules/effect/src/<Module>.ts` (e.g. `node_modules/effect/src/Effect.ts`,
  `Stream.ts`, `Layer.ts`). Read it when an API is unclear; do not guess signatures
  and do not vendor a copy of the repo into git.
- Conventions in this codebase: services as `Effect.Service` classes with
  `code-mode-database/<area>/<Name>` ids; expected failures as `Data.TaggedError`
  unions on the error channel; resources via `Effect.acquireRelease` under scoped
  services; layers provided once at the CLI edge.
