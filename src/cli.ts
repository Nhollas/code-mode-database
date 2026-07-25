import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Config, Console, Data, Duration, Effect, Option } from "effect";
import { ask, type AskResult } from "./agent/session.ts";
import { DB_PATH } from "./db/client.ts";
import { QUESTIONS, type Question } from "./questions.ts";
import { Typechecker, formatDiags, PROJECT_ROOT } from "./harness/typecheck.ts";

// The one entry point:
//   node src/cli.ts "<question>"       ask one question, showing every attempt
//   node src/cli.ts --suite [filter]   run the question set, write a transcript
//   node src/cli.ts --diagnostics      print what the agent sees for canned broken queries

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;

/** The invocation itself is wrong (bad arguments, missing database). Exits 2. */
class UsageError extends Data.TaggedError("UsageError")<{ readonly message: string }> {}

const MODEL = Config.option(Config.string("MODEL")).pipe(
  Config.map(Option.getOrUndefined),
);

const requireDatabase = Effect.suspend(() =>
  existsSync(DB_PATH)
    ? Effect.void
    : new UsageError({ message: `No database at ${DB_PATH}. Run \`npm run seed\` first.` }),
);

// --- ask one question, attempts shown live ---------------------------------

function askOne(question: string) {
  const badge: Record<string, string> = {
    ok: green("ok"),
    "type-error": red("type error"),
    "runtime-error": yellow("runtime error"),
  };

  return Effect.gen(function* () {
    yield* Console.log(`\n${bold("Q:")} ${question}\n`);

    const result = yield* ask(question, {
      model: yield* MODEL,
      onAttempt: (attempt) =>
        Effect.gen(function* () {
          yield* Console.log(dim("─".repeat(72)));
          yield* Console.log(
            `${bold(`attempt ${attempt.n}`)}  ${badge[attempt.outcome]}  ${dim(`${attempt.durationMs}ms`)}`,
          );
          yield* Console.log(dim("─".repeat(72)));
          yield* Console.log(attempt.code.trim());
          yield* Console.log(dim("· · ·"));
          // Successful results are already summarised in the final answer; failures
          // are the interesting part, so show those in full.
          const body =
            attempt.outcome === "ok" ? attempt.result.split("\n").slice(0, 8).join("\n") : attempt.result;
          yield* Console.log(dim(body));
          yield* Console.log("");
        }),
    });

    yield* Console.log(dim("═".repeat(72)));
    yield* Console.log(`${bold("A:")} ${result.answer}\n`);

    const failed = result.attempts.filter((a) => a.outcome !== "ok").length;
    yield* Console.log(
      dim(
        `${result.attempts.length} attempt(s), ${failed} rejected before running · ` +
          `${result.turns} turns · ${(result.wallMs / 1000).toFixed(1)}s` +
          (result.costUsd !== undefined ? ` · $${result.costUsd.toFixed(4)}` : ""),
      ),
    );
  });
}

// --- run the whole question set --------------------------------------------

function runSuite(filter?: string) {
  return Effect.gen(function* () {
    const selected = filter ? QUESTIONS.filter((q) => q.id.includes(filter)) : QUESTIONS;
    if (selected.length === 0) {
      return yield* new UsageError({
        message: `No questions match "${filter}". Known ids: ${QUESTIONS.map((q) => q.id).join(", ")}`,
      });
    }

    const model = yield* MODEL;
    const results: Array<{ question: Question; result: AskResult }> = [];

    for (const question of selected) {
      yield* write(`\n[${question.kind}] ${question.id} ... `);
      yield* ask(question.text, { model }).pipe(
        Effect.flatMap((result) => {
          results.push({ question, result });
          const rejected = result.attempts.filter((a) => a.outcome === "type-error").length;
          return write(
            `${result.attempts.length} attempt(s), ${rejected} rejected by the compiler, ${(result.wallMs / 1000).toFixed(1)}s\n`,
          );
        }),
        // One question failing (usually the SDK, not the harness) should not
        // sink the rest of the suite.
        Effect.catchAll((error) => write(`FAILED: ${error.message}\n`)),
      );
    }

    const firstTryClean = results.filter((r) => r.result.attempts[0]?.outcome === "ok").length;
    const everRejected = results.filter((r) => r.result.attempts.some((a) => a.outcome === "type-error")).length;
    const recovered = results.filter(
      (r) => r.result.attempts.some((a) => a.outcome === "type-error") && r.result.attempts.at(-1)?.outcome === "ok",
    ).length;
    const totalCost = results.reduce((sum, r) => sum + (r.result.costUsd ?? 0), 0);

    yield* Console.log(`\n${"=".repeat(74)}`);
    yield* Console.log("id                        kind         attempts  rejected  turns  outcome");
    yield* Console.log("-".repeat(74));
    for (const { question, result } of results) {
      const rejected = result.attempts.filter((a) => a.outcome === "type-error").length;
      const outcome = result.attempts.at(-1)?.outcome ?? "no attempts";
      yield* Console.log(
        `${question.id.padEnd(25)} ${question.kind.padEnd(12)} ${String(result.attempts.length).padStart(8)} ` +
          `${String(rejected).padStart(9)} ${String(result.turns).padStart(6)}  ${outcome}`,
      );
    }
    yield* Console.log("-".repeat(74));
    yield* Console.log(
      `${results.length} questions · ${firstTryClean} compiled first try · ` +
        `${everRejected} hit a type error · ${recovered} of those recovered · $${totalCost.toFixed(4)}`,
    );

    const outFile = yield* Effect.sync(() => {
      const outDir = join(PROJECT_ROOT, "runs");
      mkdirSync(outDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const file = join(outDir, `${stamp}.json`);
      writeFileSync(file, JSON.stringify({ ranAt: stamp, results }, null, 2));
      return file;
    });
    yield* Console.log(`\nFull transcript: ${outFile}`);
  });
}

const write = (text: string) => Effect.sync(() => void process.stdout.write(text));

// --- show diagnostics for canned broken queries, no tokens spent -----------

const showDiagnostics = Effect.gen(function* () {
  const typechecker = yield* Typechecker;
  const FILE = join(PROJECT_ROOT, "sandbox/query.ts");

  const CASES: Array<[string, string]> = [
    [
      "valid query",
      `export default query<{ name: string; revenue: number }[]>(
  db
    .select({ name: products.name, revenue: sum(orderItems.unitPriceCents).mapWith(Number) })
    .from(orderItems)
    .innerJoin(products, eq(products.id, orderItems.productId))
    .groupBy(products.id)
    .limit(3),
);
`,
    ],
    [
      "hallucinated column (orders.totalPrice)",
      `export default query<{ id: number }[]>(
  db.select({ id: orders.id }).from(orders).where(gt(orders.totalPrice, 100)),
);
`,
    ],
    [
      "hallucinated table (refunds)",
      `export default query<{ id: number }[]>(
  db.select({ id: refunds.id }).from(refunds),
);
`,
    ],
    [
      "declared result shape does not match the query",
      `export default query<{ name: string; total: number }[]>(
  db.select({ name: products.name }).from(products),
);
`,
    ],
    [
      "syntax error",
      `export default query<{ id: number }[]>(
  db.select({ id: products.id }.from(products),
);
`,
    ],
  ];

  // Whatever is checked in is the resting state; capture it rather than keeping
  // a copy here that could drift from the real file.
  const original = readFileSync(FILE, "utf8");

  const runCases = Effect.gen(function* () {
    for (const [label, code] of CASES) {
      yield* Effect.sync(() => writeFileSync(FILE, code));
      const [elapsed, diags] = yield* typechecker.check(FILE, code).pipe(Effect.timed);
      const ms = Math.round(Duration.toMillis(elapsed));

      yield* Console.log("\n" + "=".repeat(74));
      yield* Console.log(`CASE: ${label}   [${diags.length} error(s), ${ms}ms]`);
      yield* Console.log("=".repeat(74));
      yield* Console.log(diags.length ? formatDiags(FILE, diags) : "(no errors)");
    }
  });

  // Leave the scratch file typechecking cleanly, even if a case fails.
  yield* runCases.pipe(Effect.ensuring(Effect.sync(() => writeFileSync(FILE, original))));
});

// --- entry point ------------------------------------------------------------

const program = Effect.gen(function* () {
  const [first, ...rest] = process.argv.slice(2);

  if (first === "--diagnostics") {
    yield* showDiagnostics;
  } else if (first === "--suite") {
    yield* requireDatabase;
    yield* runSuite(rest[0]);
  } else {
    const question = [first ?? "", ...rest].join(" ").trim();
    if (!question) {
      return yield* new UsageError({
        message: `usage: node src/cli.ts "<question>" | --suite [id-filter] | --diagnostics`,
      });
    }
    yield* requireDatabase;
    yield* askOne(question);
  }
});

const fail = (message: string, code: number) =>
  Console.error(red(message)).pipe(Effect.andThen(Effect.sync(() => void (process.exitCode = code))));

const main = program.pipe(
  Effect.provide(Typechecker.Default),
  Effect.catchTags({
    UsageError: (error) => fail(error.message, 2),
    // The SDK's raw failures bury the message under kilobytes of minified
    // bundle; surface the one actionable sentence instead.
    AgentError: (error) =>
      fail(
        /authenticat|OAuth|login/i.test(error.message)
          ? `Not authenticated with Claude.\n\n  Run \`claude auth login\` in a terminal, then try again.\n\n(underlying error: ${error.message})`
          : `Agent run failed: ${error.message}`,
        1,
      ),
  }),
);

await Effect.runPromise(main);
