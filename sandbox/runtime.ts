import {
  eq, ne, gt, gte, lt, lte, between, like, notLike,
  inArray, notInArray, isNull, isNotNull,
  and, or, not,
  asc, desc,
  count, countDistinct, min, max,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";

// The single source of truth for what agent code may use. The interpreter
// (sandbox/interpret.ts) seeds its environment from OPERATORS, sandbox/globals.d.ts
// types each global as `typeof OPERATORS.<name>` so the declared surface cannot
// drift from the provided one, and the system prompt lists the groups below.
//
// Drizzle exposes comparison, logical and aggregate helpers but no expression
// builders: in Drizzle, arithmetic *is* the `sql` template. That template is not
// part of the surface -- an unchecked hole through which any string reaches the
// database defeats the point of a typed builder, and a model handed one will use
// it for everything. So the expressions the question set actually needs are built
// here instead, each one typed, and `sql` stays inside this file.

/** A numeric operand: a column, another expression, or a literal. */
type Numeric = SQLWrapper | number;

/** A boolean operand: whatever `eq`, `and`, `isNull` and friends return. */
type Condition = SQLWrapper;

const add = (a: Numeric, b: Numeric): SQL<number> => sql<number>`(${a} + ${b})`;
const sub = (a: Numeric, b: Numeric): SQL<number> => sql<number>`(${a} - ${b})`;
const mul = (a: Numeric, b: Numeric): SQL<number> => sql<number>`(${a} * ${b})`;

/**
 * Real division, not SQLite's integer division: `div(1, 2)` is 0.5, not 0. Every
 * ratio in the question set is a proportion or an average, so truncating would be
 * wrong every time. Division by zero yields null, as it does in SQLite.
 */
const div = (a: Numeric, b: Numeric): SQL<number> => sql<number>`(cast(${a} as real) / ${b})`;

/**
 * Drizzle types `sum()` and `avg()` as `SQL<string | null>`: string because
 * Postgres and MySQL return decimals as strings, null because an aggregate over
 * no rows is null. The string half is untrue here -- SQLite hands back a number.
 *
 * Left as Drizzle ships them they cost two turns of every attempt that
 * aggregates. Across a 72-rep run, 81 of 110 failed attempts were this one
 * error, and the model resolved it the same way every time: widen the declared
 * row type from `number` to `number | null` to `string | null` until the
 * compiler stops objecting. That satisfies the `query<T>()` contract by
 * weakening it, which is the opposite of what the contract is for -- and it is
 * not a mistake, because widening the annotation really is a correct response to
 * "string is not assignable to number". The compiler cannot say "your query is
 * the wrong part". So the surface has to be right before the model sees it.
 *
 * `.mapWith(Number)` is the Drizzle-idiomatic repair and is not sufficient on
 * its own: Drizzle short-circuits null before the decoder runs
 * (`rawValue === null ? null : decoder.mapFromDriverValue(rawValue)`), so a
 * mapped `sum` still yields null while claiming to be a number. The coalesce
 * therefore lives in the SQL, where it is true rather than merely declared.
 */
const sum = (value: Numeric): SQL<number> => sql<number>`coalesce(sum(${value}), 0)`;

/**
 * `avg` keeps its null, because unlike a sum the mean of no rows is genuinely
 * not zero -- and a left join that matches nothing is a real shape in this
 * schema. `number | null` is one honest widening rather than a two-step retreat
 * to a type nobody meant.
 */
const avg = (value: Numeric): SQL<number | null> => sql<number | null>`avg(${value})`;

/**
 * How many rows in the current group satisfy a condition -- the typed form of
 * `SUM(cond)`. Zero rather than null for an empty group, so it composes with
 * `div` without a coalesce at every call site.
 */
const countWhere = (condition: Condition): SQL<number> =>
  sql<number>`coalesce(sum(case when ${condition} then 1 else 0 end), 0)`;

/**
 * The same aggregate over a value instead of a count: a sum restricted to the
 * rows matching a condition, which is what shares of a total and
 * excluding-cancelled figures need without splitting the query in two.
 */
const sumWhere = (condition: Condition, value: Numeric): SQL<number> =>
  sql<number>`coalesce(sum(case when ${condition} then ${value} else 0 end), 0)`;

/** The `"YYYY-MM"` bucket of an ISO-8601 date column, for grouping by month. */
const yearMonth = (date: SQLWrapper): SQL<string> => sql<string>`substr(${date}, 1, 7)`;

/** Whole and fractional days from `from` to `to`; negative if `to` is earlier. */
const daysBetween = (from: SQLWrapper, to: SQLWrapper): SQL<number> =>
  sql<number>`(julianday(${to}) - julianday(${from}))`;

/**
 * Grouped so the prompt can present the surface the way it is reached for, rather
 * than as one flat list of thirty names.
 */
export const OPERATOR_GROUPS = {
  comparison: {
    eq, ne, gt, gte, lt, lte, between, like, notLike,
    inArray, notInArray, isNull, isNotNull,
  },
  logical: { and, or, not },
  ordering: { asc, desc },
  aggregate: { count, countDistinct, sum, avg, min, max, countWhere, sumWhere },
  arithmetic: { add, sub, mul, div },
  dates: { yearMonth, daysBetween },
} as const;

export const OPERATORS = {
  ...OPERATOR_GROUPS.comparison,
  ...OPERATOR_GROUPS.logical,
  ...OPERATOR_GROUPS.ordering,
  ...OPERATOR_GROUPS.aggregate,
  ...OPERATOR_GROUPS.arithmetic,
  ...OPERATOR_GROUPS.dates,
};
