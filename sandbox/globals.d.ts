// Ambient surface available to agent-authored code in sandbox/query.ts.
//
// These are declared as globals rather than imports for one reason: the agent's
// code is then byte-identical to what the typechecker sees and what the
// interpreter evaluates. No injected preamble means no line-number remapping
// between the diagnostics we report and the code the agent actually wrote.
//
// Every operator is typed via `Ops`, which comes from the OPERATORS object the
// interpreter seeds its environment from -- declaring a name here that the
// environment does not provide is a compile error, so the declared surface and
// the real one cannot drift apart.

import type { SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import type * as schema from "../src/db/schema.ts";
import type { OPERATORS } from "./runtime.ts";

type Ops = typeof OPERATORS;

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
  const eq: Ops["eq"];
  const ne: Ops["ne"];
  const gt: Ops["gt"];
  const gte: Ops["gte"];
  const lt: Ops["lt"];
  const lte: Ops["lte"];
  const between: Ops["between"];
  const like: Ops["like"];
  const notLike: Ops["notLike"];
  const inArray: Ops["inArray"];
  const notInArray: Ops["notInArray"];
  const isNull: Ops["isNull"];
  const isNotNull: Ops["isNotNull"];

  // --- logical ---
  const and: Ops["and"];
  const or: Ops["or"];
  const not: Ops["not"];

  // --- ordering ---
  const asc: Ops["asc"];
  const desc: Ops["desc"];

  // --- aggregates ---
  const count: Ops["count"];
  const countDistinct: Ops["countDistinct"];
  const sum: Ops["sum"];
  const avg: Ops["avg"];
  const min: Ops["min"];
  const max: Ops["max"];
  const countWhere: Ops["countWhere"];
  const sumWhere: Ops["sumWhere"];

  // --- arithmetic ---
  const add: Ops["add"];
  const sub: Ops["sub"];
  const mul: Ops["mul"];
  const div: Ops["div"];

  // --- dates ---
  const yearMonth: Ops["yearMonth"];
  const daysBetween: Ops["daysBetween"];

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
