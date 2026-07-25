import { DatabaseSync } from "node:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { Console, Effect } from "effect";
import { DB_PATH } from "./client.ts";
import fixtures from "../../data/fixtures.json" with { type: "json" };

// Rebuilds data/shop.db from the checked-in fixture rows, so the database is
// byte-identical on every rebuild. Comparing agent runs is only meaningful if
// the answers are stable. The fixtures were generated once and are now plain
// data; edit data/fixtures.json directly if the dataset needs to change.

// Widened: the inferred per-table shapes would make generic column iteration a
// type error, and the seeder treats every table the same way.
const rows: Record<string, Array<Record<string, string | number | null>>> = fixtures;

const program = Effect.gen(function* () {
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => {
      mkdirSync(dirname(DB_PATH), { recursive: true });
      rmSync(DB_PATH, { force: true });
      return new DatabaseSync(DB_PATH);
    }),
    (db) => Effect.sync(() => db.close()),
  );

  yield* Effect.sync(() => {
    db.exec(`
      CREATE TABLE customers (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL,
        country TEXT NOT NULL, signed_up_at TEXT NOT NULL
      );
      CREATE TABLE products (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL,
        price_cents INTEGER NOT NULL, stock INTEGER NOT NULL
      );
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id),
        status TEXT NOT NULL, placed_at TEXT NOT NULL
      );
      CREATE TABLE order_items (
        id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id),
        product_id INTEGER NOT NULL REFERENCES products(id),
        quantity INTEGER NOT NULL, unit_price_cents INTEGER NOT NULL
      );
      CREATE TABLE reviews (
        id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id),
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        rating INTEGER NOT NULL, body TEXT, created_at TEXT NOT NULL
      );
    `);

    for (const [table, tableRows] of Object.entries(rows)) {
      const columns = Object.keys(tableRows[0]!);
      const insert = db.prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      );
      for (const row of tableRows) insert.run(...columns.map((c) => row[c]));
    }
  });

  const counts = Object.entries(rows)
    .map(([table, tableRows]) => `${table}=${tableRows.length}`)
    .join(" ");
  yield* Console.log(`Seeded ${DB_PATH}\n  ${counts}`);
});

Effect.runSync(Effect.scoped(program));
