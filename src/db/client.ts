import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "./schema.ts";

export const DB_PATH = new URL("../../data/shop.db", import.meta.url).pathname;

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

/** Run one raw read-only statement. Used by the SQL baseline arm and the scorer. */
export function runSql(sql: string, path: string = DB_PATH): unknown[] {
  const sqlite = new DatabaseSync(path, { readOnly: true });
  try {
    return sqlite.prepare(sql).all();
  } finally {
    sqlite.close();
  }
}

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
      const rows = stmt.all(...bound).map((row): unknown[] => {
        if (!Array.isArray(row)) {
          throw new TypeError("expected a positional row after setReturnArrays(true)");
        }
        return row;
      });

      return method === "get" ? { rows: rows[0] ?? [] } : { rows };
    },
    { schema },
  );
}

export type Db = ReturnType<typeof createDb>;
