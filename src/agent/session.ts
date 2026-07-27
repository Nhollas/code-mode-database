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
  rows?: unknown[];
  durationMs: number;
}

export type StopReason = "complete" | "max-turns" | "timeout" | "budget" | "error";

export interface AskResult {
  question: string;
  answer: string;
  attempts: Attempt[];
  turns: number;
  costUsd?: number;
  wallMs: number;
  stopReason?: StopReason;
  stopDetail?: string;
  corrections?: number;
  correctedFigures?: number[];
}

export interface AskOptions {
  model?: string;
  maxTurns?: number;
  typecheck?: boolean;
  timeoutMs?: number;
  onAttempt?: (attempt: Attempt) => Effect.Effect<void>;
}

const DEFAULT_MAX_TURNS = 10;
const DEFAULT_TIMEOUT_MS = 180_000;

const STOP_REASONS: Record<string, StopReason> = {
  success: "complete",
  error_max_turns: "max-turns",
  error_max_budget_usd: "budget",
};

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
              isError: result.outcome !== "ok",
            };
          }),
        ),
      { alwaysLoad: true, annotations: { readOnlyHint: true } },
    );

    const server = createSdkMcpServer({
      name: "db",
      version: "1.0.0",
      tools: [executeTool],
    });

    const messages = Stream.fromAsyncIterable(
      runAgent({
        prompt: question,
        options: {
          systemPrompt: systemPrompt({ typecheck }),
          mcpServers: { db: server },
          allowedTools: ["mcp__db__execute"],
          tools: [],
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

    const state = yield* Ref.make({
      answer: "",
      turns: 0,
      costUsd: undefined as number | undefined,
      stopReason: "error" as StopReason,
      stopDetail: undefined as string | undefined,
      sawResult: false,
    });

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
