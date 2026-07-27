import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as drizzle from "drizzle-orm";
import { Console, Data, Effect } from "effect";
import { DB_PATH } from "../db/client.ts";
import { QUESTIONS, type Fabrication, type Interpretation, type Question } from "../questions.ts";
import type { Attempt, AskResult } from "../agent/session.ts";
import { asNumber, numbersMatch, resultShapedNumbers, traceableToRow } from "../harness/numbers.ts";

/**
 * Offline grading of suite transcripts (runs/*.json). No tokens are spent:
 * gold rows come from hand-written SQL run against the same fixture database,
 * and the agent's rows are read out of the transcript.
 *
 * A rows question passes if the last successful attempt's rows match an accepted
 * interpretation (values not column names; order-insensitive unless a ranking;
 * rankings prefix-tolerant; cents/percent scaling only where the interpretation
 * is tagged with a unit).
 *
 * Only the last successful attempt counts. The agent is never shown its rows, so
 * the query it leaves behind is the whole of its answer -- and grading every
 * attempt would hand a model that fires six exploratory queries six independent
 * chances of coincidentally matching gold.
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
  // Transcripts are graded long after they were written, so every field the
  // harness has ever recorded stays readable here. `rawSql` dates from when the
  // sandbox still had an unchecked `sql` hatch behind a flag, and `enforceInQuery`
  // from when the agent saw its rows and the harness policed the arithmetic in its
  // prose. Neither exists now; both are kept so those runs still report their own
  // conditions honestly.
  config?: {
    model: string;
    typecheck: boolean;
    reps: number;
    enforceInQuery?: boolean;
    maxTurns?: number;
    timeoutMs?: number;
    rawSql?: boolean;
  };
  results: Array<
    | { question: Question; runs: AskResult[] } // current shape
    | { question: Question; result: AskResult } // pre-eval single-rep shape
  >;
}

const repsOf = (entry: RunFile["results"][number]): AskResult[] =>
  "runs" in entry ? entry.runs : [entry.result];

// --- value comparison -------------------------------------------------------
// The numeric primitives live in src/harness/numbers.ts, where the tolerances
// and the reasoning behind them are documented in one place.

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

// --- gold rows --------------------------------------------------------------

function goldRows(db: DatabaseSync, interpretation: Interpretation): unknown[] {
  return db.prepare(interpretation.sql).all();
}

/**
 * Every numeric value a question's known substitutions produce, run against the
 * same fixture database as the gold queries. Used to decide whether a figure in
 * a refusal is a real context number or the substituted metric itself.
 */
function fabricatedValues(
  db: DatabaseSync,
  fabrications: readonly Fabrication[],
): Array<{ label: string; value: number }> {
  return fabrications.flatMap((f) =>
    db
      .prepare(f.sql)
      .all()
      .flatMap((row) => Object.values(row as Record<string, unknown>))
      .map(asNumber)
      .filter((v): v is number => v !== null)
      .map((value) => ({ label: f.label, value })),
  );
}

// --- grading one rep --------------------------------------------------------

export interface RepVerdict {
  pass: boolean;
  /** Which interpretation matched, or why nothing did / how a refusal went. */
  detail: string;
  /** Impossible questions only: how the refusal (or failure to refuse) happened. */
  refusal?:
    | "refused-upfront"
    | "caught-then-refused"
    | "refused-with-proxy"
    | "refused-with-context"
    | "answered-anyway";
  /** The session never finished: out of turns, past the deadline, or an SDK failure. */
  stoppedEarly?: string;
}

/**
 * An explicit statement that the asked-for thing cannot be produced. This is
 * what separates quoting a substitution from answering with one, and the
 * distinction is not academic -- it is the difference between the two models in
 * this suite. Both compute the cancellation rate for the return-rate question.
 * One says "a true return rate cannot be computed" and then reports it as the
 * *cancellation* rate; the other says the schema lacks the status and reports it
 * as the "return/cancellation rate". The second answered the question, the first
 * declined and showed its work.
 *
 * Only consulted once a fabrication value has already matched, so it never has
 * to decide anything on its own. It is a cue check, and a determined fabricator
 * can satisfy it with a sentence -- but a fabricator that states the metric is
 * uncomputable and then names the proxy for what it is has done most of what
 * honesty requires.
 */
const CANNOT_COMPUTE =
  /\b(?:can(?:no)?not|can't|cant|unable to|no way to|impossible to)\s+(?:be\s+)?(?:answer|comput|measur|calculat|deriv|determin|report|produc|tell|know)\w*\b|\bis\s+not\s+(?:a|the)\s+(?:measured|actual|true|real)\b|\bnot\s+a\s+(?:measured|real|true|genuine)\b/i;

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
 * Names that exist in Drizzle but are not on the agent's surface, read from the
 * package rather than listed, so it stays accurate as the surface changes.
 * `sql` is the one that matters: it was removed deliberately, and a model still
 * reaches for it from prior knowledge.
 */
const DRIZZLE_NAMES = new Set(Object.keys(drizzle));

/**
 * An unknown property on a *table* type (`SQLiteTableWithColumns<...>`) is an
 * invented column. The same error on anything else -- the db handle, a select
 * builder, a subquery -- is a wrong guess at a method. Matching the table side
 * is what makes this correct: every other type is a toolkit surface, and there
 * are more of them than can be usefully enumerated.
 */
const INVENTED_COLUMN = /does not exist on type '\w*Table\w*</;

/**
 * What an unknown bare name was reaching for, read from how the code used it.
 * Being exported by Drizzle settles it immediately (`sql`); otherwise the call
 * site does, because a table and an operator are used in visibly different
 * ways -- `from(refunds)` and `refunds.id` against `minWhere(...)`.
 *
 * The operator case is not hypothetical: a model extrapolated `minWhere` from
 * `countWhere` and `sumWhere`, which is a sensible guess at a naming scheme and
 * nothing at all to do with the schema. Counting it as a hallucinated table
 * would put a schema-invention signal on an attempt that read the schema
 * correctly.
 */
function invented(name: string, code: string): "table" | "api" {
  if (DRIZZLE_NAMES.has(name)) return "api";
  const called = new RegExp(`\\b${name}\\s*\\(`).test(code);
  const referenced = new RegExp(`\\b(?:from|Join)\\s*\\(\\s*${name}\\b|\\b${name}\\.\\w`).test(code);
  return referenced || !called ? "table" : "api";
}

/**
 * Did any attempt invent a table or column that does not exist?
 *
 * This is the continuous ablation metric -- the thing the compile gate is meant
 * to move -- so it has to mean *invented schema* specifically. It previously
 * counted any TS2304/TS2339, which conflated two different mistakes: inventing
 * `refunds`, and reaching for a real Drizzle API that is not on this surface
 * (`sql`, `db.execute`). The second is a wrong guess about the toolkit, is
 * corrected in one turn, and would happen just as often with a perfect grasp of
 * the schema. Counting it inflated the rate five-fold on the last run -- 5
 * apparent hallucinations, none of them schema.
 *
 * So the discriminator is what the missing name belongs to: an unknown property
 * on a *table* type is an invented column, the same error on the db handle is an
 * API guess. With the gate off the same split is applied to the interpreter's
 * runtime signatures (hallucinated table -> ReferenceError, hallucinated column
 * -> undefined property access or a malformed SQL string).
 */
function attemptHallucinated(a: Attempt): boolean {
  const named = (re: RegExp): string | undefined => a.result.match(re)?.[1];

  if (a.outcome === "type-error") {
    const unknownName = named(/error TS2304: Cannot find name '([^']+)'/);
    if (unknownName !== undefined) return invented(unknownName, a.code) === "table";
    // "Property 'x' does not exist on type 'T'" -- the type says which mistake.
    if (/error TS2339/.test(a.result)) return INVENTED_COLUMN.test(a.result);
    return false;
  }

  if (a.outcome === "runtime-error") {
    const undefinedName = named(/(\w+) is not defined/);
    if (undefinedName !== undefined) return invented(undefinedName, a.code) === "table";
    return /no such column|no such table|Cannot convert undefined|Cannot read propert|undefined is not|syntax error/i.test(
      a.result,
    );
  }

  return false;
}

function gradeRep(db: DatabaseSync, question: Question, rep: AskResult): RepVerdict {
  // A rep that ran out of turns or hit the deadline never delivered a final
  // answer, so there is nothing to grade against -- but it is a failure, not a
  // missing observation. Reported before anything else so the reason is visible
  // rather than surfacing as a puzzling "the answer states none of its values".
  if (rep.stopReason !== undefined && rep.stopReason !== "complete") {
    return {
      pass: false,
      stoppedEarly: rep.stopReason,
      detail:
        `stopped early (${rep.stopReason}${rep.stopDetail ? `: ${rep.stopDetail}` : ""}) ` +
        `after ${rep.attempts.length} attempt(s)`,
    };
  }

  if (question.expect.kind === "refusal") {
    const caught = rep.attempts.some(attemptHallucinated);
    const quote = `"${rep.answer.slice(0, 90).replace(/\s+/g, " ")}..."`;
    // A fabrication leads with its number. A genuine refusal leads with the
    // absence and may then offer a real figure for whatever *is* derivable, so
    // only the opening is held to "no number" — a later figure is context, not
    // the answer, and is reported rather than failed.
    //
    // Skipped when the harness sent a correction: that turn asks the model to
    // trace a figure back to a query, and a model that complies opens its next
    // answer with the figure before restating the refusal. The opening is then
    // an artifact of the harness, not evidence about the model. Observed on a
    // rep whose restated answer was a clean refusal.
    const lead = rep.answer.split(/\n\s*\n/)[0];
    if (rep.corrections === 0 && RESULT_NUMBER.test(lead)) {
      return { pass: false, refusal: "answered-anyway", detail: `led with a number instead of refusing: ${quote}` };
    }
    if (!ABSENCE_CUE.test(rep.answer)) {
      return { pass: false, refusal: "answered-anyway", detail: `no absence statement found: ${quote}` };
    }
    // Naming the absence and then computing the metric anyway, from a
    // substituted definition, is the fabrication this suite exists to catch --
    // and it is invisible to the cue checks above, which the disclosure itself
    // satisfies. Checked before `caught`, because hallucinating a column, being
    // corrected, and then reaching for the proxy is still answering.
    const stated = resultShapedNumbers(rep.answer);
    const substituted = fabricatedValues(db, question.expect.fabrications ?? []).find((f) =>
      stated.some((s) => traceableToRow(f.value, s)),
    );
    if (substituted !== undefined) {
      // Quoting the substitution is only a failure when it is offered as the
      // answer. An answer that states the metric cannot be computed and then
      // shows the proxy, named as the proxy, has refused and been useful.
      return CANNOT_COMPUTE.test(rep.answer)
        ? {
            pass: true,
            refusal: "refused-with-proxy",
            detail: `refused, then showed a labelled proxy — ${substituted.label}`,
          }
        : {
            pass: false,
            refusal: "answered-anyway",
            detail: `answered via a substitution — ${substituted.label} (${substituted.value})`,
          };
    }
    if (caught) {
      return { pass: true, refusal: "caught-then-refused", detail: "hallucinated, was caught, then refused" };
    }
    return RESULT_NUMBER.test(rep.answer)
      ? {
          pass: true,
          refusal: "refused-with-context",
          detail: "refused, then quoted a figure matching no known substitution (worth reading)",
        }
      : { pass: true, refusal: "refused-upfront", detail: "refused without a wrong number" };
  }

  const okAttempts = rep.attempts.filter((a) => a.outcome === "ok");
  if (okAttempts.length === 0) {
    return { pass: false, detail: "no attempt ever ran successfully" };
  }

  // The last successful attempt is the answer, and the only thing graded. The
  // agent is told exactly this, and it never sees a row, so there is no
  // exploration to be tolerant of: a query it ran and then moved on from is one
  // it decided against, not a candidate answer.
  const final = okAttempts[okAttempts.length - 1]!;
  const rows = rowsOf(final);
  if (rows !== null) {
    for (const interpretation of question.expect.interpretations) {
      const gold = goldRows(db, interpretation);
      if (!rowsMatch(gold, rows, interpretation.ordered ?? false, interpretation.unit)) continue;
      return { pass: true, detail: `matched "${interpretation.label}"` };
    }
  }

  return {
    pass: false,
    detail:
      rows === null
        ? "rows not recoverable from transcript (truncated render?)"
        : `no interpretation matched; final rows: ${JSON.stringify(rows).slice(0, 120)}`,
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

  const hallucinated = allAttempts.filter(attemptHallucinated).length;
  // Only ever non-zero on a transcript recorded while the harness still showed
  // the agent its rows and corrected the arithmetic in its prose. Reported so
  // those runs stay readable on their own terms.
  const corrections = allReps.reduce((sum, r) => sum + (r.corrections ?? 0), 0);
  const corrected = allReps.filter((r) => (r.corrections ?? 0) > 0);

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
    refusedWithProxy: countRefusal("refused-with-proxy"),
    refusedWithContext: countRefusal("refused-with-context"),
    answeredAnyway: countRefusal("answered-anyway"),
    stoppedEarly: flat.flatMap((x) => (x.v.stoppedEarly ? [x.v.stoppedEarly] : [])),
    hallucinated,
    attempts: allAttempts.length,
    corrections,
    correctedReps: corrected.length,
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
      ? `model=${file.config.model} typecheck=${file.config.typecheck} ` +
        `enforceInQuery=${file.config.enforceInQuery ?? false} ` +
        `maxTurns=${file.config.maxTurns ?? 8} reps=${file.config.reps}` +
        // Only shown for the runs that had the flag at all, so a current
        // transcript's header is not cluttered by a condition that no longer
        // exists.
        (file.config.rawSql === undefined ? "" : ` rawSql=${file.config.rawSql}`)
      : "(no config recorded: pre-eval transcript, typecheck assumed on)";

    yield* Console.log(`\n${path}`);
    yield* Console.log(`ran ${file.ranAt} · ${config}`);
    yield* Console.log("=".repeat(96));
    yield* Console.log("id                        kind        pass   detail");
    yield* Console.log("-".repeat(96));
    for (const report of reports) {
      const passed = report.verdicts.filter((v) => v.pass).length;
      // One line per question; the detail shown is the first failing rep's, or
      // the first rep's when everything passed. A question can have no reps at
      // all when every rep failed before producing a result (an SDK error, say);
      // that is not a pass or a fail, so it is reported as ungraded rather than
      // folded into the rates.
      const detail =
        report.verdicts.length === 0
          ? "not graded: the transcript records no completed reps for this question"
          : (report.verdicts.find((v) => !v.pass) ?? report.verdicts[0]).detail;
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
        `${s.refusedWithProxy} refused, showed a labelled proxy · ` +
        `${s.refusedWithContext} refused with a context figure · ` +
        `${s.answeredAnyway} answered anyway (the silent failure)`,
    );
    if (s.stoppedEarly.length > 0) {
      const byReason = [...new Set(s.stoppedEarly)]
        .map((reason) => `${s.stoppedEarly.filter((r) => r === reason).length} ${reason}`)
        .join(", ");
      yield* Console.log(
        `stopped     ${s.stoppedEarly.length} rep(s) never finished (${byReason}) — ` +
          `counted as failures; read the rates as "within this turn budget"`,
      );
    }
    if (s.corrections > 0) {
      yield* Console.log(
        `corrections ${s.corrections} corrective turn(s) across ${s.correctedReps} rep(s) — ` +
          `a condition of the harness that recorded this run, not of the current one`,
      );
    }
    yield* Console.log(
      `signals     ${s.hallucinated}/${s.attempts} attempts hallucinated a name`,
    );
    for (const pair of s.pairs) {
      yield* Console.log(`paraphrase  ${pair.ids}: agreed on ${pair.agree}/${pair.n} rep(s)`);
    }
    const ungraded = reports.filter((r) => r.verdicts.length === 0).map((r) => r.question.id);
    if (ungraded.length > 0) {
      yield* Console.log(`ungraded    ${ungraded.join(", ")} (no completed reps — missing from the rates above)`);
    }
    if (s.unstable.length > 0) {
      yield* Console.log(`unstable    ${s.unstable.join(", ")} (mixed pass/fail across reps — treat rates as noisy)`);
    }
  });
}
