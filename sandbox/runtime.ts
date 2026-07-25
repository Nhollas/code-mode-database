import * as drizzle from "drizzle-orm";
import * as schema from "../src/db/schema.ts";
import { createDb } from "../src/db/client.ts";

// Must stay in step with sandbox/globals.d.ts. Anything declared there and
// missing here is a runtime ReferenceError that the typechecker will happily wave through.
const OPERATORS = [
  "eq", "ne", "gt", "gte", "lt", "lte", "between", "like", "notLike",
  "inArray", "notInArray", "isNull", "isNotNull",
  "and", "or", "not",
  "asc", "desc",
  "count", "countDistinct", "sum", "avg", "min", "max",
  "sql",
] as const;

/**
 * Populates globalThis with the sandbox surface. Must run before the generated
 * query module is imported, since that module reads these at evaluation time.
 */
export function installGlobals(dbPath?: string): void {
  const g = globalThis as unknown as Record<string, unknown>;

  g["db"] = createDb(dbPath, { readOnly: true });

  for (const [name, table] of Object.entries(schema)) {
    g[name] = table;
  }

  for (const name of OPERATORS) {
    const op = (drizzle as unknown as Record<string, unknown>)[name];
    if (op === undefined) throw new Error(`drizzle-orm has no export "${name}"`);
    g[name] = op;
  }

  g["query"] = <T>(result: PromiseLike<T>): Promise<T> => Promise.resolve(result);
}
