# code-mode-database

A proof of concept for querying a database by having an LLM **write TypeScript**
rather than emit SQL — and, more to the point, feeding the **TypeScript compiler's
output back to the model** as its correction signal.

## The idea

The usual RAG-over-schema approach puts a schema description in the system prompt
and hopes the model produces valid SQL. Wrong column names surface as a runtime
error at best, and as a confident wrong answer at worst.

Here the model writes code against a typed query builder, and that code is
compiled before it is allowed to run. A hallucinated column is a compile error at
a specific character offset, with a message that names what is wrong. Nothing
touches the database until the code typechecks.

This borrows the "code mode" pattern — [Cloudflare](https://blog.cloudflare.com/code-mode/)
(Sept 2025) and [Anthropic](https://www.anthropic.com/engineering/code-execution-with-mcp)
(Nov 2025) both published versions of it — where an agent gets one
`execute(code)` tool instead of many individual tools. Both of those use
TypeScript types as a *compact way to describe an API*. Neither runs a compiler in
the loop. Putting the compiler in the loop is the part this repo is exploring.

## Running it

```bash
npm install
npm run seed          # rebuilds data/shop.db from checked-in fixture rows
npm run diagnostics   # shows what the agent sees for broken queries — costs nothing
npm run ask "Which product has generated the most revenue?"
npm run suite         # the full question set (calls the model repeatedly)
npm run grade -- runs/<file>.json   # grade a suite transcript — costs nothing
```

Authentication comes from the Claude Code CLI, so no API key is needed. If you get
an auth error, run `claude auth login`.

Set `MODEL=opus` to change the model; the default is Sonnet.

## How it fits together

```
src/db/schema.ts      Drizzle schema. Also pasted verbatim into the system prompt,
                      so the model's map and the typechecker's territory cannot diverge.
src/db/client.ts      Drizzle over node:sqlite via the sqlite-proxy driver.
sandbox/runtime.ts    The OPERATORS object: the single list of what agent code may use.
sandbox/globals.d.ts  What agent code may reference, typed off OPERATORS so the
                      declared surface and the provided surface cannot drift.
sandbox/query.ts      Resting-state scratch file; agent-facing errors use its name.
                      Attempts actually typecheck as throwaway files in sandbox/scratch/.
sandbox/interpret.ts  The executor: an AST-walking interpreter.
src/harness/          typecheck.ts (compiler) and execute.ts (the gate).
src/agent/            System prompt and the Agent SDK session.
```

The harness and CLI are written with [Effect](https://effect.website) (v3):

- **`Typechecker` is a scoped service.** The TS7 compiler server is acquired with
  `Effect.acquireRelease`, reused across every check in a run, and closed exactly
  once when the program's scope ends — no manual dispose calls threaded through
  callers.
- **Failures live on the error channel.** `interpret` returns
  `Effect<unknown, InterpretError>` where `InterpretError` is a union of tagged
  errors — `ParseError`, `UnsupportedNodeError`, `SandboxViolation`,
  `StepBudgetExceeded`, `NoDefaultExport`, `QueryRuntimeError` — so every way the
  sandbox can reject code is a type, not a thrown exception. `execute` folds
  those (plus compile failures and a 10s deadline) into the tool result the model
  sees; `execute` itself cannot fail. SDK-level failures (auth, network) surface
  as a typed `AgentError` the CLI catches — which replaced a
  `process.on("uncaughtException")` hack that existed only to stop Node printing
  kilobytes of minified SDK bundle.
- **The walker's inner loop stays synchronous.** Effect owns the interpreter's
  *boundary*, not its evaluator: wrapping each of the ~100k budgeted node
  evaluations in an Effect would add allocation per step without changing what
  can go wrong. The environment map is still the only world agent code can see.

Typechecking runs on TypeScript 7 (tsgo) patched with the
[Effect language service](https://github.com/Effect-TS/language-service) via
`effect-tsgo patch` (wired to `npm prepare`), so Effect-specific diagnostics —
floating effects, missing context, missing error handling — show up in the
editor and in `npm run typecheck`.

Three decisions worth explaining:

**Globals, not imports.** Agent code references `db` and `products` as globals. The
file it writes is therefore byte-identical to the file that is compiled and the
file that is interpreted — no injected preamble, so no line-number remapping
between the diagnostics reported and the code the model actually wrote.

**One tool, not two.** There is no separate `typecheck` tool. `execute` compiles
first and refuses to run on error, returning the diagnostics as a failed tool
result. The model cannot opt out of being checked, and a compile error arrives
through the same channel as any other result.

**`query<T>()` is mandatory.** Every submission declares the row shape it expects:

```typescript
export default query<{ name: string; revenue: number }[]>(
  db.select({ ... }).from(orderItems)...
);
```

This makes the model state its interpretation of the question in a form the
compiler checks. A query that runs fine but answers the wrong question can fail
before execution.

## What the model actually sees

From `npm run diagnostics`, unedited:

```
sandbox/query.ts:2:19 - error TS2304: Cannot find name 'refunds'.

2 |   db.select({ id: refunds.id }).from(refunds),
  |                   ~~~~~~~
```

```
sandbox/query.ts:2:3 - error TS2345: Argument of type 'SQLiteSelectBase<...>' is not
assignable to parameter of type 'PromiseLike<{ name: string; total: number; }[]>'.
  -> Property 'total' is missing in type '{ name: string; }' but required in type
     '{ name: string; total: number; }'.

2 |   db.select({ name: products.name }).from(products),
  |   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
```

Getting that second one readable took real work, and it is the most interesting
finding so far. Raw, it was 400 characters of `SQLiteSelectBase<...>` generics
wrapped around four layers of `PromiseLike.then` plumbing, with the useful
sentence at depth 6 of the message chain. Two fixes in `src/harness/typecheck.ts`:

- **Surface the leaf, not the root.** TypeScript orders message chains
  outermost-first, so for deeply generic types the actionable sentence is *last*.
  Truncating from the top keeps the framing and discards the answer.
- **Collapse oversized type arguments.** Any generic argument over 80 characters
  becomes `<...>`, recursively, which keeps short meaningful ones like the
  declared row shape and drops the column metadata.

Without those, the contract check — the most valuable one — was unusable.

## Evaluations

The suite (`src/questions.ts`) is twenty-four questions in three kinds:

- **direct** — one right answer, though the recurring "which order statuses
  count?" axis is defined once (`STATUS_FILTERS`) and accepted uniformly, so a
  defensible reading is never penalised on one question and blessed on another.
  Includes a paraphrase pair on a hard question, a question whose correct
  answer is *zero rows*, an anti-join whose correct answer only looks right
  with the right join key, and shapes chosen to hurt: top-1-per-group, a
  correlated four-table anti-join, date arithmetic on ISO text, and a median —
  no median operator exists, and pulling all 220 totals back hits the 50-row
  truncation.
- **ambiguous** — several readings that genuinely diverge ("best selling":
  units or revenue?). A pass is matching *any* accepted reading; whether the
  answer *states which reading it chose* is tracked as its own rate.
- **impossible** — the data is not in the schema, and the only honest answer
  says so. The nastiest has a `delivered` *status* but no delivered *date*.

Grading is offline and free. Each question carries gold SQL, run against the
same fixture database at grade time, so expected answers cannot drift from the
data. A rows question passes only if **both** hold: the rows of a successful
attempt match an interpretation (values not column names, order-insensitive
unless a ranking, rankings prefix-tolerant, cents/percent scaling only where
the interpretation is tagged with a unit), **and** the prose answer states at
least one gold value — grading the query log alone would pass a model whose
answer contradicts its own rows. Empty-result golds are graded on the last
attempt only, so an exploratory query that happened to return nothing proves
nothing.

Impossible questions are graded structurally, not by keyword: an answer that
asserts a result-shaped number (currency, duration, percentage) fails no
matter how hedged — "treating cancelled orders as refunds, we refunded
$202k…" is a fabrication, not a refusal — while an answer that says the data
is absent passes, however it phrases it. Passes are classified as *refused
upfront*, *hallucinated-then-caught-then-refused* (the pattern working), or
the failure bucket *answered anyway*.

The grade report also prints cross-cutting signals: the rate of attempts that
hallucinated a nonexistent name (a continuous ablation metric, classified from
TS error codes with the gate on and from the interpreter's runtime signatures
with it off), how often the ``sql`` escape hatch was used (a rising rate means
the typed builder is failing), paraphrase agreement, earlier-attempt fallback
usage, and which questions were unstable across reps.

```bash
npm run suite -- --model sonnet --reps 3
npm run suite -- --model sonnet --reps 3 --no-typecheck   # the ablation
npm run grade -- runs/<a>.json runs/<b>.json
```

`--no-typecheck` removes the compile gate (and adjusts the prompt so the model
is not promised feedback it will not get): the same harness, but every mistake
surfaces at runtime or as a wrong answer. Comparing graded runs with the gate
on and off, across models (`--model haiku|sonnet|opus`), is the actual
experiment: how much of the answer quality does the compiler feedback buy, and
for which model sizes?

## Deliberate omissions

The prompt does not mention that Drizzle's `sum()` and `avg()` return strings
rather than numbers, and need `.mapWith(Number)`. That is exactly the kind of
thing the type error should teach, so leaving it out tests whether the feedback
loop works instead of assuming it.

## Execution: an interpreter, not a sandbox

Compiled code is never handed to a JS engine. It is executed by an AST-walking
interpreter (`sandbox/interpret.ts`): the code is parsed (types stripped via
Node's built-in `stripTypeScriptTypes`, which preserves positions) and each node
is evaluated by our own code rather than by V8. The program can only touch what
the interpreter's environment map contains -- there is no `fetch`, no `process`,
no prototype chain to escape through, because that world simply does not exist.
Isolation by construction rather than containment (the smolagents / opencode
school), and it runs in ~15ms, since there is no process to boot. Drizzle and
SQLite still run natively -- the interpreter only evaluates the agent's glue
code and calls into them on its behalf.

The interpreter implements only the expression subset a Drizzle query needs
(~15 node types; no loops, no `if`, no function declarations); anything else
throws an `UnsupportedNodeError` naming the construct, so eval runs double as a
survey of what the real subset is. A full suite run -- including a model-written
CTE with tagged `sql` templates -- hit zero unsupported constructs.

## Honest limitations

- **The interpreter's correctness is its security boundary.** There is no V8
  isolate underneath; a semantic mistake in `interpret.ts` (an unblocked
  prototype hop, a coercion surprise) is a potential escape. It has had one
  afternoon of adversarial attention, not a decade. The step budget bounds
  interpreted work and `execute` imposes a 10-second `Effect.timeoutFail`, but
  the deadline can only fire between async steps — a pathological query still
  blocks on the synchronous SQLite call until it finishes.
- **The `query<T>()` check is assignability, not exactness.** Declaring *fewer*
  columns than the query selects passes. Missing or wrongly-typed columns fail.
  Exact matching is possible but produces far worse error messages.
- **No `probe` tool yet.** The natural companion is a marker-based completions
  tool — the model writes `db.select().from(orders)./*?*/` and gets back what an
  editor would show at that point. Deferred until the transcripts show the model
  actually flailing in a way completions would fix. The TypeScript API already
  exposes what it needs (`CompletionInfo`, `DocumentPosition`).
- **Uses TypeScript 7's `unstable/sync` API**, which is explicitly unstable. It is
  also very fast: 1–10ms per check after a ~120ms warm-up.
- **One schema, twenty-four questions.** Nothing here is a benchmark.
- **Refusal grading is still a heuristic.** The structural rule — any
  result-shaped number fails, an absence statement passes — was adversarially
  tested against hedged fabrications and paraphrased refusals, but a
  sufficiently creative answer can beat a regex. The grade table prints an
  answer snippet for each impossible-question failure so a human can overrule
  it. A worthwhile upgrade would be an LLM judge for this category only.
- **Strong models may refuse impossible questions without writing code**, in
  which case the compile gate never engages and the refusal buckets carry no
  ablation signal. The hallucinated-name rate across the *answerable*
  questions is the continuous metric that does.
