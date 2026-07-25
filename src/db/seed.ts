import { DatabaseSync } from "node:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DB_PATH } from "./client.ts";

// Everything below is driven by a seeded LCG rather than Math.random, so the
// database is byte-identical on every rebuild. Comparing agent runs is only
// meaningful if the answers are stable.
function lcg(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const rand = lcg(20260725);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

const FIRST = ["Ada", "Grace", "Alan", "Edsger", "Barbara", "Ken", "Donald", "Margaret", "Tim", "Linus", "Anita", "Radia"];
const LAST = ["Lovelace", "Hopper", "Turing", "Dijkstra", "Liskov", "Thompson", "Knuth", "Hamilton", "Berners-Lee", "Torvalds", "Borg", "Perlman"];
const COUNTRIES = ["GB", "US", "DE", "FR", "AU", "CA"];
const CATEGORIES = ["Keyboards", "Displays", "Audio", "Storage", "Accessories"];
const STATUSES = ["pending", "shipped", "delivered", "cancelled"] as const;

const PRODUCT_NAMES: Record<string, string[]> = {
  Keyboards: ["Split Ergo 70", "Tenkeyless Pro", "Silent Tactile 84", "Low Profile 65", "Ortho Compact"],
  Displays: ["Studio 27 5K", "Ultrawide 34", "Portable 15 OLED", "Reference 32 HDR", "Dual Arm 24"],
  Audio: ["Field Recorder X", "Studio Monitor 5", "Closed-Back HD", "USB Interface Duo", "Boom Mic Pro"],
  Storage: ["NVMe 2TB Gen4", "Rugged SSD 1TB", "Archive HDD 8TB", "Thunderbolt Enclosure", "CFexpress 512GB"],
  Accessories: ["Braided USB-C 2m", "Monitor Riser Oak", "Cable Spine", "Palm Rest Walnut", "Dock 11-in-1"],
};

const db = (() => {
  mkdirSync(dirname(DB_PATH), { recursive: true });
  rmSync(DB_PATH, { force: true });
  return new DatabaseSync(DB_PATH);
})();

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

const isoDate = (year: number, dayOfYear: number) =>
  new Date(Date.UTC(year, 0, dayOfYear)).toISOString().slice(0, 10);

// --- customers -------------------------------------------------------------
const CUSTOMER_COUNT = 40;
const insertCustomer = db.prepare(
  "INSERT INTO customers (id, name, email, country, signed_up_at) VALUES (?, ?, ?, ?, ?)",
);
for (let id = 1; id <= CUSTOMER_COUNT; id++) {
  const name = `${pick(FIRST)} ${pick(LAST)}`;
  const email = `${name.toLowerCase().replace(/[^a-z]+/g, ".")}${id}@example.com`;
  insertCustomer.run(id, name, email, pick(COUNTRIES), isoDate(2024, int(1, 365)));
}

// --- products --------------------------------------------------------------
const insertProduct = db.prepare(
  "INSERT INTO products (id, name, category, price_cents, stock) VALUES (?, ?, ?, ?, ?)",
);
let productId = 0;
for (const category of CATEGORIES) {
  for (const name of PRODUCT_NAMES[category]!) {
    insertProduct.run(++productId, name, category, int(1500, 149900), int(0, 250));
  }
}
const PRODUCT_COUNT = productId;

// --- orders and their line items -------------------------------------------
const insertOrder = db.prepare(
  "INSERT INTO orders (id, customer_id, status, placed_at) VALUES (?, ?, ?, ?)",
);
const insertItem = db.prepare(
  "INSERT INTO order_items (id, order_id, product_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?, ?)",
);
const priceOf = db.prepare("SELECT price_cents FROM products WHERE id = ?");

const ORDER_COUNT = 220;
let itemId = 0;
for (let orderId = 1; orderId <= ORDER_COUNT; orderId++) {
  insertOrder.run(orderId, int(1, CUSTOMER_COUNT), pick(STATUSES), isoDate(2025, int(1, 330)));

  const lineCount = int(1, 4);
  const usedProducts = new Set<number>();
  for (let i = 0; i < lineCount; i++) {
    let pid = int(1, PRODUCT_COUNT);
    while (usedProducts.has(pid)) pid = (pid % PRODUCT_COUNT) + 1;
    usedProducts.add(pid);

    const list = priceOf.get(pid) as { price_cents: number };
    // Sale price drifts a little from list price, so the two are not interchangeable.
    const sold = Math.round(list.price_cents * (0.85 + rand() * 0.2));
    insertItem.run(++itemId, orderId, pid, int(1, 3), sold);
  }
}

// --- reviews ---------------------------------------------------------------
const insertReview = db.prepare(
  "INSERT INTO reviews (id, product_id, customer_id, rating, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
);
const BODIES = [
  "Exactly what I needed.", "Solid build, would buy again.", "Arrived late but works fine.",
  "Overpriced for what it is.", "Fantastic value.", "Stopped working after a month.",
  "Better than the one it replaced.", null,
];
for (let id = 1; id <= 160; id++) {
  insertReview.run(id, int(1, PRODUCT_COUNT), int(1, CUSTOMER_COUNT), int(1, 5), pick(BODIES), isoDate(2025, int(1, 330)));
}

const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
console.log(
  `Seeded ${DB_PATH}\n` +
    `  customers=${count("customers")} products=${count("products")} orders=${count("orders")} ` +
    `order_items=${count("order_items")} reviews=${count("reviews")}`,
);
db.close();
