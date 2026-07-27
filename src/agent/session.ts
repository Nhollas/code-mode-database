import { query as runAgent, tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { Data, Duration, Effect, Ref, Runtime, Stream } from "effect";
import { execute, type ExecuteOutcome } from "../harness/execute.ts";
import type { Typechecker } from "../harness/typecheck.ts";
import { systemPrompt } from "./prompt.ts";

export interface Attempt {
  n: number;
  code: string;
  outcome: ExecuteOutcome;
  result: string;
  /** The actual rows a successful run produced, before rendering/truncation. */
  rows?: unknown[];
  durationMs: number;
}

/**
 * How the session ended.
 *
 * Anything other than "complete" must still produce an `AskResult`. A model that
 * runs out of turns has told you something real -- it could not answer this
 * question within the budget -- and dropping the rep instead of recording it
 * biases the suite: the reps that disappear are the ones the model found hard, so
 * the surviving sample is the easy questions and the pass rate rises the more the
 * model struggles.
 */
export type StopReason = "complete" | "max-turns" | "timeout" | "budget" | "error";

export interface AskResult {
  question: string;
  answer: string;
  attempts: Attempt[];
  turns: number;
  costUsd?: number;
  wallMs: number;
  /** Absent on transcripts written before stop reasons were recorded; read as "complete". */
  stopReason?: StopReason;
  /** Present when the session ended abnormally, for the report. */
  stopDetail?: string;
  /**
   * Corrective turns an older harness sent when the prose answer stated a figure
   * no query had returned. Nothing writes this any more -- the agent is no longer
   * shown rows, so there is no arithmetic to police -- but transcripts recorded
   * while the check existed still carry it, and the grader still reads it.
   */
  corrections?: number;
  /** The figures that triggered each correction, in order. Historical; see `corrections`. */
  correctedFigures?: number[];
}

export interface AskOptions {
  model?: string;
  maxTurns?: number;
  /**
   * When false, the compile gate is off (and the prompt says so): the eval
   * baseline for measuring what the typechecker actually buys.
   */
  typecheck?: boolean;
  /**
   * Wall-clock deadline for the whole session. On expiry the run is cut off and
   * recorded with `stopReason: "timeout"`, keeping whatever attempts it made --
   * a backstop against a single pathological rep stalling a suite, not a
   * performance measure.
   */
  timeoutMs?: number;
  /** Run as each attempt completes, for live output. */
  onAttempt?: (attempt: Attempt) => Effect.Effect<void>;
}

const DEFAULT_MAX_TURNS = 10;
const DEFAULT_TIMEOUT_MS = 180_000;

/** The SDK's result subtypes, as the reasons this harness reports. */
const STOP_REASONS: Record<string, StopReason> = {
  success: "complete",
  error_max_turns: "max-turns",
  error_max_budget_usd: "budget",
};

/**
 * The Agent SDK surfaces failures (auth, network, the CLI itself) by throwing
 * out of its async iterator; this carries them on the error channel instead.
 */
export class AgentError extends Data.TaggedError("AgentError")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export function ask(
  question: string,
  opts: AskOptions = {},
): Effect.Effect<AskResult, AgentError, Typechecker> {
  const typecheck = opts.typecheck ?? true;

  const session = Effect.gen(function* () {
    const attempts = yield* Ref.make<Attempt[]>([]);

    // The SDK calls tool handlers as plain promise-returning functions, outside
    // any fiber. Capture the runtime here so the handler can run effects that
    // still see this session's context (the Typechecker) and its interruption.
    const runtime = yield* Effect.runtime<Typechecker>();

    const executeTool = tool(
      "execute",
      typecheck
        ? "Typecheck and run TypeScript against the database. Reports whether it compiled and " +
            "ran and how many rows came back, or the compiler errors if it does not compile (in " +
            "which case nothing runs). The rows themselves are never returned."
        : "Run TypeScript against the database. Reports whether it ran and how many rows came " +
            "back, or the error if it fails. The rows themselves are never returned.",
      {
        code: z
          .string()
          .describe(
            "TypeScript source. Must be a single `export default query<T>(...)` statement. No imports.",
          ),
      },
      (args) =>
        Runtime.runPromise(runtime)(
          Effect.gen(function* () {
            const result = yield* execute(args.code, { typecheck });
            const attempt = yield* Ref.modify(attempts, (all): [Attempt, Attempt[]] => {
              const next: Attempt = {
                n: all.length + 1,
                code: args.code,
                outcome: result.outcome,
                result: result.message,
                rows: result.rows,
                durationMs: result.durationMs,
              };
              return [next, [...all, next]];
            });
            yield* opts.onAttempt?.(attempt) ?? Effect.void;

            return {
              content: [{ type: "text" as const, text: result.message }],
              // Marks a failed compile as a failed call rather than as odd-looking
              // data, so the model treats it as something to fix.
              isError: result.outcome !== "ok",
            };
          }),
        ),
      // Only one tool exists, so deferring its schema behind tool search would
      // just cost a turn to look it up.
      { alwaysLoad: true, annotations: { readOnlyHint: true } },
    );

    const server = createSdkMcpServer({
      name: "db",
      version: "1.0.0",
      tools: [executeTool],
    });

    // The question is the whole of the input. This was a streaming queue while
    // the harness could answer a finished turn with a correction; nothing sends
    // a second turn any more, so the session is one prompt and its result.
    const messages = Stream.fromAsyncIterable(
      runAgent({
        prompt: question,
        options: {
          systemPrompt: systemPrompt({ typecheck }),
          mcpServers: { db: server },
          allowedTools: ["mcp__db__execute"],
          // Strip every built-in tool. The agent's only capability is writing code.
          tools: [],
          // Do not load ~/.claude, project settings, or CLAUDE.md. Without this the
          // developer's own global instructions leak in and contaminate the run.
          settingSources: [],
          maxTurns: opts.maxTurns ?? DEFAULT_MAX_TURNS,
          model: opts.model ?? "sonnet",
        },
      }),
      (cause) =>
        new AgentError({
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    );

    // Held outside the consuming effect so a timeout or a mid-flight SDK failure
    // still leaves the partial run readable rather than interrupting it away.
    const state = yield* Ref.make({
      answer: "",
      turns: 0,
      costUsd: undefined as number | undefined,
      stopReason: "error" as StopReason,
      stopDetail: undefined as string | undefined,
      sawResult: false,
    });

    // The `result` message carries the session totals and the final text. That
    // text only decides anything on an impossible question, where refusing is
    // the right answer and there is no query to grade; elsewhere the graded
    // artifact is the last query that ran.
    yield* Stream.runForEach(messages, (message) =>
      Effect.gen(function* () {
        if (message.type !== "result") return;

        const answer =
          message.subtype === "success" ? message.result : (yield* Ref.get(state)).answer;
        yield* Ref.update(state, (s) => ({
          ...s,
          answer,
          turns: message.num_turns,
          costUsd: message.total_cost_usd,
          sawResult: true,
          stopReason: STOP_REASONS[message.subtype] ?? "error",
          stopDetail:
            message.subtype === "success" ? undefined : (message.errors?.join("; ") ?? message.subtype),
        }));
      }),
    ).pipe(
      // The SDK reports running out of turns as a `result` message and *then*
      // throws on exit, so by the time this fires the state is already accurate;
      // failing here would discard a rep we have complete information about.
      // Losing those reps silently biases the suite, because the reps that
      // disappear are the hard ones -- so a run is only abandoned when nothing
      // was ever received, which means the failure was the SDK or the network
      // rather than the model.
      Effect.catchAll((error) =>
        Effect.gen(function* () {
          if (!(yield* Ref.get(state)).sawResult) return yield* error;
          yield* Ref.update(state, (s) => ({
            ...s,
            stopDetail: s.stopDetail ?? error.message,
          }));
        }),
      ),
      Effect.timeoutTo({
        duration: Duration.millis(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        onTimeout: () =>
          Ref.update(state, (s) => ({
            ...s,
            stopReason: "timeout" as StopReason,
            stopDetail: `exceeded ${Math.round((opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)}s`,
          })),
        onSuccess: () => Effect.void,
      }),
      Effect.flatten,
    );

    const { sawResult: _sawResult, ...outcome } = yield* Ref.get(state);
    return { ...outcome, attempts: yield* Ref.get(attempts) };
  });

  return session.pipe(
    Effect.timed,
    Effect.map(([elapsed, outcome]) => ({
      question,
      ...outcome,
      wallMs: Math.round(Duration.toMillis(elapsed)),
    })),
  );
}
