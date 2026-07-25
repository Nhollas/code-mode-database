import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { typecheck, formatDiags, PROJECT_ROOT } from "./typecheck.ts";

const QUERY_FILE = join(PROJECT_ROOT, "sandbox/query.ts");
const RUNNER = join(PROJECT_ROOT, "sandbox/runner.ts");
const DB_PATH = join(PROJECT_ROOT, "data/shop.db");

const TIMEOUT_MS = 5_000;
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

function runChild(): Promise<{ stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        // Node's permission model. It confines the filesystem; it does not
        // restrict network access, so this is a fence rather than a true sandbox.
        "--permission",
        `--allow-fs-read=${PROJECT_ROOT}`,
        RUNNER,
        QUERY_FILE,
        DB_PATH,
      ],
      { cwd: PROJECT_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);

    child.on("close", () => {
      clearTimeout(timer);
      resolve({ stdout, stderr, timedOut });
    });
  });
}

/**
 * Typechecks agent-authored code and, only if it compiles, runs it.
 *
 * The compile step is a gate rather than a separate capability: the agent cannot
 * skip it, and a failure comes back through the same channel as any other result.
 */
export async function execute(code: string): Promise<ExecuteResult> {
  const started = performance.now();
  const since = () => Math.round(performance.now() - started);

  writeFileSync(QUERY_FILE, code);

  const diags = typecheck(QUERY_FILE, code);
  if (diags.length > 0) {
    return {
      outcome: "type-error",
      durationMs: since(),
      message:
        `Code did not compile, so it was not run. ${diags.length} type error` +
        `${diags.length === 1 ? "" : "s"}:\n\n${formatDiags(QUERY_FILE, diags)}`,
    };
  }

  const { stdout, stderr, timedOut } = await runChild();

  if (timedOut) {
    return {
      outcome: "runtime-error",
      durationMs: since(),
      message: `Query exceeded the ${TIMEOUT_MS}ms time limit and was killed.`,
    };
  }

  let parsed: { ok: boolean; rows?: unknown[]; error?: string };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    return {
      outcome: "runtime-error",
      durationMs: since(),
      message: `The sandbox produced no parseable result.\n${stderr.trim() || stdout.trim()}`,
    };
  }

  if (!parsed.ok) {
    return {
      outcome: "runtime-error",
      durationMs: since(),
      message: `Code compiled but threw at runtime:\n${parsed.error}`,
    };
  }

  const rows = Array.isArray(parsed.rows) ? parsed.rows : [parsed.rows];
  return {
    outcome: "ok",
    durationMs: since(),
    rows,
    rowCount: rows.length,
    message: renderRows(rows),
  };
}
