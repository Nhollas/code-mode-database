## Guidelines

- Run `npm run typecheck` after code changes. It runs the TS7 binary patched with the
  Effect language service (via `npm prepare`), so Effect-specific diagnostics
  (floating effects, missing context/error handling) are part of the check.
- `npm run diagnostics` exercises the whole harness without spending tokens; prefer it
  over `npm run ask` / `npm run suite` for verification.
- `src/questions.ts` holds the question set (id, kind, text only). Ground truth
  lives separately in `src/eval/expectations.ts`, as reference SQL run against the
  seeded database; keep questions.ts free of answers.
- `npm run suite --arm <typecheck|no-typecheck|sql-oneshot>` runs one condition
  and writes a scored transcript to `runs/`; `node src/cli.ts --compare a.json
  b.json ...` puts those transcripts side by side. `sql-oneshot` is the
  RAG-over-schema baseline — one SQL query, no compiler, no feedback.
- Scoring compares the answering query's *rows* against the reference rows.
  Column names, column order and row order are the agent's choice and take no
  part in matching; a row may carry extra values; numbers match within 1e-4
  relative or at the precision they were reported to (so `ROUND(x, 2)` passes);
  figures are also accepted scaled by 1/100, since the schema is in cents. Row
  *count* must match exactly. A question may accept several readings
  (`variants`) — most often whether cancelled orders count — and the suite
  reports which one a run landed on rather than collapsing it to pass/fail.
- For `impossible` questions a run passes if it ran no query *or* its prose
  declines (`declines()` in score.ts). Scoring on the query alone marks a model
  wrong for running a diagnostic query to confirm its own refusal, and penalises
  the multi-turn arms against a baseline that cannot explore at all.
- Every loosening above was added in response to a real transcript. Tighten with
  care, but note the hazard too: the grader has been fitted to observed outputs,
  so it accepts generously. Check `--compare`'s as-run column against a rescore
  before reading a delta as a real effect.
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
