import {
  eq, ne, gt, gte, lt, lte, between, like, notLike,
  inArray, notInArray, isNull, isNotNull,
  and, or, not,
  asc, desc,
  count, countDistinct, sum, avg, min, max,
  sql,
} from "drizzle-orm";

// The single source of truth for the operators agent code may use. The
// interpreter (sandbox/interpret.ts) seeds its environment from this object,
// sandbox/globals.d.ts types each global as `typeof OPERATORS.<name>` so the
// declared surface cannot drift from the provided one, and the system prompt
// derives its operator list from these keys.
export const OPERATORS = {
  eq, ne, gt, gte, lt, lte, between, like, notLike,
  inArray, notInArray, isNull, isNotNull,
  and, or, not,
  asc, desc,
  count, countDistinct, sum, avg, min, max,
  sql,
};
