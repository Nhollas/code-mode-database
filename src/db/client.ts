import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "./schema.ts";

export const DB_PATH = new URL("../../data/shop.db", import.meta.url).pathname;

// node:sqlite only binds null | number | bigint | string | Uint8Array.
// Drizzle can hand us booleans, undefined, or Dates depending on the query.
function toBindable(value: unknown): null | number | bigint | string | Uint8Array {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "string" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  return String(value);
}

/**
 * Drizzle over `node:sqlite` via the sqlite-proxy driver.
 *
 * The proxy driver wants rows as positional arrays rather than objects, which
 * `setReturnArrays(true)` gives us. Objects would be wrong here: a join that
 * selects two columns of the same name collapses them into one key, silently
 * dropping data. Positional rows keep every column.
 */
export function createDb(path: string = DB_PATH, opts: { readOnly?: boolean } = {}) {
  const sqlite = new DatabaseSync(path, { readOnly: opts.readOnly ?? true });

  return drizzle(
    async (sql, params, method) => {
      const bound = params.map(toBindable);
      const stmt = sqlite.prepare(sql);

      if (method === "run") {
        stmt.run(...bound);
        return { rows: [] };
      }

      stmt.setReturnArrays(true);
      // @types/node types `all()` by its default object shape and cannot know
      // setReturnArrays has switched it to positional rows, so verify that at
      // runtime instead of asserting it.
      const rows = stmt.all(...bound).map((row): unknown[] => {
        if (!Array.isArray(row)) {
          throw new TypeError("expected a positional row after setReturnArrays(true)");
        }
        return row;
      });

      // `get` expects the single row itself, not a list of rows.
      return method === "get" ? { rows: rows[0] ?? [] } : { rows };
    },
    { schema },
  );
}

export type Db = ReturnType<typeof createDb>;
