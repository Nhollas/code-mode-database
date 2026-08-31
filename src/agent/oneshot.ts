import { query as runAgent } from "@anthropic-ai/claude-agent-sdk";
import { Duration, Effect, Ref, Stream } from "effect";
import { runSql } from "../db/client.ts";
import { AgentError, type AskOptions, type AskResult, type Attempt, type StopReason } from "./session.ts";
import { sqlOneshotPrompt } from "./prompt.ts";

const SQL_BLOCK = /```sql\s*([\s\S]*?)```/i;
const ANY_BLOCK = /```\s*([\s\S]*?)```/;

/** The model emits no fenced block when it declines, which is how a refusal reads. */
function extractSql(answer: string): string | undefined {
  const match = SQL_BLOCK.exec(answer) ?? ANY_BLOCK.exec(answer);
  const sql = match?.[1]?.trim();
  return sql ? sql : undefined;
}

/**
 * The no-feedback baseline: one turn, no tools, no compiler, no execution
 * result fed back. The query is run once afterwards purely so the scorer has
 * rows to grade — the model never learns whether it worked.
 */
export function askOneshot(
  question: string,
  opts: Pick<AskOptions, "model" | "timeoutMs"> = {},
): Effect.Effect<AskResult, AgentError> {
  const session = Effect.gen(function* () {
    const messages = Stream.fromAsyncIterable(
      runAgent({
        prompt: question,
        options: {
          systemPrompt: sqlOneshotPrompt(),
          mcpServers: {},
          allowedTools: [],
          tools: [],
          settingSources: [],
          maxTurns: 1,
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
    });

    yield* Stream.runForEach(messages, (message) =>
      Effect.gen(function* () {
        if (message.type !== "result") return;
        yield* Ref.update(state, (s) => ({
          ...s,
          answer: message.subtype === "success" ? message.result : s.answer,
          turns: message.num_turns,
          costUsd: message.total_cost_usd,
          stopReason: (message.subtype === "success" ? "complete" : "error") as StopReason,
          stopDetail:
            message.subtype === "success" ? undefined : (message.errors?.join("; ") ?? message.subtype),
        }));
      }),
    ).pipe(
      Effect.timeoutTo({
        duration: Duration.millis(opts.timeoutMs ?? 180_000),
        onTimeout: () =>
          Ref.update(state, (s) => ({ ...s, stopReason: "timeout" as StopReason })),
        onSuccess: () => Effect.void,
      }),
      Effect.flatten,
    );

    const outcome = yield* Ref.get(state);
    const sql = extractSql(outcome.answer);
    if (sql === undefined) return { ...outcome, attempts: [] };

    const attempt = yield* Effect.sync(() => {
      const started = performance.now();
      try {
        const rows = runSql(sql);
        return {
          n: 1,
          code: sql,
          outcome: "ok",
          result: `Query ran. It returned ${rows.length} row(s).`,
          rows,
          durationMs: Math.round(performance.now() - started),
        } satisfies Attempt;
      } catch (error) {
        return {
          n: 1,
          code: sql,
          outcome: "runtime-error",
          result: error instanceof Error ? error.message : String(error),
          durationMs: Math.round(performance.now() - started),
        } satisfies Attempt;
      }
    });

    return { ...outcome, attempts: [attempt] };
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
