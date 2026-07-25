import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Config, Console, Data, Duration, Effect, Option } from "effect";
import { ask, type AskResult } from "./agent/session.ts";
import { DB_PATH } from "./db/client.ts";
import { QUESTIONS, type Question } from "./questions.ts";
import { Typechecker, formatDiags, PROJECT_ROOT } from "./harness/typecheck.ts";
import { gradeFile } from "./eval/grade.ts";

// The one entry point:
//   node src/cli.ts "<question>"           ask one question, showing every attempt
//   node src/cli.ts --suite [filter] [--model m] [--reps n] [--no-typecheck]
//                                          run the question set, write a transcript
//   node src/cli.ts --grade <file...>      grade suite transcripts, spending no tokens
//   node src/cli.ts --diagnostics          print what the agent sees for canned broken queries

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

function askOne(question: string, typecheck: boolean) {
  const badge: Record<string, string> = {
    ok: green("ok"),
    "type-error": red("type error"),
    "runtime-error": yellow("runtime error"),
  };

  return Effect.gen(function* () {
    yield* Console.log(`\n${bold("Q:")} ${question}\n`);

    const result = yield* ask(question, {
      model: yield* MODEL,
      typecheck,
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

interface SuiteOptions {
  filter?: string;
  model?: string;
  reps: number;
  typecheck: boolean;
}

/** `--suite [filter] [--model m] [--reps n] [--no-typecheck]` */
function parseSuiteArgs(args: string[]): Effect.Effect<SuiteOptions, UsageError> {
  return Effect.gen(function* () {
    const opts: SuiteOptions = { reps: 1, typecheck: true };
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--no-typecheck") {
        opts.typecheck = false;
      } else if (arg === "--model") {
        opts.model = args[++i];
      } else if (arg === "--reps") {
        const n = Number(args[++i]);
        if (!Number.isInteger(n) || n < 1) {
          return yield* new UsageError({ message: `--reps wants a positive integer, got "${args[i]}"` });
        }
        opts.reps = n;
      } else if (arg.startsWith("--")) {
        return yield* new UsageError({ message: `Unknown suite flag "${arg}"` });
      } else if (opts.filter === undefined) {
        opts.filter = arg;
      } else {
        return yield* new UsageError({ message: `Unexpected argument "${arg}"` });
      }
    }
    return opts;
  });
}

function runSuite(opts: SuiteOptions) {
  return Effect.gen(function* () {
    const selected = opts.filter ? QUESTIONS.filter((q) => q.id.includes(opts.filter!)) : QUESTIONS;
    if (selected.length === 0) {
      return yield* new UsageError({
        message: `No questions match "${opts.filter}". Known ids: ${QUESTIONS.map((q) => q.id).join(", ")}`,
      });
    }

    // MODEL from the environment still works; the flag wins when both are given.
    const model = opts.model ?? (yield* MODEL);
    const config = { model: model ?? "sonnet", typecheck: opts.typecheck, reps: opts.reps };
    yield* Console.log(
      `\nmodel=${config.model} typecheck=${config.typecheck} reps=${config.reps} · ${selected.length} question(s)`,
    );

    // Runs are independent (each execute typechecks its own scratch file), so
    // a few can be in flight at once. Three is enough to matter for wall time
    // without courting API rate limits. Output is one whole line per finished
    // run rather than a streamed `id ... result` pair, which would interleave.
    const specs = selected.flatMap((question) =>
      Array.from({ length: opts.reps }, (_, i) => ({ question, rep: i + 1 })),
    );
    const runResults = yield* Effect.forEach(
      specs,
      ({ question, rep }) => {
        const label = opts.reps > 1 ? ` (rep ${rep}/${opts.reps})` : "";
        return ask(question.text, { model, typecheck: opts.typecheck }).pipe(
          Effect.tap((result) => {
            const rejected = result.attempts.filter((a) => a.outcome === "type-error").length;
            return Console.log(
              `[${question.kind}] ${question.id}${label}: ${result.attempts.length} attempt(s), ` +
                `${rejected} rejected by the compiler, ${(result.wallMs / 1000).toFixed(1)}s`,
            );
          }),
          Effect.map((result): AskResult | undefined => result),
          // One question failing (usually the SDK, not the harness) should not
          // sink the rest of the suite.
          Effect.catchAll((error) =>
            Console.log(`[${question.kind}] ${question.id}${label}: FAILED: ${error.message}`).pipe(
              Effect.as(undefined),
            ),
          ),
        );
      },
      { concurrency: 3 },
    );

    // forEach preserves input order, so slicing recovers the per-question groups.
    const results: Array<{ question: Question; runs: AskResult[] }> = selected.map(
      (question, i) => ({
        question,
        runs: runResults
          .slice(i * opts.reps, (i + 1) * opts.reps)
          .filter((run): run is AskResult => run !== undefined),
      }),
    );

    const allRuns = results.flatMap((r) => r.runs);
    const firstTryClean = allRuns.filter((r) => r.attempts[0]?.outcome === "ok").length;
    const everRejected = allRuns.filter((r) => r.attempts.some((a) => a.outcome === "type-error")).length;
    const recovered = allRuns.filter(
      (r) => r.attempts.some((a) => a.outcome === "type-error") && r.attempts.at(-1)?.outcome === "ok",
    ).length;
    const totalCost = allRuns.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);

    yield* Console.log(`\n${"=".repeat(74)}`);
    yield* Console.log("id                        kind         attempts  rejected   ok/reps");
    yield* Console.log("-".repeat(74));
    for (const { question, runs } of results) {
      const attempts = runs.reduce((sum, r) => sum + r.attempts.length, 0);
      const rejected = runs.reduce(
        (sum, r) => sum + r.attempts.filter((a) => a.outcome === "type-error").length,
        0,
      );
      const ok = runs.filter((r) => r.attempts.at(-1)?.outcome === "ok").length;
      yield* Console.log(
        `${question.id.padEnd(25)} ${question.kind.padEnd(12)} ${String(attempts).padStart(8)} ` +
          `${String(rejected).padStart(9)} ${`${ok}/${runs.length}`.padStart(9)}`,
      );
    }
    yield* Console.log("-".repeat(74));
    yield* Console.log(
      `${allRuns.length} run(s) · ${firstTryClean} compiled first try · ` +
        `${everRejected} hit a type error · ${recovered} of those recovered · $${totalCost.toFixed(4)}`,
    );

    const outFile = yield* Effect.sync(() => {
      const outDir = join(PROJECT_ROOT, "runs");
      mkdirSync(outDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const suffix = `${config.model}${config.typecheck ? "" : "-no-typecheck"}`;
      const file = join(outDir, `${stamp}-${suffix}.json`);
      writeFileSync(file, JSON.stringify({ ranAt: stamp, config, results }, null, 2));
      return file;
    });
    yield* Console.log(`\nFull transcript: ${outFile}`);
    yield* Console.log(`Grade it with:   npm run grade -- ${outFile.replace(`${PROJECT_ROOT}/`, "")}`);
  });
}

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
    yield* runSuite(yield* parseSuiteArgs(rest));
  } else if (first === "--grade") {
    if (rest.length === 0) {
      return yield* new UsageError({ message: "usage: node src/cli.ts --grade <runs/file.json...>" });
    }
    yield* requireDatabase;
    for (const file of rest) {
      yield* gradeFile(file).pipe(
        Effect.catchTag("GradeError", (error) => Console.error(red(error.message))),
      );
    }
  } else {
    const words = [first ?? "", ...rest].filter((w) => w !== "");
    const typecheck = !words.includes("--no-typecheck");
    const question = words.filter((w) => w !== "--no-typecheck").join(" ").trim();
    if (!question) {
      return yield* new UsageError({
        message: `usage: node src/cli.ts "<question>" [--no-typecheck] | --suite [id-filter] [--model m] [--reps n] [--no-typecheck] | --grade <file...> | --diagnostics`,
      });
    }
    yield* requireDatabase;
    yield* askOne(question, typecheck);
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
