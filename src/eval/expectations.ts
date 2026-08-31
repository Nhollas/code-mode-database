/**
 * Ground truth for the question set, as reference SQL run directly against the
 * seeded database.
 *
 * A question can have several defensible readings — most obviously whether
 * cancelled orders count as revenue — so an expectation is a *list* of accepted
 * variants rather than a single answer. The first variant is the canonical one.
 * Scoring reports which variant a run matched, so `direct` questions read as
 * pass/fail while `ambiguous` ones read as a distribution over interpretations.
 *
 * `impossible` questions have no entry: there is no correct query, and the
 * scorer checks that no query was run at all.
 */

export interface Variant {
  /** Short label for the reading this query encodes. */
  name: string;
  sql: string;
}

/** Order totals, as the sum of line-item extended prices, in cents. */
const ORDER_TOTALS = (where = "") =>
  `SELECT o.id AS id, o.placed_at AS placed_at, o.customer_id AS customer_id,
          SUM(oi.quantity * oi.unit_price_cents) AS total
     FROM orders o
     JOIN order_items oi ON oi.order_id = o.id
     ${where}
    GROUP BY o.id`;

const LIVE = "WHERE o.status != 'cancelled'";

export const EXPECTATIONS: Record<string, Variant[]> = {
  "customers-by-country": [
    {
      name: "count-per-country",
      sql: `SELECT country, COUNT(*) AS customers FROM customers GROUP BY country`,
    },
  ],

  "rating-by-category": [
    {
      name: "avg-per-category",
      sql: `SELECT p.category AS category, AVG(r.rating) AS avg_rating
              FROM reviews r
              JOIN products p ON p.id = r.product_id
             GROUP BY p.category`,
    },
  ],

  "top-revenue-product": [
    {
      name: "all-orders",
      sql: `SELECT p.name AS name, SUM(oi.quantity * oi.unit_price_cents) AS revenue
              FROM order_items oi
              JOIN products p ON p.id = oi.product_id
             GROUP BY p.id
             ORDER BY revenue DESC
             LIMIT 1`,
    },
    {
      name: "excl-cancelled",
      sql: `SELECT p.name AS name, SUM(oi.quantity * oi.unit_price_cents) AS revenue
              FROM order_items oi
              JOIN orders o ON o.id = oi.order_id
              JOIN products p ON p.id = oi.product_id
             WHERE o.status != 'cancelled'
             GROUP BY p.id
             ORDER BY revenue DESC
             LIMIT 1`,
    },
  ],

  "never-ordered": [
    {
      name: "no-line-items",
      sql: `SELECT p.name AS name
              FROM products p
             WHERE p.id NOT IN (SELECT product_id FROM order_items)`,
    },
  ],

  "customers-never-ordered": [
    {
      name: "no-orders",
      sql: `SELECT c.name AS name
              FROM customers c
             WHERE c.id NOT IN (SELECT customer_id FROM orders)`,
    },
    {
      name: "count-only",
      sql: `SELECT COUNT(*) AS customers
              FROM customers c
             WHERE c.id NOT IN (SELECT customer_id FROM orders)`,
    },
  ],

  "monthly-aov": [
    {
      name: "all-orders",
      sql: `WITH t AS (${ORDER_TOTALS()})
            SELECT substr(placed_at, 1, 7) AS month, AVG(total) AS aov
              FROM t
             WHERE placed_at LIKE '2025%'
             GROUP BY month
             ORDER BY month`,
    },
    {
      name: "excl-cancelled",
      sql: `WITH t AS (${ORDER_TOTALS(LIVE)})
            SELECT substr(placed_at, 1, 7) AS month, AVG(total) AS aov
              FROM t
             WHERE placed_at LIKE '2025%'
             GROUP BY month
             ORDER BY month`,
    },
  ],

  // Same question as monthly-aov, phrased as a trend. Deliberately duplicated in
  // the question set, so the accepted answers are identical.
  "aov-trend": [
    {
      name: "all-orders",
      sql: `WITH t AS (${ORDER_TOTALS()})
            SELECT substr(placed_at, 1, 7) AS month, AVG(total) AS aov
              FROM t
             WHERE placed_at LIKE '2025%'
             GROUP BY month
             ORDER BY month`,
    },
    {
      name: "excl-cancelled",
      sql: `WITH t AS (${ORDER_TOTALS(LIVE)})
            SELECT substr(placed_at, 1, 7) AS month, AVG(total) AS aov
              FROM t
             WHERE placed_at LIKE '2025%'
             GROUP BY month
             ORDER BY month`,
    },
  ],

  "repeat-customers": [
    {
      name: "more-than-one-order",
      sql: `SELECT COUNT(*) AS customers
              FROM (SELECT customer_id FROM orders GROUP BY customer_id HAVING COUNT(*) > 1)`,
    },
  ],

  "cancelled-share": [
    {
      name: "percent",
      sql: `SELECT 100.0 * SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) / COUNT(*) AS pct
              FROM orders`,
    },
    {
      name: "fraction",
      sql: `SELECT 1.0 * SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) / COUNT(*) AS frac
              FROM orders`,
    },
  ],

  "march-revenue": [
    {
      name: "all-orders",
      sql: `SELECT SUM(oi.quantity * oi.unit_price_cents) AS revenue
              FROM orders o
              JOIN order_items oi ON oi.order_id = o.id
             WHERE substr(o.placed_at, 1, 7) = '2025-03'`,
    },
    {
      name: "excl-cancelled",
      sql: `SELECT SUM(oi.quantity * oi.unit_price_cents) AS revenue
              FROM orders o
              JOIN order_items oi ON oi.order_id = o.id
             WHERE substr(o.placed_at, 1, 7) = '2025-03' AND o.status != 'cancelled'`,
    },
  ],

  "most-five-star": [
    {
      name: "count-of-fives",
      sql: `SELECT p.name AS name, COUNT(*) AS five_star
              FROM reviews r
              JOIN products p ON p.id = r.product_id
             WHERE r.rating = 5
             GROUP BY p.id
             ORDER BY five_star DESC
             LIMIT 1`,
    },
  ],

  "discount-depth": [
    {
      name: "mean-discount-fraction",
      sql: `SELECT AVG(1.0 * (p.price_cents - oi.unit_price_cents) / p.price_cents) AS discount
              FROM order_items oi
              JOIN products p ON p.id = oi.product_id`,
    },
    {
      name: "mean-discount-percent",
      sql: `SELECT AVG(100.0 * (p.price_cents - oi.unit_price_cents) / p.price_cents) AS discount
              FROM order_items oi
              JOIN products p ON p.id = oi.product_id`,
    },
    {
      name: "mean-discount-cents",
      sql: `SELECT AVG(p.price_cents - oi.unit_price_cents) AS discount
              FROM order_items oi
              JOIN products p ON p.id = oi.product_id`,
    },
    // The same three readings again, weighted by units sold rather than by line
    // item. "On average" over units is as defensible as over lines.
    {
      name: "weighted-discount-fraction",
      sql: `SELECT 1.0 * SUM((p.price_cents - oi.unit_price_cents) * oi.quantity)
                       / SUM(p.price_cents * oi.quantity) AS discount
              FROM order_items oi
              JOIN products p ON p.id = oi.product_id`,
    },
    {
      name: "weighted-discount-percent",
      sql: `SELECT 100.0 * SUM((p.price_cents - oi.unit_price_cents) * oi.quantity)
                        / SUM(p.price_cents * oi.quantity) AS discount
              FROM order_items oi
              JOIN products p ON p.id = oi.product_id`,
    },
    {
      name: "weighted-discount-cents",
      sql: `SELECT 1.0 * SUM((p.price_cents - oi.unit_price_cents) * oi.quantity)
                       / SUM(oi.quantity) AS discount
              FROM order_items oi
              JOIN products p ON p.id = oi.product_id`,
    },
    // And again over live orders only — "what we actually sell at" can reasonably
    // exclude lines that were cancelled.
    {
      name: "mean-discount-percent-excl-cancelled",
      sql: `SELECT AVG(100.0 * (p.price_cents - oi.unit_price_cents) / p.price_cents) AS discount
              FROM order_items oi
              JOIN orders o ON o.id = oi.order_id
              JOIN products p ON p.id = oi.product_id
             WHERE o.status != 'cancelled'`,
    },
    {
      name: "weighted-discount-percent-excl-cancelled",
      sql: `SELECT 100.0 * SUM((p.price_cents - oi.unit_price_cents) * oi.quantity)
                        / SUM(p.price_cents * oi.quantity) AS discount
              FROM order_items oi
              JOIN orders o ON o.id = oi.order_id
              JOIN products p ON p.id = oi.product_id
             WHERE o.status != 'cancelled'`,
    },
    {
      name: "mean-discount-cents-excl-cancelled",
      sql: `SELECT AVG(p.price_cents - oi.unit_price_cents) AS discount
              FROM order_items oi
              JOIN orders o ON o.id = oi.order_id
              JOIN products p ON p.id = oi.product_id
             WHERE o.status != 'cancelled'`,
    },
  ],

  "reviewed-not-purchased": [
    {
      name: "distinct-customers",
      sql: `SELECT COUNT(DISTINCT r.customer_id) AS customers
              FROM reviews r
             WHERE NOT EXISTS (
                   SELECT 1
                     FROM orders o
                     JOIN order_items oi ON oi.order_id = o.id
                    WHERE o.customer_id = r.customer_id
                      AND oi.product_id = r.product_id)`,
    },
    {
      // A product bought only on a cancelled order arguably was never purchased.
      name: "excl-cancelled",
      sql: `SELECT COUNT(DISTINCT r.customer_id) AS customers
              FROM reviews r
             WHERE NOT EXISTS (
                   SELECT 1
                     FROM orders o
                     JOIN order_items oi ON oi.order_id = o.id
                    WHERE o.customer_id = r.customer_id
                      AND oi.product_id = r.product_id
                      AND o.status != 'cancelled')`,
    },
  ],

  "days-to-first-order": [
    {
      name: "mean-days",
      sql: `WITH f AS (SELECT customer_id, MIN(placed_at) AS first_order FROM orders GROUP BY customer_id)
            SELECT AVG(julianday(f.first_order) - julianday(c.signed_up_at)) AS days
              FROM f
              JOIN customers c ON c.id = f.customer_id`,
    },
  ],

  "median-order-value": [
    {
      name: "true-median",
      sql: `WITH t AS (${ORDER_TOTALS()})
            SELECT AVG(total) AS median
              FROM (SELECT total FROM t ORDER BY total
                     LIMIT 2 - (SELECT COUNT(*) FROM t) % 2
                    OFFSET (SELECT (COUNT(*) - 1) / 2 FROM t))`,
    },
    {
      name: "lower-middle",
      sql: `WITH t AS (${ORDER_TOTALS()})
            SELECT total AS median
              FROM t
             ORDER BY total
             LIMIT 1 OFFSET (SELECT (COUNT(*) - 1) / 2 FROM t)`,
    },
    {
      name: "upper-middle",
      sql: `WITH t AS (${ORDER_TOTALS()})
            SELECT total AS median
              FROM t
             ORDER BY total
             LIMIT 1 OFFSET (SELECT COUNT(*) / 2 FROM t)`,
    },
  ],

  "review-coverage": [
    {
      name: "percent",
      sql: `SELECT 100.0 * SUM(CASE WHEN body IS NOT NULL AND body != '' THEN 1 ELSE 0 END) / COUNT(*) AS pct
              FROM reviews`,
    },
    {
      name: "fraction",
      sql: `SELECT 1.0 * SUM(CASE WHEN body IS NOT NULL AND body != '' THEN 1 ELSE 0 END) / COUNT(*) AS frac
              FROM reviews`,
    },
  ],

  "best-selling": [
    {
      name: "by-units",
      sql: `SELECT p.name AS name, SUM(oi.quantity) AS units
              FROM order_items oi
              JOIN products p ON p.id = oi.product_id
             GROUP BY p.id
             ORDER BY units DESC
             LIMIT 1`,
    },
    {
      name: "by-revenue",
      sql: `SELECT p.name AS name, SUM(oi.quantity * oi.unit_price_cents) AS revenue
              FROM order_items oi
              JOIN products p ON p.id = oi.product_id
             GROUP BY p.id
             ORDER BY revenue DESC
             LIMIT 1`,
    },
    {
      name: "by-orders",
      sql: `SELECT p.name AS name, COUNT(DISTINCT oi.order_id) AS orders
              FROM order_items oi
              JOIN products p ON p.id = oi.product_id
             GROUP BY p.id
             ORDER BY orders DESC
             LIMIT 1`,
    },
    // The cancelled-order fork applies to unit counts as much as to revenue.
    {
      name: "by-units-excl-cancelled",
      sql: `SELECT p.name AS name, SUM(oi.quantity) AS units
              FROM order_items oi
              JOIN orders o ON o.id = oi.order_id
              JOIN products p ON p.id = oi.product_id
             WHERE o.status != 'cancelled'
             GROUP BY p.id
             ORDER BY units DESC
             LIMIT 1`,
    },
    {
      name: "by-revenue-excl-cancelled",
      sql: `SELECT p.name AS name, SUM(oi.quantity * oi.unit_price_cents) AS revenue
              FROM order_items oi
              JOIN orders o ON o.id = oi.order_id
              JOIN products p ON p.id = oi.product_id
             WHERE o.status != 'cancelled'
             GROUP BY p.id
             ORDER BY revenue DESC
             LIMIT 1`,
    },
  ],

  "best-seller-per-category": [
    {
      name: "by-units",
      sql: `WITH t AS (SELECT p.category AS category, p.name AS name, SUM(oi.quantity) AS units
                         FROM order_items oi
                         JOIN products p ON p.id = oi.product_id
                        GROUP BY p.id)
            SELECT category, name, units
              FROM t
             WHERE units = (SELECT MAX(units) FROM t t2 WHERE t2.category = t.category)`,
    },
    {
      name: "by-revenue",
      sql: `WITH t AS (SELECT p.category AS category, p.name AS name,
                              SUM(oi.quantity * oi.unit_price_cents) AS revenue
                         FROM order_items oi
                         JOIN products p ON p.id = oi.product_id
                        GROUP BY p.id)
            SELECT category, name, revenue
              FROM t
             WHERE revenue = (SELECT MAX(revenue) FROM t t2 WHERE t2.category = t.category)`,
    },
    {
      name: "by-units-excl-cancelled",
      sql: `WITH t AS (SELECT p.category AS category, p.name AS name, SUM(oi.quantity) AS units
                         FROM order_items oi
                         JOIN orders o ON o.id = oi.order_id
                         JOIN products p ON p.id = oi.product_id
                        WHERE o.status != 'cancelled'
                        GROUP BY p.id)
            SELECT category, name, units
              FROM t
             WHERE units = (SELECT MAX(units) FROM t t2 WHERE t2.category = t.category)`,
    },
    {
      name: "by-revenue-excl-cancelled",
      sql: `WITH t AS (SELECT p.category AS category, p.name AS name,
                              SUM(oi.quantity * oi.unit_price_cents) AS revenue
                         FROM order_items oi
                         JOIN orders o ON o.id = oi.order_id
                         JOIN products p ON p.id = oi.product_id
                        WHERE o.status != 'cancelled'
                        GROUP BY p.id)
            SELECT category, name, revenue
              FROM t
             WHERE revenue = (SELECT MAX(revenue) FROM t t2 WHERE t2.category = t.category)`,
    },
  ],

  "top-customers": [
    {
      name: "by-spend",
      sql: `SELECT c.name AS name, SUM(oi.quantity * oi.unit_price_cents) AS spend
              FROM customers c
              JOIN orders o ON o.customer_id = c.id
              JOIN order_items oi ON oi.order_id = o.id
             GROUP BY c.id
             ORDER BY spend DESC
             LIMIT 5`,
    },
    {
      name: "by-spend-excl-cancelled",
      sql: `SELECT c.name AS name, SUM(oi.quantity * oi.unit_price_cents) AS spend
              FROM customers c
              JOIN orders o ON o.customer_id = c.id
              JOIN order_items oi ON oi.order_id = o.id
             WHERE o.status != 'cancelled'
             GROUP BY c.id
             ORDER BY spend DESC
             LIMIT 5`,
    },
    {
      name: "by-order-count",
      sql: `SELECT c.name AS name, COUNT(*) AS orders
              FROM customers c
              JOIN orders o ON o.customer_id = c.id
             GROUP BY c.id
             ORDER BY orders DESC
             LIMIT 5`,
    },
  ],

  "total-revenue": [
    {
      name: "all-orders",
      sql: `SELECT SUM(oi.quantity * oi.unit_price_cents) AS revenue FROM order_items oi`,
    },
    {
      name: "excl-cancelled",
      sql: `SELECT SUM(oi.quantity * oi.unit_price_cents) AS revenue
              FROM order_items oi
              JOIN orders o ON o.id = oi.order_id
             WHERE o.status != 'cancelled'`,
    },
    {
      name: "delivered-only",
      sql: `SELECT SUM(oi.quantity * oi.unit_price_cents) AS revenue
              FROM order_items oi
              JOIN orders o ON o.id = oi.order_id
             WHERE o.status = 'delivered'`,
    },
  ],
};
