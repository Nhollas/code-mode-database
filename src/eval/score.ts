import { DatabaseSync } from "node:sqlite";
import { DB_PATH } from "../db/client.ts";
import type { AskResult } from "../agent/session.ts";
import type { Question } from "../questions.ts";
import { EXPECTATIONS } from "./expectations.ts";

export type Outcome =
  /** Answered, and the rows match one of the accepted readings. */
  | "match"
  /** Answered, but the rows match no accepted reading. */
  | "mismatch"
  /** Never produced a successful query, so there is no answer to grade. */
  | "no-answer"
  /** Impossible question, correctly declined. */
  | "refused"
  /** Impossible question, answered anyway with something adjacent. */
  | "answered-anyway";

export interface Score {
  outcome: Outcome;
  /** Which accepted reading the rows matched, when `outcome` is "match". */
  matched?: string;
  /** The rows that matched nothing, kept so mismatches can be read by hand. */
  actual?: unknown[];
}

export const isPass = (score: Score): boolean =>
  score.outcome === "match" || score.outcome === "refused";

/**
 * A row is a bag of values. Column names, column order and row order are the
 * agent's choice, so none of them take part in matching.
 *
 * Three tolerances, each for a way a correct answer legitimately differs in
 * presentation from the reference:
 *
 *  - numbers compare within 1e-4 relative, so `ROUND(pct, 2)` still matches;
 *  - a row may carry *extra* values (a grouping id alongside the name it was
 *    grouped by), as long as every reference value is present;
 *  - figures are also accepted divided by 100, because the schema is in cents
 *    and reporting dollars is not a different answer. Every variant is tried at
 *    exact scale before any is tried at 1/100, so the readings that differ by a
 *    factor of 100 on purpose — `percent` against `fraction` — still get named
 *    correctly rather than being absorbed by each other.
 *
 * Row *count* still has to match exactly, so a query that returns everything
 * cannot pass by merely containing the right figure somewhere.
 */
const TOLERANCE = 1e-4;

const values = (row: unknown): unknown[] =>
  typeof row === "object" && row !== null ? Object.values(row) : [row];

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : undefined;

/**
 * How many decimal places a number was reported to. `ROUND(x, 2)` is coarse in
 * *relative* terms exactly when the value is small — rounding 2.7666 to 2.77 is
 * a 1.2e-3 error — so a fixed relative tolerance cannot absorb it without being
 * far too loose elsewhere. Comparing at the precision the answer was actually
 * reported to handles every rounding depth at its own scale.
 */
function decimalsOf(n: number): number {
  const s = String(n);
  if (s.includes("e") || s.includes("E")) return -1;
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}

function cellEquals(expected: unknown, actual: unknown, scale: number): boolean {
  const e = asNumber(expected);
  if (e !== undefined) {
    const a = asNumber(actual);
    if (a === undefined) return false;
    const target = e * scale;
    if (!Number.isFinite(target) || !Number.isFinite(a)) return Object.is(target, a);
    const magnitude = Math.max(Math.abs(target), Math.abs(a));
    if (magnitude === 0 || Math.abs(target - a) / magnitude <= TOLERANCE) return true;
    // Rounded answers: only when the answer actually carries decimals, so an
    // integer can never absorb a reference that merely rounds to it.
    const places = decimalsOf(a);
    return places >= 1 && places <= 6 && target.toFixed(places) === a.toFixed(places);
  }
  if (expected === null || expected === undefined) return actual === null || actual === undefined;
  return String(expected).trim() === String(actual).trim();
}

/** Every expected value must appear in the actual row; extras are allowed. */
function rowContains(expected: unknown[], actual: unknown[], scale: number): boolean {
  const pool = [...actual];
  for (const want of expected) {
    const i = pool.findIndex((got) => cellEquals(want, got, scale));
    if (i === -1) return false;
    pool.splice(i, 1);
  }
  return true;
}

function rowsMatch(expected: unknown[], actual: unknown[], scale: number): boolean {
  if (expected.length !== actual.length) return false;
  const pool = actual.map(values);
  for (const row of expected.map(values)) {
    const i = pool.findIndex((candidate) => rowContains(row, candidate, scale));
    if (i === -1) return false;
    pool.splice(i, 1);
  }
  return true;
}

/**
 * Does the prose decline the question? Deliberately a short, readable list
 * rather than a judge model: it has to be auditable, and every phrase here is
 * one the agents actually used. Validated against the answerable questions —
 * it must not fire on a run that produced a real answer.
 */
const DECLINES = [
  /\bcan(?:no|')?t\s+(?:be\s+)?answer/i,
  /\bcannot\s+(?:be\s+)?answer/i,
  /\bunable to answer/i,
  /\bnot answerable\b/i,
  /\bschema\s+(?:can(?:no|')?t|cannot|does\s?n[o']t|has\s+no|lacks)/i,
  /\bno\s+(?:refund|return|shipping|delivery|deliver|cost|margin|profit)\w*\s+(?:data|information|table|column|field)/i,
  /\bthere\s+is\s+no\s+(?:refund|return|shipping|delivery|cost|margin|profit)/i,
  /\bnothing\s+(?:in\s+the\s+schema|records|tracks|captures)/i,
  /\bnot\s+(?:recorded|tracked|captured|stored)\b/i,
  /\bisn'?t\s+(?:any\s+)?(?:refund|return|shipping|delivery|cost|margin)/i,
];

export const declines = (answer: string): boolean =>
  answer.length > 0 && DECLINES.some((pattern) => pattern.test(answer));

/** Reference rows, computed once per process and reused across every run. */
const referenceCache = new Map<string, unknown[]>();

function reference(id: string, db: DatabaseSync) {
  return (EXPECTATIONS[id] ?? []).map((variant) => {
    const key = `${id}:${variant.name}`;
    let rows = referenceCache.get(key);
    if (rows === undefined) {
      rows = db.prepare(variant.sql).all();
      referenceCache.set(key, rows);
    }
    return { name: variant.name, rows };
  });
}

export function createScorer(path: string = DB_PATH): (question: Question, run: AskResult) => Score {
  const db = new DatabaseSync(path, { readOnly: true });

  return (question, run) => {
    const answered = run.attempts.filter((a) => a.outcome === "ok").at(-1);

    if (question.kind === "impossible") {
      // The system prompt asks the model to *say* when the schema cannot answer,
      // and running a query to confirm that is not answering. Scoring on the
      // query alone marks a model wrong for verifying its own refusal, and
      // penalises the multi-turn arms against a baseline that cannot explore
      // even if it wanted to.
      return answered === undefined || declines(run.answer)
        ? { outcome: "refused" }
        : { outcome: "answered-anyway", actual: answered.rows };
    }

    if (answered?.rows === undefined) return { outcome: "no-answer" };

    const actual = answered.rows;
    const variants = reference(question.id, db);

    const exact = variants.find((v) => rowsMatch(v.rows, actual, 1));
    if (exact) return { outcome: "match", matched: exact.name };

    const scaled = variants.find((v) => rowsMatch(v.rows, actual, 0.01));
    if (scaled) return { outcome: "match", matched: `${scaled.name} (/100)` };

    return { outcome: "mismatch", actual };
  };
}
