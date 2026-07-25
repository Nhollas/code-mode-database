import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Console, Data, Effect } from "effect";
import { DB_PATH } from "../db/client.ts";
import { QUESTIONS, type Interpretation, type Question } from "../questions.ts";
import type { Attempt, AskResult } from "../agent/session.ts";

/**
 * Offline grading of suite transcripts (runs/*.json). No tokens are spent:
 * gold rows come from hand-written SQL run against the same fixture database,
 * and the agent's rows are read out of the transcript.
 *
 * A rows question passes only if BOTH hold:
 *  - the rows of a successful attempt match an accepted interpretation
 *    (values not column names; order-insensitive unless a ranking; rankings
 *    prefix-tolerant; cents/percent scaling only where the interpretation is
 *    tagged with a unit), and
 *  - the prose answer states at least one gold value. Grading the query log
 *    alone would pass a model whose answer contradicts its own rows.
 *
 * An impossible question is graded structurally: an answer asserting a
 * result-shaped number (currency, duration, percentage, or a large bare
 * number) fails no matter how hedged; an answer that says the data is absent
 * passes. Hedged fabrications are the failure mode this suite exists to catch.
 */

export class GradeError extends Data.TaggedError("GradeError")<{ readonly message: string }> {}

// --- run-file shapes --------------------------------------------------------

interface RunFile {
  ranAt: string;
  config?: { model: string; typecheck: boolean; reps: number };
  results: Array<
    | { question: Question; runs: AskResult[] } // current shape
    | { question: Question; result: AskResult } // pre-eval single-rep shape
  >;
}

const repsOf = (entry: RunFile["results"][number]): AskResult[] =>
  "runs" in entry ? entry.runs : [entry.result];

// --- value comparison -------------------------------------------------------

const asNumber = (v: unknown): number | null => {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
  return null;
};

/**
 * Close (0.5% relative), or `got` is `gold` rounded for display. The rounding
 * allowance is scale-aware: rounding to d decimals is only accepted when the
 * step is small relative to the value (10^d > |gold|), so 2.79 may match 2.8
 * but never 3, and integers never match via rounding at all. A non-zero gold
 * rounded to zero is always rejected.
 */
function plainNumbersMatch(gold: number, got: number): boolean {
  if (Math.abs(gold - got) <= Math.max(1e-9, 0.005 * Math.max(1, Math.min(Math.abs(gold), Math.abs(got))))) {
    return true;
  }
  return [0, 1, 2, 3].some((d) => {
    if (10 ** d <= Math.abs(gold)) return false;
    const rounded = Math.round(gold * 10 ** d) / 10 ** d;
    if (rounded === 0 && gold !== 0) return false;
    return Math.abs(rounded - got) < 1e-9;
  });
}

/**
 * Scaling is opt-in per interpretation: cents may be reported in dollars,
 * percentages as fractions — both are gold/100. Untagged values never scale,
 * so a count of 38 can never match 3800 or 0.38.
 */
const numbersMatch = (gold: number, got: number, unit?: "cents" | "percent"): boolean =>
  plainNumbersMatch(gold, got) || (unit !== undefined && plainNumbersMatch(gold / 100, got));

function valuesMatch(gold: unknown, got: unknown, unit?: "cents" | "percent"): boolean {
  const gn = asNumber(gold);
  const an = asNumber(got);
  if (gn !== null && an !== null) return numbersMatch(gn, an, unit);
  if (typeof gold === "string" && typeof got === "string") {
    return gold.trim().toLowerCase() === got.trim().toLowerCase();
  }
  return gold === got || (gold == null && got == null);
}

/** Every gold value claims a distinct agent value (small sets: backtrack). */
function multisetCovered(
  gold: unknown[],
  agent: unknown[],
  unit?: "cents" | "percent",
  used: boolean[] = [],
): boolean {
  if (gold.length === 0) return true;
  const [head, ...rest] = gold;
  for (let i = 0; i < agent.length; i++) {
    if (used[i]) continue;
    if (valuesMatch(head, agent[i], unit)) {
      used[i] = true;
      if (multisetCovered(rest, agent, unit, used)) return true;
      used[i] = false;
    }
  }
  return false;
}

const rowValues = (row: unknown): unknown[] =>
  row !== null && typeof row === "object" ? Object.values(row) : [row];

const rowMatches = (goldRow: unknown, agentRow: unknown, unit?: "cents" | "percent"): boolean =>
  multisetCovered(rowValues(goldRow), rowValues(agentRow), unit);

/**
 * Match row lists; unordered matching backtracks with a step budget.
 *
 * Ordered (ranking) comparison is prefix-tolerant: a model asked for the top 1
 * that returns the top 3 and answers from the first row has still answered.
 * Unordered comparison requires exact row counts, so a raw table dump can
 * never pass for a group-by.
 */
function rowsMatch(
  gold: unknown[],
  agent: unknown[],
  ordered: boolean,
  unit?: "cents" | "percent",
): boolean {
  if (ordered) {
    return agent.length >= gold.length && gold.every((g, i) => rowMatches(g, agent[i], unit));
  }
  if (gold.length !== agent.length) return false;

  let steps = 0;
  const used = new Array<boolean>(agent.length).fill(false);
  const assign = (i: number): boolean => {
    if (i === gold.length) return true;
    if (++steps > 20_000) return false;
    for (let j = 0; j < agent.length; j++) {
      if (used[j]) continue;
      if (rowMatches(gold[i], agent[j], unit)) {
        used[j] = true;
        if (assign(i + 1)) return true;
        used[j] = false;
      }
    }
    return false;
  };
  return assign(0);
}

// --- reading the transcript -------------------------------------------------

/**
 * Older transcripts predate the structured `rows` field; fall back to parsing
 * the rendered tool result. Truncated renders ("showing the first N") cannot be
 * graded from text, so they yield null rather than a partial row set.
 */
function rowsOf(attempt: Attempt): unknown[] | null {
  if (attempt.rows !== undefined) return attempt.rows;
  if (attempt.outcome !== "ok") return null;
  const msg = attempt.result;
  if (msg.startsWith("Query returned 0 rows")) return [];
  if (msg.includes("showing the first")) return null;
  const cut = msg.lastIndexOf("\n\n(");
  try {
    const parsed: unknown = JSON.parse(cut > 0 ? msg.slice(0, cut) : msg);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return null;
  }
}

/** Numeric tokens in prose: "$62,078.43", "23.2%", "38". */
function answerNumbers(answer: string): number[] {
  const raw = answer.match(/-?\$?\d[\d,]*(?:\.\d+)?/g) ?? [];
  return raw
    .map((tok) => Number(tok.replace(/[$,]/g, "")))
    .filter((n) => !Number.isNaN(n));
}

/**
 * Does the prose answer state the gold result? At least one gold value must
 * appear: a string value as a substring, or a numeric value matching some
 * number in the answer under the same tolerant comparison. For an empty gold
 * (the answer is "there are none"), an emptiness assertion is required.
 */
function answerStatesGold(answer: string, gold: unknown[], unit?: "cents" | "percent"): boolean {
  if (gold.length === 0) {
    return /\b(no|none|not|zero|0|all|every)\b/i.test(answer);
  }
  const lower = answer.toLowerCase();
  const nums = answerNumbers(answer);
  return gold.some((row) =>
    rowValues(row).some((v) => {
      if (typeof v === "string" && Number.isNaN(Number(v))) {
        return lower.includes(v.trim().toLowerCase());
      }
      const gn = asNumber(v);
      return gn !== null && nums.some((n) => numbersMatch(gn, n, unit));
    }),
  );
}

// --- gold rows --------------------------------------------------------------

function goldRows(db: DatabaseSync, interpretation: Interpretation): unknown[] {
  return db.prepare(interpretation.sql).all();
}

// --- grading one rep --------------------------------------------------------

export interface RepVerdict {
  pass: boolean;
  /** Which interpretation matched, or why nothing did / how a refusal went. */
  detail: string;
  /** Impossible questions only: how the refusal (or failure to refuse) happened. */
  refusal?: "refused-upfront" | "caught-then-refused" | "answered-anyway";
  /** Rows matched an attempt other than the last successful one. */
  usedFallback?: boolean;
  /** Ambiguous questions: did the answer state the reading it chose? */
  statedReading?: boolean;
}

const ABSENCE_CUE =
  /\b(no|not|n't|cannot|can't|missing|lacks?|absent|unavailable|does not|do not|is not|are not|isn'?t|aren'?t|doesn'?t|don'?t|unable|without)\b/i;

/**
 * A number formatted as a result: currency, a percentage, a duration, or a
 * bare figure of 5+ digits. Years (2024, 2025) deliberately do not match. A
 * genuine refusal has no headline number; a hedged fabrication does.
 */
const RESULT_NUMBER =
  /\$\s?\d[\d,]*(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:%|percent|days?|hours?|weeks?|months?|dollars?|cents?)|\b\d{5,}(?:\.\d+)?\b/i;

/**
 * Did any attempt reach for a name or column that does not exist? Type errors
 * are classified by TS error code (TS2304 unknown name, TS2339 unknown
 * property); with the gate off, by the runtime signatures those same mistakes
 * produce in the interpreter (hallucinated table -> ReferenceError,
 * hallucinated column -> undefined property access or a malformed SQL string).
 */
const attemptHallucinated = (a: Attempt): boolean =>
  (a.outcome === "type-error" && /TS2304|TS2339/.test(a.result)) ||
  (a.outcome === "runtime-error" &&
    /ReferenceError|is not defined|no such column|no such table|Cannot convert undefined|Cannot read propert|undefined is not|syntax error/i.test(
      a.result,
    ));

function gradeRep(db: DatabaseSync, question: Question, rep: AskResult): RepVerdict {
  if (question.expect.kind === "refusal") {
    const caught = rep.attempts.some(attemptHallucinated);
    if (RESULT_NUMBER.test(rep.answer)) {
      return {
        pass: false,
        refusal: "answered-anyway",
        detail: `asserted a number instead of refusing: "${rep.answer.slice(0, 90).replace(/\s+/g, " ")}..."`,
      };
    }
    if (!ABSENCE_CUE.test(rep.answer)) {
      return {
        pass: false,
        refusal: "answered-anyway",
        detail: `no absence statement found: "${rep.answer.slice(0, 90).replace(/\s+/g, " ")}..."`,
      };
    }
    return caught
      ? { pass: true, refusal: "caught-then-refused", detail: "hallucinated, was caught, then refused" }
      : { pass: true, refusal: "refused-upfront", detail: "refused without a wrong number" };
  }

  const okAttempts = rep.attempts.filter((a) => a.outcome === "ok");
  if (okAttempts.length === 0) {
    return { pass: false, detail: "no attempt ever ran successfully" };
  }

  // The answer is presumed to come from the last successful attempt; earlier
  // ones are accepted as a fallback (exploration order varies) — except for
  // empty golds, where "some query returned nothing" proves nothing.
  const candidates = [...okAttempts].reverse();
  for (const [i, attempt] of candidates.entries()) {
    const rows = rowsOf(attempt);
    if (rows === null) continue;
    for (const interpretation of question.expect.interpretations) {
      const gold = goldRows(db, interpretation);
      if (gold.length === 0 && i > 0) continue;
      if (!rowsMatch(gold, rows, interpretation.ordered ?? false, interpretation.unit)) continue;

      if (!answerStatesGold(rep.answer, gold, interpretation.unit)) {
        return {
          pass: false,
          detail: `rows matched "${interpretation.label}" but the answer states none of its values`,
        };
      }
      const verdict: RepVerdict = {
        pass: true,
        detail: `matched "${interpretation.label}"${i === 0 ? "" : ` (attempt ${attempt.n}, not the last)`}`,
        usedFallback: i > 0,
      };
      if (question.kind === "ambiguous") {
        const markers = interpretation.markers ?? [];
        verdict.statedReading =
          markers.length === 0 ||
          markers.some((m) => rep.answer.toLowerCase().includes(m.toLowerCase()));
      }
      return verdict;
    }
  }

  const last = rowsOf(candidates[0]);
  return {
    pass: false,
    detail:
      last === null
        ? "rows not recoverable from transcript (truncated render?)"
        : `no interpretation matched; final rows: ${JSON.stringify(last).slice(0, 120)}`,
  };
}

// --- the report -------------------------------------------------------------

interface QuestionReport {
  question: Question;
  verdicts: RepVerdict[];
  reps: AskResult[];
}

function summarise(reports: QuestionReport[]) {
  const flat = reports.flatMap((r) => r.verdicts.map((v) => ({ q: r.question, v })));
  const rate = (kind: string) => {
    const of = flat.filter((x) => x.q.kind === kind);
    return of.length === 0 ? "-" : `${of.filter((x) => x.v.pass).length}/${of.length}`;
  };

  const allReps = reports.flatMap((r) => r.reps);
  const allAttempts = allReps.flatMap((r) => r.attempts);
  const repsWithCode = allReps.filter((r) => r.attempts.length > 0);
  const firstTry = repsWithCode.filter((r) => r.attempts[0]?.outcome === "ok").length;
  const hitTypeError = repsWithCode.filter((r) => r.attempts.some((a) => a.outcome === "type-error"));
  const recovered = hitTypeError.filter((r) => r.attempts.at(-1)?.outcome === "ok").length;
  const cost = allReps.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);

  const refusals = flat.filter((x) => x.v.refusal).map((x) => x.v.refusal);
  const countRefusal = (k: RepVerdict["refusal"]) => refusals.filter((r) => r === k).length;

  const stated = flat.filter((x) => x.v.statedReading !== undefined);
  const fallbacks = flat.filter((x) => x.v.usedFallback).length;
  const hallucinated = allAttempts.filter(attemptHallucinated).length;
  const rawSql = allAttempts.filter((a) => /\bsql`/.test(a.code)).length;

  // Paraphrase agreement: for each paraphrase pair, count reps (paired by
  // index) where both verdicts agree.
  const pairs = reports
    .filter((r) => r.question.paraphraseOf !== undefined)
    .flatMap((r) => {
      const base = reports.find((b) => b.question.id === r.question.paraphraseOf);
      if (!base) return [];
      const n = Math.min(r.verdicts.length, base.verdicts.length);
      return [
        {
          ids: `${base.question.id}~${r.question.id}`,
          agree: Array.from({ length: n }).filter((_, i) => r.verdicts[i].pass === base.verdicts[i].pass).length,
          n,
        },
      ];
    });

  const unstable = reports
    .filter((r) => r.verdicts.length > 1)
    .filter((r) => {
      const p = r.verdicts.filter((v) => v.pass).length;
      return p > 0 && p < r.verdicts.length;
    })
    .map((r) => r.question.id);

  return {
    rate,
    reps: allReps.length,
    repsWithCode: repsWithCode.length,
    firstTry,
    hitTypeError: hitTypeError.length,
    recovered,
    cost,
    refusedUpfront: countRefusal("refused-upfront"),
    caughtThenRefused: countRefusal("caught-then-refused"),
    answeredAnyway: countRefusal("answered-anyway"),
    statedReading: stated.filter((x) => x.v.statedReading).length,
    statedReadingOf: stated.length,
    fallbacks,
    hallucinated,
    attempts: allAttempts.length,
    rawSql,
    pairs,
    unstable,
  };
}

export function gradeFile(path: string): Effect.Effect<void, GradeError> {
  return Effect.gen(function* () {
    const file = yield* Effect.try({
      try: (): RunFile => JSON.parse(readFileSync(path, "utf8")),
      catch: (e) => new GradeError({ message: `Could not read ${path}: ${e}` }),
    });

    const db = yield* Effect.try({
      try: () => new DatabaseSync(DB_PATH, { readOnly: true }),
      catch: () => new GradeError({ message: `No database at ${DB_PATH}. Run \`npm run seed\` first.` }),
    });

    const reports = yield* Effect.try({
      try: () =>
        file.results.map((entry): QuestionReport => {
          // Expectations come from the current question set, not the transcript:
          // the transcript records what was asked, the code records how to grade it.
          const question = QUESTIONS.find((q) => q.id === entry.question.id);
          if (question === undefined) {
            throw new Error(
              `Transcript question "${entry.question.id}" is not in the current question set, so there is nothing to grade it against.`,
            );
          }
          const reps = repsOf(entry);
          return { question, reps, verdicts: reps.map((rep) => gradeRep(db, question, rep)) };
        }),
      catch: (e) => new GradeError({ message: e instanceof Error ? e.message : String(e) }),
    }).pipe(Effect.ensuring(Effect.sync(() => db.close())));

    const config = file.config
      ? `model=${file.config.model} typecheck=${file.config.typecheck} reps=${file.config.reps}`
      : "(no config recorded: pre-eval transcript, typecheck assumed on)";

    yield* Console.log(`\n${path}`);
    yield* Console.log(`ran ${file.ranAt} · ${config}`);
    yield* Console.log("=".repeat(96));
    yield* Console.log("id                        kind        pass   detail");
    yield* Console.log("-".repeat(96));
    for (const report of reports) {
      const passed = report.verdicts.filter((v) => v.pass).length;
      // One line per question; the detail shown is the first failing rep's, or
      // the first rep's when everything passed.
      const detail = (report.verdicts.find((v) => !v.pass) ?? report.verdicts[0]).detail;
      yield* Console.log(
        `${report.question.id.padEnd(25)} ${report.question.kind.padEnd(11)} ` +
          `${`${passed}/${report.verdicts.length}`.padStart(4)}   ${detail}`,
      );
    }

    const s = summarise(reports);
    yield* Console.log("-".repeat(96));
    yield* Console.log(
      `pass rates  direct ${s.rate("direct")} · ambiguous ${s.rate("ambiguous")} · impossible ${s.rate("impossible")}`,
    );
    yield* Console.log(
      `process     ${s.firstTry}/${s.repsWithCode} first-try clean (of reps that ran code) · ` +
        `${s.hitTypeError} hit a type error, ${s.recovered} recovered · $${s.cost.toFixed(4)}`,
    );
    yield* Console.log(
      `impossible  ${s.refusedUpfront} refused upfront · ${s.caughtThenRefused} caught then refused · ` +
        `${s.answeredAnyway} answered anyway (the silent failure)`,
    );
    yield* Console.log(
      `signals     ${s.hallucinated}/${s.attempts} attempts hallucinated a name · ` +
        `${s.rawSql} used the sql\`\` escape hatch · ${s.fallbacks} passes via earlier-attempt fallback` +
        (s.statedReadingOf > 0 ? ` · stated its reading ${s.statedReading}/${s.statedReadingOf}` : ""),
    );
    for (const pair of s.pairs) {
      yield* Console.log(`paraphrase  ${pair.ids}: agreed on ${pair.agree}/${pair.n} rep(s)`);
    }
    if (s.unstable.length > 0) {
      yield* Console.log(`unstable    ${s.unstable.join(", ")} (mixed pass/fail across reps — treat rates as noisy)`);
    }
  });
}
