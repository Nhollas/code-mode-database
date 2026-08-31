import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Config, Console, Data, Duration, Effect, Option } from "effect";
import { ask, type AgentError, type AskOptions, type AskResult } from "./agent/session.ts";
import { askOneshot } from "./agent/oneshot.ts";
import { DB_PATH } from "./db/client.ts";
import { QUESTIONS, type Question } from "./questions.ts";
import { Typechecker, formatDiags, PROJECT_ROOT } from "./harness/typecheck.ts";
import { createScorer, isPass, type Score } from "./eval/score.ts";

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;

class UsageError extends Data.TaggedError("UsageError")<{ readonly message: string }> {}

const MODEL = Config.option(Config.string("MODEL")).pipe(
  Config.map(Option.getOrUndefined),
);

const requireDatabase = Effect.suspend(() =>
  existsSync(DB_PATH)
    ? Effect.void
    : new UsageError({ message: `No database at ${DB_PATH}. Run \`npm run seed\` first.` }),
);

function askOne(question: string, conditions: Conditions) {
  const badge: Record<string, string> = {
    ok: green("ok"),
    "type-error": red("type error"),
    "runtime-error": yellow("runtime error"),
  };

  return Effect.gen(function* () {
    yield* Console.log(`\n${bold("Q:")} ${question}\n`);

    const result = yield* runArm(question, {
      model: yield* MODEL,
      ...conditions,
      onAttempt: (attempt) =>
        Effect.gen(function* () {
          yield* Console.log(dim("─".repeat(72)));
          yield* Console.log(
            `${bold(`attempt ${attempt.n}`)}  ${badge[attempt.outcome]}  ${dim(`${attempt.durationMs}ms`)}`,
          );
          yield* Console.log(dim("─".repeat(72)));
          yield* Console.log(attempt.code.trim());
          yield* Console.log(dim("· · ·"));
          yield* Console.log(dim(attempt.result));
          yield* Console.log("");
        }),
    });

    yield* Console.log(dim("═".repeat(72)));
    yield* Console.log(`${bold("A:")} ${result.answer}\n`);

    const finalOk = result.attempts.filter((a) => a.outcome === "ok").at(-1);
    if (finalOk?.rows !== undefined) {
      yield* Console.log(bold(`Rows (attempt ${finalOk.n}):`));
      yield* Console.log(dim(JSON.stringify(finalOk.rows, null, 2)));
      yield* Console.log("");
    }

    const failed = result.attempts.filter((a) => a.outcome !== "ok").length;
    if (result.stopReason && result.stopReason !== "complete") {
      yield* Console.log(
        yellow(
          `stopped early: ${result.stopReason}` +
            (result.stopDetail ? ` (${result.stopDetail})` : "") +
            " — no final answer",
        ),
      );
    }
    yield* Console.log(
      dim(
        `${result.attempts.length} attempt(s), ${failed} rejected before running · ` +
          `${result.turns} turns · ${(result.wallMs / 1000).toFixed(1)}s` +
          ((result.corrections ?? 0) > 0
            ? ` · ${result.corrections} correction(s) for ${result.correctedFigures?.join(", ")}`
            : "") +
          (result.costUsd !== undefined ? ` · $${result.costUsd.toFixed(4)}` : ""),
      ),
    );
  });
}

/**
 * The three conditions being compared: the full compile gate, the same loop with
 * the compiler switched off (so the only feedback is a runtime error), and the
 * RAG-over-schema baseline that emits one SQL query with no feedback at all.
 */
const ARMS = ["typecheck", "no-typecheck", "sql-oneshot"] as const;
type Arm = (typeof ARMS)[number];

interface Conditions {
  arm: Arm;
  maxTurns: number;
  timeoutMs: number;
}

const STRICT: Conditions = {
  arm: "typecheck",
  maxTurns: 10,
  timeoutMs: 180_000,
};

const CONDITION_FLAGS: Record<string, (c: Conditions) => void> = {
  "--no-typecheck": (c) => void (c.arm = "no-typecheck"),
};

/** Dispatch to the arm's runner. Only the code-mode arms need the typechecker. */
function runArm(
  question: string,
  opts: Conditions & Pick<AskOptions, "model" | "onAttempt">,
): Effect.Effect<AskResult, AgentError, Typechecker> {
  return opts.arm === "sql-oneshot"
    ? askOneshot(question, { model: opts.model, timeoutMs: opts.timeoutMs })
    : ask(question, {
        model: opts.model,
        typecheck: opts.arm === "typecheck",
        maxTurns: opts.maxTurns,
        timeoutMs: opts.timeoutMs,
        onAttempt: opts.onAttempt,
      });
}

const CONDITION_VALUES: Record<string, (c: Conditions, n: number) => void> = {
  "--max-turns": (c, n) => void (c.maxTurns = n),
  "--timeout": (c, n) => void (c.timeoutMs = n * 1000),
};

function takeConditions(
  args: string[],
  into: Conditions,
): Effect.Effect<string[], UsageError> {
  return Effect.gen(function* () {
    const rest: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const nullary = CONDITION_FLAGS[arg];
      const valued = CONDITION_VALUES[arg];
      if (nullary) {
        nullary(into);
      } else if (arg === "--arm") {
        const value = args[++i];
        if (!ARMS.includes(value as Arm)) {
          return yield* new UsageError({
            message: `--arm wants one of ${ARMS.join(", ")}, got "${value}"`,
          });
        }
        into.arm = value as Arm;
      } else if (valued) {
        const raw = args[++i];
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1) {
          return yield* new UsageError({
            message: `${arg} wants a positive integer, got "${raw}"`,
          });
        }
        valued(into, n);
      } else {
        rest.push(arg);
      }
    }
    return rest;
  });
}

interface SuiteOptions extends Conditions {
  filter?: string;
  model?: string;
  reps: number;
}

function parseSuiteArgs(args: string[]): Effect.Effect<SuiteOptions, UsageError> {
  return Effect.gen(function* () {
    const opts: SuiteOptions = { reps: 1, ...STRICT };
    const rest = yield* takeConditions(args, opts);
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--model") {
        opts.model = rest[++i];
      } else if (arg === "--reps") {
        const n = Number(rest[++i]);
        if (!Number.isInteger(n) || n < 1) {
          return yield* new UsageError({ message: `--reps wants a positive integer, got "${rest[i]}"` });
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

type ScoredRun = AskResult & { score: Score };

/**
 * Which reading(s) the runs landed on — the variant name when they matched one,
 * otherwise the failure mode. This is the column that makes an `ambiguous`
 * question readable: it shows the spread of interpretations, not a pass rate.
 */
function readings(runs: ScoredRun[]): string {
  const tally = new Map<string, number>();
  for (const run of runs) {
    const label = run.score.matched ?? run.score.outcome;
    tally.set(label, (tally.get(label) ?? 0) + 1);
  }
  return [...tally]
    .sort((a, b) => b[1] - a[1])
    .map(([label, n]) => (runs.length === 1 ? label : `${label}×${n}`))
    .join(" ");
}

function runSuite(opts: SuiteOptions) {
  return Effect.gen(function* () {
    const selected = opts.filter ? QUESTIONS.filter((q) => q.id.includes(opts.filter!)) : QUESTIONS;
    if (selected.length === 0) {
      return yield* new UsageError({
        message: `No questions match "${opts.filter}". Known ids: ${QUESTIONS.map((q) => q.id).join(", ")}`,
      });
    }

    const model = opts.model ?? (yield* MODEL);
    const config = {
      model: model ?? "sonnet",
      arm: opts.arm,
      maxTurns: opts.maxTurns,
      timeoutMs: opts.timeoutMs,
      reps: opts.reps,
    };
    yield* Console.log(
      `\nmodel=${config.model} arm=${config.arm} ` +
        `maxTurns=${config.maxTurns} timeout=${config.timeoutMs / 1000}s reps=${config.reps} · ${selected.length} question(s)`,
    );

    const specs = selected.flatMap((question) =>
      Array.from({ length: opts.reps }, (_, i) => ({ question, rep: i + 1 })),
    );
    const runResults = yield* Effect.forEach(
      specs,
      ({ question, rep }) => {
        const label = opts.reps > 1 ? ` (rep ${rep}/${opts.reps})` : "";
        return runArm(question.text, { ...opts, model }).pipe(
          Effect.tap((result) => {
            const rejected = result.attempts.filter((a) => a.outcome === "type-error").length;
            const stopped =
              result.stopReason && result.stopReason !== "complete"
                ? ` ${yellow(`[${result.stopReason}]`)}`
                : "";
            return Console.log(
              `[${question.kind}] ${question.id}${label}: ${result.attempts.length} attempt(s), ` +
                `${rejected} rejected by the compiler, ${(result.wallMs / 1000).toFixed(1)}s${stopped}`,
            );
          }),
          Effect.map((result): AskResult | undefined => result),
          Effect.catchAll((error) =>
            Console.log(`[${question.kind}] ${question.id}${label}: FAILED: ${error.message}`).pipe(
              Effect.as(undefined),
            ),
          ),
        );
      },
      { concurrency: 3 },
    );

    const scorer = yield* Effect.sync(() => createScorer());
    const results: Array<{ question: Question; runs: ScoredRun[] }> = selected.map(
      (question, i) => ({
        question,
        runs: runResults
          .slice(i * opts.reps, (i + 1) * opts.reps)
          .filter((run): run is AskResult => run !== undefined)
          .map((run) => ({ ...run, score: scorer(question, run) })),
      }),
    );

    const allRuns = results.flatMap((r) => r.runs);
    const firstTryClean = allRuns.filter((r) => r.attempts[0]?.outcome === "ok").length;
    const everRejected = allRuns.filter((r) => r.attempts.some((a) => a.outcome === "type-error")).length;
    const recovered = allRuns.filter(
      (r) => r.attempts.some((a) => a.outcome === "type-error") && r.attempts.at(-1)?.outcome === "ok",
    ).length;
    const totalCost = allRuns.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);

    yield* Console.log(`\n${"=".repeat(94)}`);
    yield* Console.log(
      "id                        kind         attempts  rejected     pass  reading",
    );
    yield* Console.log("-".repeat(94));
    for (const { question, runs } of results) {
      const attempts = runs.reduce((sum, r) => sum + r.attempts.length, 0);
      const rejected = runs.reduce(
        (sum, r) => sum + r.attempts.filter((a) => a.outcome === "type-error").length,
        0,
      );
      const passed = runs.filter((r) => isPass(r.score)).length;
      const tally = `${passed}/${runs.length}`;
      yield* Console.log(
        `${question.id.padEnd(25)} ${question.kind.padEnd(12)} ${String(attempts).padStart(8)} ` +
          `${String(rejected).padStart(9)} ${(passed === runs.length ? green : red)(tally.padStart(8))}  ` +
          dim(readings(runs)),
      );
    }
    yield* Console.log("-".repeat(94));
    const corrections = allRuns.reduce((sum, r) => sum + (r.corrections ?? 0), 0);
    const byKind = (["direct", "ambiguous", "impossible"] as const)
      .map((kind) => {
        const runs = results.filter((r) => r.question.kind === kind).flatMap((r) => r.runs);
        return runs.length === 0
          ? undefined
          : `${kind} ${runs.filter((r) => isPass(r.score)).length}/${runs.length}`;
      })
      .filter((s) => s !== undefined)
      .join(" · ");
    const passedAll = allRuns.filter((r) => isPass(r.score)).length;
    yield* Console.log(
      bold(`correct: ${passedAll}/${allRuns.length}`) + `  (${byKind})`,
    );
    yield* Console.log(
      dim(
        `${allRuns.length} run(s) · ${firstTryClean} compiled first try · ` +
          `${everRejected} hit a type error · ${recovered} of those recovered · ` +
          `${corrections} correction(s) · $${totalCost.toFixed(4)}`,
      ),
    );

    const stopped = allRuns.filter((r) => r.stopReason && r.stopReason !== "complete");
    if (stopped.length > 0) {
      const byReason = [...new Set(stopped.map((r) => r.stopReason))]
        .map((reason) => `${stopped.filter((r) => r.stopReason === reason).length} ${reason}`)
        .join(", ");
      yield* Console.log(yellow(`${stopped.length} run(s) stopped early (${byReason})`));
    }

    const outFile = yield* Effect.sync(() => {
      const outDir = join(PROJECT_ROOT, "runs");
      mkdirSync(outDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const file = join(outDir, `${stamp}-${config.model}-${config.arm}.json`);
      writeFileSync(file, JSON.stringify({ ranAt: stamp, config, results }, null, 2));
      return file;
    });
    yield* Console.log(`\nFull transcript: ${outFile}`);
  });
}

interface Transcript {
  config: { model: string; arm: Arm; reps: number };
  results: Array<{ question: Question; runs: ScoredRun[] }>;
}

/**
 * Read two or more suite transcripts and put their pass rates side by side.
 * Questions are joined on id, so transcripts filtered to different subsets can
 * still be compared on whatever they have in common.
 */
function compare(files: string[]) {
  return Effect.gen(function* () {
    if (files.length < 2) {
      return yield* new UsageError({ message: "--compare wants at least two run files" });
    }

    const transcripts = yield* Effect.try({
      try: () => files.map((file) => JSON.parse(readFileSync(file, "utf8")) as Transcript),
      catch: (error) =>
        new UsageError({ message: `Could not read run files: ${String(error)}` }),
    });

    for (const [i, t] of transcripts.entries()) {
      if (!Array.isArray(t.results)) {
        return yield* new UsageError({ message: `${files[i]} is not a suite transcript` });
      }
    }

    const letters = transcripts.map((_, i) => String.fromCharCode(65 + i));
    yield* Console.log("");
    for (const [i, t] of transcripts.entries()) {
      yield* Console.log(
        `${bold(letters[i])}  ${files[i]}  ${dim(`${t.config.model} / ${t.config.arm} / reps ${t.config.reps}`)}`,
      );
    }

    const ids = [...new Set(transcripts.flatMap((t) => t.results.map((r) => r.question.id)))];
    const rate = (runs: ScoredRun[] | undefined) =>
      runs === undefined || runs.length === 0 ? "-" : `${runs.filter((r) => isPass(r.score)).length}/${runs.length}`;
    const runsFor = (t: Transcript, id: string) => t.results.find((r) => r.question.id === id)?.runs;

    const width = 8;
    yield* Console.log(`\n${"=".repeat(40 + transcripts.length * width)}`);
    yield* Console.log(
      "id".padEnd(26) +
        "kind".padEnd(13) +
        letters.map((l) => l.padStart(width)).join(""),
    );
    yield* Console.log("-".repeat(40 + transcripts.length * width));

    for (const id of ids) {
      const question = transcripts.flatMap((t) => t.results).find((r) => r.question.id === id)!.question;
      const cells = transcripts.map((t) => {
        const runs = runsFor(t, id);
        const text = rate(runs).padStart(width);
        if (runs === undefined || runs.length === 0) return dim(text);
        return runs.every((r) => isPass(r.score))
          ? green(text)
          : runs.some((r) => isPass(r.score))
            ? yellow(text)
            : red(text);
      });
      yield* Console.log(id.padEnd(26) + question.kind.padEnd(13) + cells.join(""));
    }

    yield* Console.log("-".repeat(40 + transcripts.length * width));
    const totals = (predicate: (q: Question) => boolean) =>
      transcripts
        .map((t) => rate(t.results.filter((r) => predicate(r.question)).flatMap((r) => r.runs)).padStart(width))
        .join("");
    yield* Console.log(bold("correct".padEnd(39)) + totals(() => true));
    for (const kind of ["direct", "ambiguous", "impossible"] as const) {
      yield* Console.log(dim(`  ${kind}`.padEnd(39)) + dim(totals((q) => q.kind === kind)));
    }
    yield* Console.log("");
  });
}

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

  yield* runCases.pipe(Effect.ensuring(Effect.sync(() => writeFileSync(FILE, original))));
});

const program = Effect.gen(function* () {
  const [first, ...rest] = process.argv.slice(2);

  if (first === "--diagnostics") {
    yield* showDiagnostics;
  } else if (first === "--compare") {
    yield* compare(rest);
  } else if (first === "--suite") {
    yield* requireDatabase;
    yield* runSuite(yield* parseSuiteArgs(rest));
  } else {
    const words = [first ?? "", ...rest].filter((w) => w !== "");
    const conditions: Conditions = { ...STRICT };
    const question = (yield* takeConditions(words, conditions)).join(" ").trim();
    if (!question) {
      return yield* new UsageError({
        message:
          `usage: node src/cli.ts "<question>" [conditions]\n` +
          `       node src/cli.ts --suite [id-filter] [--model m] [--reps n] [conditions]\n` +
          `       node src/cli.ts --compare runs/a.json runs/b.json [...]\n` +
          `       node src/cli.ts --diagnostics\n\n` +
          `conditions: --arm ${ARMS.join("|")} ` +
          `${Object.keys(CONDITION_FLAGS).join(" ")} ` +
          `${Object.keys(CONDITION_VALUES).join(" <n> ")} <n>\n` +
          `defaults:   arm=${STRICT.arm} maxTurns=${STRICT.maxTurns} timeout=${STRICT.timeoutMs / 1000}s`,
      });
    }
    yield* requireDatabase;
    yield* askOne(question, conditions);
  }
});

const fail = (message: string, code: number) =>
  Console.error(red(message)).pipe(Effect.andThen(Effect.sync(() => void (process.exitCode = code))));

const main = program.pipe(
  Effect.provide(Typechecker.Default),
  Effect.catchTags({
    UsageError: (error) => fail(error.message, 2),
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
