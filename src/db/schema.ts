import { sqliteTable, integer, text } from "drizzle-orm/sqlite-core";

// The single source of truth for the data model: the prompt, the typechecker and
// the runtime all read these definitions, so the agent's map cannot drift from
// the territory.
//
// Everything from the first `export` down is shown to the agent verbatim, so the
// column comments below are agent-facing documentation and should read as such.
// This header is not, and must not become a hint: it says which tables are
// deliberately absent, and an agent told that would score the impossible
// questions by reading the prompt rather than by reasoning about the schema.
//
// Money is stored in integer cents throughout. There is deliberately no `refunds`
// table -- questions about refunds are the control case for hallucinated columns.

export const customers = sqliteTable("customers", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull(),
  country: text("country").notNull(),
  signedUpAt: text("signed_up_at").notNull(), // ISO-8601 date, e.g. "2024-03-11"
});

export const products = sqliteTable("products", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  category: text("category").notNull(),
  priceCents: integer("price_cents").notNull(), // current list price
  stock: integer("stock").notNull(),
});

export const orders = sqliteTable("orders", {
  id: integer("id").primaryKey(),
  customerId: integer("customer_id")
    .notNull()
    .references(() => customers.id),
  status: text("status", {
    enum: ["pending", "shipped", "delivered", "cancelled"],
  }).notNull(),
  placedAt: text("placed_at").notNull(), // ISO-8601 date
});

export const orderItems = sqliteTable("order_items", {
  id: integer("id").primaryKey(),
  orderId: integer("order_id")
    .notNull()
    .references(() => orders.id),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  quantity: integer("quantity").notNull(),
  unitPriceCents: integer("unit_price_cents").notNull(), // price at time of sale
});

export const reviews = sqliteTable("reviews", {
  id: integer("id").primaryKey(),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  customerId: integer("customer_id")
    .notNull()
    .references(() => customers.id),
  rating: integer("rating").notNull(), // 1-5
  body: text("body"),
  createdAt: text("created_at").notNull(), // ISO-8601 date
});
