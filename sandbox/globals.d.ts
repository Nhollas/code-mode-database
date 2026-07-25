// Ambient surface available to agent-authored code in sandbox/query.ts.
//
// These are declared as globals rather than imports for one reason: the agent's
// code is then byte-identical to what the typechecker sees and what Node runs.
// No injected preamble means no line-number remapping between the diagnostics we
// report and the code the agent actually wrote.

import type { SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import type * as schema from "../src/db/schema.ts";

declare global {
  /** Read-only Drizzle handle on the shop database. */
  const db: SqliteRemoteDatabase<typeof schema>;

  // --- tables ---
  const customers: typeof schema.customers;
  const products: typeof schema.products;
  const orders: typeof schema.orders;
  const orderItems: typeof schema.orderItems;
  const reviews: typeof schema.reviews;

  // --- comparison ---
  const eq: typeof import("drizzle-orm").eq;
  const ne: typeof import("drizzle-orm").ne;
  const gt: typeof import("drizzle-orm").gt;
  const gte: typeof import("drizzle-orm").gte;
  const lt: typeof import("drizzle-orm").lt;
  const lte: typeof import("drizzle-orm").lte;
  const between: typeof import("drizzle-orm").between;
  const like: typeof import("drizzle-orm").like;
  const notLike: typeof import("drizzle-orm").notLike;
  const inArray: typeof import("drizzle-orm").inArray;
  const notInArray: typeof import("drizzle-orm").notInArray;
  const isNull: typeof import("drizzle-orm").isNull;
  const isNotNull: typeof import("drizzle-orm").isNotNull;

  // --- logical ---
  const and: typeof import("drizzle-orm").and;
  const or: typeof import("drizzle-orm").or;
  const not: typeof import("drizzle-orm").not;

  // --- ordering ---
  const asc: typeof import("drizzle-orm").asc;
  const desc: typeof import("drizzle-orm").desc;

  // --- aggregates ---
  const count: typeof import("drizzle-orm").count;
  const countDistinct: typeof import("drizzle-orm").countDistinct;
  const sum: typeof import("drizzle-orm").sum;
  const avg: typeof import("drizzle-orm").avg;
  const min: typeof import("drizzle-orm").min;
  const max: typeof import("drizzle-orm").max;

  /** Raw SQL escape hatch. Prefer the builder; this is unchecked. */
  const sql: typeof import("drizzle-orm").sql;

  /**
   * Declares the shape the query is expected to produce, and runs it.
   *
   * At runtime this is close to a no-op. Its entire purpose is the type
   * parameter: naming `T` explicitly forces the query's inferred row type to be
   * checked against what the agent claims it is building, so a query that
   * compiles but answers the wrong question fails before it ever executes.
   */
  function query<T>(result: PromiseLike<T>): Promise<T>;
}

export {};
