import { existsSync } from "node:fs";
import { ask } from "./agent/session.ts";
import { DB_PATH } from "./db/client.ts";

// Ask one question and print every attempt the agent makes, so the compile
// failures and recoveries are visible rather than hidden inside the loop.

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;

const question = process.argv.slice(2).join(" ").trim();
if (!question) {
  console.error(`usage: node src/cli.ts "<question about the shop database>"`);
  process.exit(2);
}

if (!existsSync(DB_PATH)) {
  console.error(red(`No database at ${DB_PATH}. Run \`npm run seed\` first.`));
  process.exit(2);
}

const badge: Record<string, string> = {
  ok: green("ok"),
  "type-error": red("type error"),
  "runtime-error": yellow("runtime error"),
};

console.log(`\n${bold("Q:")} ${question}\n`);

// The SDK surfaces failures as thrown errors, and an uncaught one makes Node
// print the offending line of its bundled source -- several thousand characters
// of minified JavaScript that buries the actual message.
process.on("uncaughtException", (error) => {
  console.error(red(`\n${describeFailure(error)}`));
  process.exit(1);
});

function describeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/authenticat|OAuth|login/i.test(message)) {
    return (
      `Not authenticated with Claude.\n\n` +
      `  Run \`claude auth login\` in a terminal, then try again.\n\n` +
      `(underlying error: ${message})`
    );
  }
  return `Agent run failed: ${message}`;
}

const result = await ask(question, {
  model: process.env["MODEL"],
  onAttempt(attempt) {
    console.log(dim("─".repeat(72)));
    console.log(`${bold(`attempt ${attempt.n}`)}  ${badge[attempt.outcome]}  ${dim(`${attempt.durationMs}ms`)}`);
    console.log(dim("─".repeat(72)));
    console.log(attempt.code.trim());
    console.log(dim("· · ·"));
    // Successful results are already summarised in the final answer; failures are
    // the interesting part, so show those in full.
    const body = attempt.outcome === "ok" ? attempt.result.split("\n").slice(0, 8).join("\n") : attempt.result;
    console.log(dim(body));
    console.log();
  },
});

console.log(dim("═".repeat(72)));
console.log(`${bold("A:")} ${result.answer}\n`);

const failed = result.attempts.filter((a) => a.outcome !== "ok").length;
console.log(
  dim(
    `${result.attempts.length} attempt(s), ${failed} rejected before running · ` +
      `${result.turns} turns · ${(result.wallMs / 1000).toFixed(1)}s` +
      (result.costUsd !== undefined ? ` · $${result.costUsd.toFixed(4)}` : ""),
  ),
);
