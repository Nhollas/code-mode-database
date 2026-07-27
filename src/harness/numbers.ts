/**
 * Tolerant numeric comparison for the offline grader (src/eval/grade.ts).
 *
 * Two jobs, and they want different tolerances: deciding whether a query's rows
 * match the gold rows, and deciding whether a refusal quietly reports a
 * substituted metric as the answer. Both live here so the tolerances are
 * written down once, next to the reasoning for them.
 *
 * The agent no longer sees its rows, so nothing in the loop compares numbers --
 * every caller here runs after the fact, against a saved transcript.
 */

export const asNumber = (v: unknown): number | null => {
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
  if (
    Math.abs(gold - got) <=
    Math.max(1e-9, 0.005 * Math.max(1, Math.min(Math.abs(gold), Math.abs(got))))
  ) {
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
 * Grading comparison. Scaling is opt-in per interpretation: cents may be
 * reported in dollars, percentages as fractions -- both are gold/100. Untagged
 * values never scale, so a count of 38 can never match 3800 or 0.38.
 */
export const numbersMatch = (gold: number, got: number, unit?: "cents" | "percent"): boolean =>
  plainNumbersMatch(gold, got) || (unit !== undefined && plainNumbersMatch(gold / 100, got));

/**
 * Is a number stated in a refusal the same figure as a value some known
 * substitution produces? Used to catch an answer that declares the metric
 * uncomputable and then reports a proxy for it anyway.
 *
 * There is no interpretation here to read a unit off, so both directions of the
 * one legitimate rescale are allowed (cents shown as dollars, a fraction shown
 * as a percentage) -- deliberately looser than `numbersMatch`, because a
 * substitution reported in different units is the same substitution.
 */
export const traceableToRow = (rowValue: number, stated: number): boolean =>
  plainNumbersMatch(rowValue, stated) ||
  plainNumbersMatch(rowValue / 100, stated) ||
  plainNumbersMatch(rowValue * 100, stated);

/**
 * Numbers in prose that are shaped like a *result* rather than like commentary:
 * currency, a percentage, or a duration. Bare integers ("5 countries", "top 3",
 * "2024") are excluded -- they are usually counts of things the reader can see
 * in the answer, and treating them as claims produces mostly false positives.
 *
 * This is the set a refusal is held to, so the exclusion matters: a refusal that
 * mentions "3 tables" has not asserted a result.
 */
export function resultShapedNumbers(answer: string): number[] {
  const tokens =
    answer.match(
      /\$\s?\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s*(?:%|percent|days?|hours?|weeks?|months?|dollars?|cents?)/gi,
    ) ?? [];
  return tokens
    .map((tok) => Number((tok.match(/\d[\d,]*(?:\.\d+)?/)?.[0] ?? "").replace(/,/g, "")))
    .filter((n) => !Number.isNaN(n));
}
