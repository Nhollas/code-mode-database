import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Data, Duration, Effect } from "effect";
import { Typechecker, formatDiags, PROJECT_ROOT } from "./typecheck.ts";
import { interpret } from "../../sandbox/interpret.ts";

const QUERY_FILE = join(PROJECT_ROOT, "sandbox/query.ts");
const SCRATCH_DIR = join(PROJECT_ROOT, "sandbox/scratch");

export type ExecuteOutcome = "type-error" | "runtime-error" | "ok";

export interface ExecuteResult {
  outcome: ExecuteOutcome;
  message: string;
  rows?: unknown[];
  rowCount?: number;
  durationMs: number;
}

class ExecuteTimeout extends Data.TaggedError("ExecuteTimeout")<{
  readonly message: string;
}> {}

const DEADLINE = "10 seconds";

const renderOk = (rows: unknown[]): string =>
  `Query compiled and ran. It returned ${rows.length} row${rows.length === 1 ? "" : "s"}. ` +
  `The rows themselves are not shown.`;

export function execute(
  code: string,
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
    return { outcome: "ok" as const, rows, rowCount: rows.length, message: renderOk(rows) };
  });

  return attempt.pipe(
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
