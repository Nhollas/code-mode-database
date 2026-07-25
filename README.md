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
npm run seed          # builds data/shop.db from a fixed seed
npm run diagnostics   # shows what the agent sees for broken queries — costs nothing
npm run ask "Which product has generated the most revenue?"
node scripts/run-suite.ts   # the full question set (calls the model repeatedly)
```

Authentication comes from the Claude Code CLI, so no API key is needed. If you get
an auth error, run `claude auth login`.

Set `MODEL=opus` to change the model; the default is Sonnet.

## How it fits together

```
src/db/schema.ts      Drizzle schema. Also pasted verbatim into the system prompt,
                      so the model's map and the typechecker's territory cannot diverge.
src/db/client.ts      Drizzle over node:sqlite via the sqlite-proxy driver.
sandbox/globals.d.ts  What agent code may reference: db, tables, operators, query<T>().
sandbox/query.ts      Scratch file. Overwritten by each attempt, typechecked, then run.
sandbox/runner.ts     Child-process entry that executes the scratch file.
src/harness/          typecheck.ts (compiler) and execute.ts (the gate + the runner).
src/agent/            System prompt and the Agent SDK session.
```

Three decisions worth explaining:

**Globals, not imports.** Agent code references `db` and `products` as globals. The
file it writes is therefore byte-identical to the file that is compiled and the
file that is run — no injected preamble, so no line-number remapping between the
diagnostics reported and the code the model actually wrote.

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

## Deliberate omissions

The prompt does not mention that Drizzle's `sum()` and `avg()` return strings
rather than numbers, and need `.mapWith(Number)`. That is exactly the kind of
thing the type error should teach, so leaving it out tests whether the feedback
loop works instead of assuming it.

## Honest limitations

- **The sandbox is a fence, not a sandbox.** The child process runs under Node's
  permission model with filesystem reads scoped to the project, plus a 5s timeout
  and a read-only database handle. Node's permission model has no network flag, so
  generated code could still make network calls. Real isolation needs a container.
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
- **One schema, one model, ten questions.** Nothing here is a benchmark.
