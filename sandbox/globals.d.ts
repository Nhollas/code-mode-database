import type { SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import type * as schema from "../src/db/schema.ts";
import type { OPERATORS } from "./runtime.ts";

type Ops = typeof OPERATORS;

declare global {
  const db: SqliteRemoteDatabase<typeof schema>;

  const customers: typeof schema.customers;
  const products: typeof schema.products;
  const orders: typeof schema.orders;
  const orderItems: typeof schema.orderItems;
  const reviews: typeof schema.reviews;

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

  const and: Ops["and"];
  const or: Ops["or"];
  const not: Ops["not"];

  const asc: Ops["asc"];
  const desc: Ops["desc"];

  const count: Ops["count"];
  const countDistinct: Ops["countDistinct"];
  const sum: Ops["sum"];
  const avg: Ops["avg"];
  const min: Ops["min"];
  const max: Ops["max"];
  const countWhere: Ops["countWhere"];
  const sumWhere: Ops["sumWhere"];

  const add: Ops["add"];
  const sub: Ops["sub"];
  const mul: Ops["mul"];
  const div: Ops["div"];

  const yearMonth: Ops["yearMonth"];
  const daysBetween: Ops["daysBetween"];

  function query<T>(result: PromiseLike<T>): Promise<T>;
}

export {};
