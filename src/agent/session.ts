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

export interface AskResult {
  question: string;
  answer: string;
  attempts: Attempt[];
  turns: number;
  costUsd?: number;
  wallMs: number;
}

export interface AskOptions {
  model?: string;
  maxTurns?: number;
  /**
   * When false, the compile gate is off (and the prompt says so): the eval
   * baseline for measuring what the typechecker actually buys.
   */
  typecheck?: boolean;
  /** Run as each attempt completes, for live output. */
  onAttempt?: (attempt: Attempt) => Effect.Effect<void>;
}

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
        ? "Typecheck and run TypeScript against the database. Returns the resulting rows, " +
            "or the compiler errors if the code does not compile (in which case nothing runs)."
        : "Run TypeScript against the database. Returns the resulting rows, or the error " +
            "if the code fails.",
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
          maxTurns: opts.maxTurns ?? 8,
          model: opts.model ?? "sonnet",
        },
      }),
      (cause) =>
        new AgentError({
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    );

    const initial: { answer: string; turns: number; costUsd: number | undefined } = {
      answer: "",
      turns: 0,
      costUsd: undefined,
    };
    const outcome = yield* Stream.runFold(
      messages,
      initial,
      (acc, message) =>
        message.type === "result"
          ? {
              answer: message.subtype === "success" ? message.result : acc.answer,
              turns: message.num_turns,
              costUsd: message.total_cost_usd,
            }
          : acc,
    );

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
