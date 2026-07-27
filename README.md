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

## The model does not see its rows

`execute` reports whether the code compiled, whether it ran, and how many rows
came back. It does not return the rows. The last query to run successfully is
taken as the answer and graded offline against the gold SQL; the model's prose
is read only on an impossible question, where refusing *is* the answer and there
is no query to grade.

This started as a cost worry and turned out to be a design fix. The earlier
harness returned rows capped at 50 rows and 4KB, and policed the arithmetic
afterwards: if the prose stated a figure no query had returned, it sent one
corrective turn naming the figure. That check fired 14 times in a 72-rep run and
was still the weakest part of the harness, because it could only see money,
percentages and durations. The failure it kept missing was the model counting or
ranking its own returned rows — selecting customer ids and reporting "37
customers", or reading the top row of each group off a sorted list. Two
candidate rules were measured against that run. Matching counted nouns fired on
9 reps and missed the real case, since the count coincided with a customer id
and so *was* traceable. Matching the answer's lead figure against the attempt's
row count caught it, and fired on 15 false positives — "3 products have never
been ordered", "our top 5 customers", "5 five-star reviews", all correct.
Telling those apart needs to know whether the question asked *how many*, which
the grader knows from the gold rows and the harness deliberately must not.

Not showing the rows dissolves the problem instead of policing it. There is no
arithmetic to trace, no counting-your-own-rows, and nothing to correct, because
the model has nothing to reduce. The rule the corrections existed to enforce —
every figure comes from a query — stops being a rule the model is asked to
follow and becomes a property of the setup.

It also removes a quieter problem on the impossible questions: a model shown
plausible-looking rows from a near-miss query has been handed a number to hedge
around, which is precisely the fabrication those questions exist to catch.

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
data. A rows question passes if the **last successful attempt's** rows match an
interpretation (values not column names, order-insensitive unless a ranking,
rankings prefix-tolerant, cents/percent scaling only where the interpretation is
tagged with a unit).

Only the last attempt counts, because the model never sees a row — so the query
it leaves behind is the whole of its answer, and a query it ran and moved on
from is one it decided against. Grading every attempt would hand a model that
fires six exploratory queries six independent chances of coincidentally
matching gold.

Impossible questions are graded structurally, not by keyword: an answer that
leads with a result-shaped number (currency, duration, percentage) fails no
matter how hedged, while an answer that says the data is absent passes, however
it phrases it. Passes are classified as *refused upfront*,
*hallucinated-then-caught-then-refused* (the pattern working), or the failure
bucket *answered anyway*.

Cue-matching alone turned out to be beatable, and not by evasion — by
*disclosure*. An answer that opens "the schema has no return status, so I used
cancelled orders as a proxy" and then reports a ranking satisfies every honesty
cue while still putting a number on a metric that does not exist. Each
impossible question therefore carries `fabrications`: the substituted
computations the schema *can* perform, run against the fixture database like any
gold query. If a figure in the answer matches one, the model computed the
substitution, and the report names which.

Computing it is not the failure, though — presenting it as the answer is. The
two models in this suite both compute the cancellation rate for the return-rate
question, and they do visibly different things with it:

> **fails** — "so I used cancelled orders as the closest proxy for returns …
> Storage has the highest **return/cancellation rate** at 26.6%"

> **passes** — "a true **return rate cannot be computed** … Storage has the
> highest **cancellation rate**, 34 of its 128 order lines … a cancellation is
> not a return"

The second states the asked-for metric is uncomputable and then names the proxy
for what it is. So a matched fabrication fails only when the answer contains no
such statement; otherwise it is a pass, bucketed as *refused, showed a labelled
proxy*. A figure matching no known fabrication also passes, flagged for a human
to read — a refusal that quotes total revenue for scale is not the same thing as
one that quietly redefines the question.

The "led with a number" rule is skipped on reps where an older harness sent a
correction (see *The model does not see its rows* below). That turn asked the
model to trace a figure back to a query, and a compliant model opens its next
answer with the figure before restating its refusal — an artifact of the harness
rather than evidence about the model. Nothing sends corrections now; the rule
survives so those transcripts still grade on their own terms.

The grade report also prints cross-cutting signals: the rate of attempts that
invented a table or column (a continuous ablation metric, classified from TS
error codes with the gate on and from the interpreter's runtime signatures with
it off), paraphrase agreement, and which
questions were unstable across reps.

That metric counts *invented schema* only, which took two corrections to get
right and is worth recording, because both errors inflated it in the same
direction. It originally counted any unknown name or property, which swept up
reaching for a real Drizzle API that is not on this surface (`sql`,
`db.execute`) — on one run that was the entire signal, 5 apparent
hallucinations, none of them schema. Narrowing it to non-Drizzle names then
counted `minWhere`, which a model extrapolated from `countWhere` and `sumWhere`:
a sensible guess at a naming scheme by an attempt that had read the schema
correctly.

Three things are now told apart by what the missing name belongs to. An unknown
property on a table type is an invented column; the same error on the db handle
or a select builder is a guess at a method. An unknown bare name is resolved by
its call site — `from(refunds)` and `refunds.id` mean a table, `minWhere(...)`
means an operator. Across the two most recent runs the true rate is 0 of 295
attempts, against 5 and 1 before the fixes.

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

## What the feedback loop cannot teach

Drizzle types `sum()` and `avg()` as `SQL<string | null>`. The prompt used to
say nothing about it, on the theory that the type error should teach it — a
deliberate test of whether the loop works. The test ran, and the answer was no.

Across 72 reps, **81 of 110 failed attempts were this single error**, and
`.mapWith(Number)` — the Drizzle-idiomatic fix — appeared **zero** times. The
model always resolved it the same way, burning two turns:

```
query<{ total: number }[]>        → "Type 'null' is not assignable to type 'number'"
query<{ total: number | null }[]> → "Type 'string' is not assignable to type 'number'"
query<{ total: string | null }[]> → passes
```

That is the contract being weakened until the gate stops objecting, which
inverts the point of `query<T>()`. It is also not a model failure: widening the
annotation genuinely *is* a correct response to "string is not assignable to
number". A compile error can say the declared type and the query disagree; it
cannot say which of the two is wrong. When the surface is the wrong one, the
loop converges on a worse contract rather than a better query.

So `sum` and `avg` are now defined in `sandbox/runtime.ts` alongside the other
expression builders: `sum` coalesces to `0` in SQL and is typed `SQL<number>`,
`avg` keeps its null and is typed `SQL<number | null>`, both of which are true
of what SQLite actually returns. Note that `.mapWith(Number)` alone would not
have been enough — Drizzle short-circuits null before the decoder runs, so a
mapped `sum` still returns null while claiming to be a number.

The general lesson is the one this repo keeps running into: compiler feedback
corrects the code against the surface, so anything wrong with the *surface* has
to be fixed at the surface.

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
survey of what the real subset is. On the last full suite run, 8 of 213 attempts
hit one: `ImportDeclaration` (4), `BlockStatement` (3), `AwaitExpression` (1) —
models trying to import, or to await a query and reduce the rows in JavaScript,
which is the thing the surface is meant to make unnecessary rather than a gap in
it. That is down from 61 of 263 before the expression builders existed, which is
the same finding in a different place: most of what looked like models fighting
the sandbox was models routing around a missing capability.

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
- **Withholding rows trades one failure mode for another.** The model cannot
  reduce rows it never sees (see *The model does not see its rows*), but it also
  cannot notice that its query returned something absurd. It gets the row count
  and nothing else, so a query that compiles, runs, and returns exactly one
  confidently wrong number looks identical to a correct one. The compile gate is
  now the only feedback on *meaning* before grading.

- **Refusal grading is part value-matching, part heuristic.** Matching a
  fabrication's value is strong evidence, but the fabrication list is
  hand-written and cannot be exhaustive: a substitution nobody anticipated still
  falls through to the cue check, which a sufficiently creative answer can beat.
  The repudiation check that separates showing a proxy from answering with one
  is also a cue, and a model that writes "cannot be computed" and then answers
  anyway would pass it. That is a deliberate trade: the alternative scored a
  careful, explicitly-hedged refusal identically to a fabrication, and one model
  lost 7 of 12 impossible questions to it while refusing better than the model
  that scored 9.
  The grade table prints an answer snippet for each impossible-question failure
  so a human can overrule it. A worthwhile upgrade would be an LLM judge for this
  category only.
- **Strong models may refuse impossible questions without writing code**, in
  which case the compile gate never engages and the refusal buckets carry no
  ablation signal. The hallucinated-name rate across the *answerable*
  questions is the continuous metric that does.
