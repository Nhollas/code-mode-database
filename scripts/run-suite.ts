import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ask, type AskResult } from "../src/agent/session.ts";
import { QUESTIONS, type Question } from "../src/questions.ts";
import { PROJECT_ROOT } from "../src/harness/typecheck.ts";

// Runs the whole question set and writes a transcript. This calls the model once
// per question (plus a turn per failed compile), so it is the expensive script.
// Filter with: node scripts/run-suite.ts <id-substring>

const filter = process.argv[2];
const selected = filter ? QUESTIONS.filter((q) => q.id.includes(filter)) : QUESTIONS;

if (selected.length === 0) {
  console.error(`No questions match "${filter}". Known ids: ${QUESTIONS.map((q) => q.id).join(", ")}`);
  process.exit(2);
}

const results: Array<{ question: Question; result: AskResult }> = [];

for (const question of selected) {
  process.stdout.write(`\n[${question.kind}] ${question.id} ... `);
  try {
    const result = await ask(question.text, { model: process.env["MODEL"] });
    results.push({ question, result });

    const rejected = result.attempts.filter((a) => a.outcome === "type-error").length;
    process.stdout.write(
      `${result.attempts.length} attempt(s), ${rejected} rejected by the compiler, ${(result.wallMs / 1000).toFixed(1)}s\n`,
    );
  } catch (error) {
    process.stdout.write(`FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

// --- summary ---------------------------------------------------------------
const firstTryClean = results.filter((r) => r.result.attempts[0]?.outcome === "ok").length;
const everRejected = results.filter((r) => r.result.attempts.some((a) => a.outcome === "type-error")).length;
const recovered = results.filter(
  (r) => r.result.attempts.some((a) => a.outcome === "type-error") && r.result.attempts.at(-1)?.outcome === "ok",
).length;
const totalCost = results.reduce((sum, r) => sum + (r.result.costUsd ?? 0), 0);

console.log(`\n${"=".repeat(74)}`);
console.log("id                        kind         attempts  rejected  turns  outcome");
console.log("-".repeat(74));
for (const { question, result } of results) {
  const rejected = result.attempts.filter((a) => a.outcome === "type-error").length;
  const outcome = result.attempts.at(-1)?.outcome ?? "no attempts";
  console.log(
    `${question.id.padEnd(25)} ${question.kind.padEnd(12)} ${String(result.attempts.length).padStart(8)} ` +
      `${String(rejected).padStart(9)} ${String(result.turns).padStart(6)}  ${outcome}`,
  );
}
console.log("-".repeat(74));
console.log(
  `${results.length} questions · ${firstTryClean} compiled first try · ` +
    `${everRejected} hit a type error · ${recovered} of those recovered · $${totalCost.toFixed(4)}`,
);

const outDir = join(PROJECT_ROOT, "runs");
mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outFile = join(outDir, `${stamp}.json`);
writeFileSync(outFile, JSON.stringify({ ranAt: stamp, results }, null, 2));
console.log(`\nFull transcript: ${outFile}`);
