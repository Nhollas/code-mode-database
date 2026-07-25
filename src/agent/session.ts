import { query as runAgent, tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { execute, type ExecuteOutcome } from "../harness/execute.ts";
import { disposeTypechecker } from "../harness/typecheck.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";

export interface Attempt {
  n: number;
  code: string;
  outcome: ExecuteOutcome;
  result: string;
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
  /** Called as each attempt completes, for live output. */
  onAttempt?: (attempt: Attempt) => void;
}

export async function ask(question: string, opts: AskOptions = {}): Promise<AskResult> {
  const attempts: Attempt[] = [];
  const started = performance.now();

  const executeTool = tool(
    "execute",
    "Typecheck and run TypeScript against the database. Returns the resulting rows, " +
      "or the compiler errors if the code does not compile (in which case nothing runs).",
    {
      code: z
        .string()
        .describe(
          "TypeScript source. Must be a single `export default query<T>(...)` statement. No imports.",
        ),
    },
    async (args) => {
      const result = await execute(args.code);
      const attempt: Attempt = {
        n: attempts.length + 1,
        code: args.code,
        outcome: result.outcome,
        result: result.message,
        durationMs: result.durationMs,
      };
      attempts.push(attempt);
      opts.onAttempt?.(attempt);

      return {
        content: [{ type: "text", text: result.message }],
        // Marks a failed compile as a failed call rather than as odd-looking
        // data, so the model treats it as something to fix.
        isError: result.outcome !== "ok",
      };
    },
    // Only one tool exists, so deferring its schema behind tool search would
    // just cost a turn to look it up.
    { alwaysLoad: true, annotations: { readOnlyHint: true } },
  );

  const server = createSdkMcpServer({
    name: "db",
    version: "1.0.0",
    tools: [executeTool],
  });

  let answer = "";
  let turns = 0;
  let costUsd: number | undefined;

  try {
    for await (const message of runAgent({
      prompt: question,
      options: {
        systemPrompt: SYSTEM_PROMPT,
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
    })) {
      if (message.type === "result") {
        turns = message.num_turns;
        costUsd = message.total_cost_usd;
        if (message.subtype === "success") answer = message.result;
      }
    }
  } finally {
    disposeTypechecker();
  }

  return {
    question,
    answer,
    attempts,
    turns,
    costUsd,
    wallMs: Math.round(performance.now() - started),
  };
}
