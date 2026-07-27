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

type Numeric = SQLWrapper | number;

type Condition = SQLWrapper;

const add = (a: Numeric, b: Numeric): SQL<number> => sql<number>`(${a} + ${b})`;
const sub = (a: Numeric, b: Numeric): SQL<number> => sql<number>`(${a} - ${b})`;
const mul = (a: Numeric, b: Numeric): SQL<number> => sql<number>`(${a} * ${b})`;

const div = (a: Numeric, b: Numeric): SQL<number> => sql<number>`(cast(${a} as real) / ${b})`;

const sum = (value: Numeric): SQL<number> => sql<number>`coalesce(sum(${value}), 0)`;

const avg = (value: Numeric): SQL<number | null> => sql<number | null>`avg(${value})`;

const countWhere = (condition: Condition): SQL<number> =>
  sql<number>`coalesce(sum(case when ${condition} then 1 else 0 end), 0)`;

const sumWhere = (condition: Condition, value: Numeric): SQL<number> =>
  sql<number>`coalesce(sum(case when ${condition} then ${value} else 0 end), 0)`;

const yearMonth = (date: SQLWrapper): SQL<string> => sql<string>`substr(${date}, 1, 7)`;

const daysBetween = (from: SQLWrapper, to: SQLWrapper): SQL<number> =>
  sql<number>`(julianday(${to}) - julianday(${from}))`;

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
