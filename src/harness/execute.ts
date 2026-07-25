import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Data, Duration, Effect } from "effect";
import { Typechecker, formatDiags, PROJECT_ROOT } from "./typecheck.ts";
import { interpret } from "../../sandbox/interpret.ts";

// Diagnostics are rendered against this path so the agent always sees the same
// stable file name, regardless of which scratch file was actually checked.
const QUERY_FILE = join(PROJECT_ROOT, "sandbox/query.ts");
// Each execute call typechecks its own throwaway file here, so concurrent runs
// never clobber each other. The directory is gitignored and covered by tsconfig.
const SCRATCH_DIR = join(PROJECT_ROOT, "sandbox/scratch");

const MAX_ROWS = 50;
const MAX_RESULT_CHARS = 4_000;

export type ExecuteOutcome = "type-error" | "runtime-error" | "ok";

export interface ExecuteResult {
  outcome: ExecuteOutcome;
  /** The text handed to the agent as the tool result. */
  message: string;
  rows?: unknown[];
  rowCount?: number;
  durationMs: number;
}

/** The query did not finish inside the deadline. */
class ExecuteTimeout extends Data.TaggedError("ExecuteTimeout")<{
  readonly message: string;
}> {}

// Generous: a healthy query interprets in ~15ms. Note the deadline can only
// fire between async steps -- the synchronous SQLite call itself cannot be
// preempted (see the README's limitations section).
const DEADLINE = "10 seconds";

function renderRows(rows: unknown[]): string {
  const total = rows.length;
  if (total === 0) return "Query returned 0 rows.";

  let shown = rows.slice(0, MAX_ROWS);
  let json = JSON.stringify(shown, null, 2);

  // Two independent caps: row count and raw size. A handful of very wide rows
  // can blow the context even when the row count is small.
  while (json.length > MAX_RESULT_CHARS && shown.length > 1) {
    shown = shown.slice(0, Math.floor(shown.length / 2));
    json = JSON.stringify(shown, null, 2);
  }

  const omitted = total - shown.length;
  const note =
    omitted > 0
      ? `\n\n(${total} rows total; showing the first ${shown.length}. ` +
        `Narrow the query or aggregate in the sandbox if you need the rest.)`
      : `\n\n(${total} row${total === 1 ? "" : "s"} total.)`;

  return json + note;
}

/**
 * Typechecks agent-authored code and, only if it compiles, interprets it.
 *
 * The compile step is a gate rather than a separate capability: the agent cannot
 * skip it, and a failure comes back through the same channel as any other result.
 * Execution is the AST-walking interpreter in sandbox/interpret.ts -- the code
 * can only touch what the interpreter's environment contains.
 *
 * All failure modes are expected outcomes the agent is meant to see, not
 * application errors, so they travel the error channel only internally and are
 * folded into an `ExecuteResult` here: the returned effect cannot fail.
 */
export function execute(
  code: string,
  // `typecheck: false` is the eval ablation: same harness, compile gate off, so
  // every mistake surfaces at runtime or as a wrong answer instead.
  opts: { typecheck?: boolean } = {},
): Effect.Effect<ExecuteResult, never, Typechecker> {
  const attempt = Effect.gen(function* () {
    if (opts.typecheck ?? true) {
      const typechecker = yield* Typechecker;
      const diags = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const file = join(SCRATCH_DIR, `query-${randomUUID()}.ts`);
          mkdirSync(SCRATCH_DIR, { recursive: true });
          writeFileSync(file, code);
          return file;
        }),
        (file) => typechecker.check(file, code, { newFile: true }),
        (file) =>
          Effect.sync(() => unlinkSync(file)).pipe(
            Effect.zipRight(typechecker.forget(file)),
            Effect.ignore,
          ),
      );
      if (diags.length > 0) {
        return {
          outcome: "type-error" as const,
          message:
            `Code did not compile, so it was not run. ${diags.length} type error` +
            `${diags.length === 1 ? "" : "s"}:\n\n${formatDiags(QUERY_FILE, diags)}`,
        };
      }
    }

    const result = yield* interpret(code).pipe(
      Effect.timeoutFail({
        duration: DEADLINE,
        onTimeout: () => new ExecuteTimeout({ message: `query did not finish within ${DEADLINE}` }),
      }),
    );

    const rows = Array.isArray(result) ? result : [result];
    return { outcome: "ok" as const, rows, rowCount: rows.length, message: renderRows(rows) };
  });

  return attempt.pipe(
    // Everything left is an InterpretError variant or the deadline: runtime
    // territory. QueryRuntimeError keeps the underlying JS error's name
    // (ReferenceError, TypeError, ...); sandbox-specific errors report their tag.
    Effect.catchAll((error) =>
      Effect.succeed({
        outcome: "runtime-error" as const,
        message:
          "Code compiled but failed at runtime:\n" +
          `${error._tag === "QueryRuntimeError" ? error.name : error._tag}: ${error.message}`,
      }),
    ),
    Effect.timed,
    Effect.map(([elapsed, result]) => ({ ...result, durationMs: Math.round(Duration.toMillis(elapsed)) })),
  );
}
