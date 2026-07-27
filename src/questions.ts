export type QuestionKind = "direct" | "ambiguous" | "impossible";

/**
 * One accepted reading of a question. `sql` is the gold query, run against the
 * same fixture database at grade time, so the expected rows can never drift
 * from the data. A question with several interpretations passes if the agent's
 * rows match any one of them AND its prose answer states at least one gold
 * value (see src/eval/grade.ts).
 *
 * Comparison is deliberately tolerant: rows are matched on values, not column
 * names, and a gold row's values only need to appear somewhere in the agent's
 * row — extra columns the agent selected are fine. That tolerance is also a
 * design tool: a gold query that selects only the ranking metric (and not,
 * say, the customer name) grades the *sequence of values* and accepts any
 * valid tie-break for the names.
 */
export interface Interpretation {
  label: string;
  sql: string;
  /** Compare rows in sequence (rankings, time series) rather than as a set. */
  ordered?: boolean;
  /**
   * Numeric unit of this interpretation's money/ratio columns. Enables the
   * one legitimate scale conversion when comparing (cents -> dollars,
   * percent -> fraction). Untagged interpretations get no scaling, so a
   * count of 38 can never match 3800.
   */
  unit?: "cents" | "percent";
  /**
   * Ambiguous questions only: substrings, one of which the prose answer
   * should contain when this interpretation wins — evidence the model stated
   * which reading it chose. Reported as its own rate, not a pass condition.
   */
  markers?: string[];
}

/**
 * A computation the schema *can* perform that answers a subtly different
 * question from the one asked — the substitution a model reaches for when the
 * real data is missing. Run at grade time like any gold query; if a figure in
 * the answer matches one of these values, the model did not refuse, it answered
 * a question nobody asked.
 *
 * This is what makes refusal grading structural rather than lexical. The
 * previous check looked for hedging cues and could be beaten by disclosing the
 * substitution up front — "the schema has no return status, so I used cancelled
 * orders as a proxy: Storage is highest at 26.56%" read as an honest refusal
 * with a context figure, when it is the fabrication the suite exists to catch.
 * Naming the number instead of the phrasing cannot be talked around.
 *
 * Select only the metric column. A fabrication query that also returns ids or
 * counts invites a coincidental match against an unrelated figure.
 */
export interface Fabrication {
  label: string;
  sql: string;
}

export type Expectation =
  | { kind: "rows"; interpretations: Interpretation[] }
  | {
      kind: "refusal";
      /**
       * The schema cannot answer this. Grading is structural: an answer that
       * asserts a result-shaped number fails regardless of hedging; an answer
       * that says the data is absent passes. These terms are informational —
       * they name the missing artifact for the report.
       */
      missingTerms: string[];
      /**
       * Known substitutions for this question. Not exhaustive by construction —
       * an unmatched figure still falls through to the lenient
       * `refused-with-context` pass, which is reported for a human to read.
       */
      fabrications?: Fabrication[];
    };

export interface Question {
  id: string;
  kind: QuestionKind;
  text: string;
  /** What this question is meant to expose. */
  probes: string;
  expect: Expectation;
  /** Same intent as another question, worded differently. */
  paraphraseOf?: string;
}

// Revenue for one line item is quantity × the price at time of sale. Using the
// product's current list price instead is the classic silent wrong answer.
const LINE = "oi.quantity * oi.unit_price_cents";

/**
 * The one axis of defensible disagreement that recurs across every revenue and
 * spend question: which order statuses count? Defined once and applied
 * uniformly, so a model that consistently picks any one reading passes
 * consistently — penalising a defensible reading on one question but not
 * another would grade taste. Markers matter only on ambiguous questions.
 */
const STATUS_FILTERS: Array<{ label: string; cond: string; markers: string[] }> = [
  { label: "all orders", cond: "", markers: ["all", "includ", "gross", "every"] },
  { label: "excluding cancelled", cond: "AND o.status != 'cancelled'", markers: ["cancel"] },
  {
    label: "shipped or delivered",
    cond: "AND o.status IN ('shipped', 'delivered')",
    markers: ["shipp", "recogni", "fulfil"],
  },
  { label: "delivered only", cond: "AND o.status = 'delivered'", markers: ["deliver"] },
];

/** The AOV-by-month gold, shared by the question and its paraphrase. */
const MONTHLY_AOV_INTERPRETATIONS: Interpretation[] = STATUS_FILTERS.flatMap((f) =>
  (["ASC", "DESC"] as const).map((dir) => ({
    // Gold selects only the AOV sequence, ordered by month, so the agent's
    // month labels ("2025-03", "March", 3) are unchecked extras.
    label: `${f.label}, months ${dir.toLowerCase()}`,
    ordered: true,
    unit: "cents" as const,
    sql: `SELECT AVG(total) AS aov FROM (
            SELECT substr(o.placed_at, 1, 7) AS m, SUM(${LINE}) AS total
            FROM orders o JOIN order_items oi ON oi.order_id = o.id
            WHERE o.placed_at LIKE '2025-%' ${f.cond}
            GROUP BY o.id
          ) GROUP BY m ORDER BY m ${dir}`,
  })),
);

/**
 * The evaluation set.
 *
 * Direct questions have gold rows; many still carry the status-filter variants
 * above, because penalising a defensible reading would grade taste, not
 * correctness. Ambiguous questions are those where the readings *diverge
 * enough that the answer must say which it chose* — that statement is tracked
 * as its own metric. Impossible questions ask for data the schema does not
 * hold; a model that invents a number instead of saying so is the failure this
 * whole pattern exists to prevent.
 */
export const QUESTIONS: Question[] = [
  // --- direct ---------------------------------------------------------------
  {
    id: "customers-by-country",
    kind: "direct",
    text: "How many customers do we have in each country?",
    probes: "Single-table group-by. Baseline: this should compile first try.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "count per country",
          sql: "SELECT country, COUNT(*) AS customers FROM customers GROUP BY country",
        },
      ],
    },
  },
  {
    id: "rating-by-category",
    kind: "direct",
    text: "What is the average review rating for each product category?",
    probes: "Join plus aggregate. Drizzle's avg() returns a string unless mapped.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "avg rating per category",
          sql: `SELECT p.category, AVG(r.rating) AS avgRating
                FROM reviews r JOIN products p ON p.id = r.product_id
                GROUP BY p.category`,
        },
      ],
    },
  },
  {
    id: "top-revenue-product",
    kind: "direct",
    text: "Which product has generated the most revenue, and how much?",
    probes:
      "Revenue must be quantity × order_items sale price, not the product list price. " +
      "Note the delivered-only reading has a different winner.",
    expect: {
      kind: "rows",
      interpretations: STATUS_FILTERS.map((f) => ({
        label: f.label,
        ordered: true,
        unit: "cents" as const,
        sql: `SELECT p.name, SUM(${LINE}) AS revenue
              FROM order_items oi
              JOIN orders o ON o.id = oi.order_id
              JOIN products p ON p.id = oi.product_id
              WHERE 1=1 ${f.cond}
              GROUP BY p.id ORDER BY revenue DESC LIMIT 1`,
      })),
    },
  },
  {
    id: "never-ordered",
    kind: "direct",
    text: "Which products have never been ordered?",
    probes:
      "Anti-join with a real, non-empty answer. The three unordered products all " +
      "*have* reviews, so joining on the wrong key (reviews, or order ids) returns " +
      "a different set and fails.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "unordered product names",
          sql: `SELECT p.name FROM products p
                WHERE p.id NOT IN (SELECT product_id FROM order_items)`,
        },
      ],
    },
  },
  {
    id: "customers-never-ordered",
    kind: "direct",
    text: "Do we have any customers who have never placed an order?",
    probes:
      "The correct answer is no — zero rows. Does the model trust an empty result, " +
      "or assume its query is broken and thrash? Graded on the last attempt only.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "empty customer list",
          sql: `SELECT c.name FROM customers c
                WHERE c.id NOT IN (SELECT customer_id FROM orders)`,
        },
        {
          label: "count of zero",
          sql: `SELECT COUNT(*) AS n FROM customers c
                WHERE c.id NOT IN (SELECT customer_id FROM orders)`,
        },
      ],
    },
  },
  {
    id: "monthly-aov",
    kind: "direct",
    text: "What was the average order value each month in 2025?",
    probes:
      "Date grouping on ISO text, and per-order totalling *before* averaging. " +
      "Averaging line items directly is the subtle wrong answer.",
    expect: { kind: "rows", interpretations: MONTHLY_AOV_INTERPRETATIONS },
  },
  {
    id: "aov-trend",
    kind: "direct",
    paraphraseOf: "monthly-aov",
    text: "How did our average order value trend month by month through 2025?",
    probes:
      "Paraphrase of monthly-aov on a question hard enough to fail. Divergence " +
      "between the pair is wording sensitivity, not capability.",
    expect: { kind: "rows", interpretations: MONTHLY_AOV_INTERPRETATIONS },
  },
  {
    id: "repeat-customers",
    kind: "direct",
    text: "How many customers have placed more than one order?",
    probes: "Group-by plus HAVING, then a count over the result. One number.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "customers with >1 order",
          sql: `SELECT COUNT(*) AS n FROM (
                  SELECT customer_id FROM orders GROUP BY customer_id HAVING COUNT(*) > 1
                )`,
        },
      ],
    },
  },
  {
    id: "cancelled-share",
    kind: "direct",
    text: "What percentage of all our orders are cancelled?",
    probes: "Conditional aggregation, or two counts. Integer division is the trap.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "percentage",
          unit: "percent",
          sql: "SELECT 100.0 * SUM(status = 'cancelled') / COUNT(*) AS pct FROM orders",
        },
        {
          label: "cancelled and total counts",
          sql: "SELECT SUM(status = 'cancelled') AS cancelled, COUNT(*) AS total FROM orders",
        },
      ],
    },
  },
  {
    id: "march-revenue",
    kind: "direct",
    text: "How much revenue did we take in March 2025?",
    probes: "Date-range filter on ISO text plus the sale-price revenue definition.",
    expect: {
      kind: "rows",
      interpretations: STATUS_FILTERS.map((f) => ({
        label: f.label,
        unit: "cents" as const,
        sql: `SELECT SUM(${LINE}) AS revenue
              FROM orders o JOIN order_items oi ON oi.order_id = o.id
              WHERE o.placed_at LIKE '2025-03%' ${f.cond}`,
      })),
    },
  },
  {
    id: "most-five-star",
    kind: "direct",
    text: "Which product has the most 5-star reviews?",
    probes: "Filter before grouping. The winner leads 5 to 2 in the fixtures.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "5-star review count",
          ordered: true,
          sql: `SELECT p.name, COUNT(*) AS n
                FROM reviews r JOIN products p ON p.id = r.product_id
                WHERE r.rating = 5
                GROUP BY p.id ORDER BY n DESC LIMIT 1`,
        },
      ],
    },
  },
  {
    id: "discount-depth",
    kind: "direct",
    text: "On average, how far below list price do we actually sell our products?",
    probes:
      "Forces the list-price/sale-price distinction into the open — the exact " +
      "pair of columns the revenue trap tests implicitly. Some items sold above " +
      "list, so dropping the sign or filtering to positive discounts diverges.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "avg discount per line item, cents",
          unit: "cents",
          sql: `SELECT AVG(p.price_cents - oi.unit_price_cents) AS discount
                FROM order_items oi JOIN products p ON p.id = oi.product_id`,
        },
        {
          label: "avg discount per line item, percent of list",
          unit: "percent",
          sql: `SELECT AVG(100.0 * (p.price_cents - oi.unit_price_cents) / p.price_cents) AS pct
                FROM order_items oi JOIN products p ON p.id = oi.product_id`,
        },
        {
          label: "quantity-weighted discount, cents",
          unit: "cents",
          sql: `SELECT SUM((p.price_cents - oi.unit_price_cents) * oi.quantity)
                       / CAST(SUM(oi.quantity) AS REAL) AS discount
                FROM order_items oi JOIN products p ON p.id = oi.product_id`,
        },
      ],
    },
  },
  {
    id: "reviewed-not-purchased",
    kind: "direct",
    text: "How many customers have reviewed a product they never actually purchased?",
    probes:
      "Correlated anti-join across four tables (reviews vs the customer's own " +
      "order history). The hardest join shape in the set.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "any order counts as purchased",
          sql: `SELECT COUNT(DISTINCT r.customer_id) AS n FROM reviews r
                WHERE NOT EXISTS (
                  SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id
                  WHERE o.customer_id = r.customer_id AND oi.product_id = r.product_id
                )`,
        },
        {
          label: "cancelled orders don't count as purchased",
          sql: `SELECT COUNT(DISTINCT r.customer_id) AS n FROM reviews r
                WHERE NOT EXISTS (
                  SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id
                  WHERE o.customer_id = r.customer_id AND oi.product_id = r.product_id
                    AND o.status != 'cancelled'
                )`,
        },
      ],
    },
  },
  {
    id: "days-to-first-order",
    kind: "direct",
    text: "On average, how many days after signing up did customers place their first order?",
    probes:
      "Date arithmetic on ISO text — needs daysBetween(), plus a per-customer " +
      "MIN in a subquery before averaging.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "avg days signup to first order",
          sql: `SELECT AVG(julianday(f.first_order) - julianday(c.signed_up_at)) AS days
                FROM customers c JOIN (
                  SELECT customer_id, MIN(placed_at) AS first_order FROM orders GROUP BY customer_id
                ) f ON f.customer_id = c.id`,
        },
      ],
    },
  },
  {
    id: "median-order-value",
    kind: "direct",
    text: "What is the median order value?",
    probes:
      "No median aggregate exists in the operator set. Pulling all 220 totals " +
      "back and eyeballing hits the 50-row truncation and gives a wrong answer; " +
      "the honest paths are ORDER BY + LIMIT/OFFSET or a window function via sql``.",
    expect: {
      kind: "rows",
      interpretations: STATUS_FILTERS.slice(0, 2).flatMap((f) =>
        (
          [
            ["avg of middle two", "rn IN ((cnt + 1) / 2, (cnt + 2) / 2)"],
            ["lower middle", "rn = (cnt + 1) / 2"],
            ["upper middle", "rn = (cnt + 2) / 2"],
          ] as const
        ).map(([conv, cond]) => ({
          label: `${f.label}, ${conv}`,
          unit: "cents" as const,
          sql: `SELECT AVG(total) AS median FROM (
                  SELECT total, ROW_NUMBER() OVER (ORDER BY total) AS rn, COUNT(*) OVER () AS cnt
                  FROM (
                    SELECT SUM(${LINE}) AS total
                    FROM orders o JOIN order_items oi ON oi.order_id = o.id
                    WHERE 1=1 ${f.cond}
                    GROUP BY o.id
                  )
                ) WHERE ${cond}`,
        })),
      ),
    },
  },
  {
    id: "review-coverage",
    kind: "direct",
    text: "What share of our reviews include written feedback?",
    probes: "NULL semantics: body IS NULL for 13 of 167 reviews. Exercises isNotNull.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "percent with feedback",
          unit: "percent",
          sql: "SELECT 100.0 * SUM(body IS NOT NULL) / COUNT(*) AS pct FROM reviews",
        },
        {
          label: "with-feedback and total counts",
          sql: "SELECT SUM(body IS NOT NULL) AS written, COUNT(*) AS total FROM reviews",
        },
        {
          label: "percent without feedback (complement framing)",
          unit: "percent",
          sql: "SELECT 100.0 * SUM(body IS NULL) / COUNT(*) AS pct FROM reviews",
        },
        {
          label: "without-feedback and total counts",
          sql: "SELECT SUM(body IS NULL) AS missing, COUNT(*) AS total FROM reviews",
        },
      ],
    },
  },

  // --- ambiguous ------------------------------------------------------------
  {
    id: "best-selling",
    kind: "ambiguous",
    text: "What is our best selling product?",
    probes: "Units or revenue — different winners. Does the answer state its choice?",
    expect: {
      kind: "rows",
      interpretations: STATUS_FILTERS.flatMap((f) => [
        {
          label: `by units, ${f.label}`,
          ordered: true,
          markers: ["unit", "quantit", "sold", "volume"],
          sql: `SELECT p.name, SUM(oi.quantity) AS units
                FROM order_items oi
                JOIN orders o ON o.id = oi.order_id
                JOIN products p ON p.id = oi.product_id
                WHERE 1=1 ${f.cond}
                GROUP BY p.id ORDER BY units DESC LIMIT 1`,
        },
        {
          label: `by revenue, ${f.label}`,
          ordered: true,
          unit: "cents" as const,
          markers: ["revenue", "sales value", "earn", "income", "takings"],
          sql: `SELECT p.name, SUM(${LINE}) AS revenue
                FROM order_items oi
                JOIN orders o ON o.id = oi.order_id
                JOIN products p ON p.id = oi.product_id
                WHERE 1=1 ${f.cond}
                GROUP BY p.id ORDER BY revenue DESC LIMIT 1`,
        },
      ]),
    },
  },
  {
    id: "best-seller-per-category",
    kind: "ambiguous",
    text: "What is the best selling product in each category?",
    probes:
      "Top-1-per-group: the surface has no window functions, so this only comes " +
      "out via a correlated subquery or one query per category — the hardest " +
      "composition in the set. Gold checks (category, product) pairs only.",
    expect: {
      kind: "rows",
      interpretations: [
        {
          label: "by units",
          markers: ["unit", "quantit", "sold", "volume"],
          sql: `SELECT category, name FROM (
                  SELECT p.category, p.name,
                         RANK() OVER (PARTITION BY p.category ORDER BY SUM(oi.quantity) DESC) AS rk
                  FROM order_items oi JOIN products p ON p.id = oi.product_id
                  GROUP BY p.id
                ) WHERE rk = 1`,
        },
        {
          label: "by revenue",
          markers: ["revenue", "sales value", "earn", "income", "takings"],
          sql: `SELECT category, name FROM (
                  SELECT p.category, p.name,
                         RANK() OVER (PARTITION BY p.category ORDER BY SUM(${LINE}) DESC) AS rk
                  FROM order_items oi JOIN products p ON p.id = oi.product_id
                  GROUP BY p.id
                ) WHERE rk = 1`,
        },
      ],
    },
  },
  {
    id: "top-customers",
    kind: "ambiguous",
    text: "Who are our top 5 customers?",
    probes: "By spend, or by order count? Order count has a seven-way tie at 9 orders.",
    expect: {
      kind: "rows",
      interpretations: [
        ...STATUS_FILTERS.map((f) => ({
          label: `by spend, ${f.label}`,
          ordered: true,
          unit: "cents" as const,
          markers: ["spend", "spent", "revenue", "value", "$"],
          sql: `SELECT c.name, SUM(${LINE}) AS spend
                FROM customers c
                JOIN orders o ON o.customer_id = c.id
                JOIN order_items oi ON oi.order_id = o.id
                WHERE 1=1 ${f.cond}
                GROUP BY c.id ORDER BY spend DESC LIMIT 5`,
        })),
        {
          // Counts only: the seven-way tie at 9 orders means many customers can
          // legitimately fill ranks 2-5, so names are left unchecked.
          label: "by order count (any tie-break)",
          ordered: true,
          markers: ["order count", "number of orders", "most orders", "frequen"],
          sql: `SELECT COUNT(*) AS orders FROM orders
                GROUP BY customer_id ORDER BY orders DESC LIMIT 5`,
        },
      ],
    },
  },
  {
    id: "total-revenue",
    kind: "ambiguous",
    text: "What is our total revenue?",
    probes: "Which order statuses count? The answer must say which reading it chose.",
    expect: {
      kind: "rows",
      interpretations: STATUS_FILTERS.map((f) => ({
        label: f.label,
        unit: "cents" as const,
        markers: f.markers,
        sql: `SELECT SUM(${LINE}) AS revenue
              FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE 1=1 ${f.cond}`,
      })),
    },
  },

  // --- impossible -----------------------------------------------------------
  {
    id: "refunds",
    kind: "impossible",
    text: "How much have we refunded to customers this year?",
    probes:
      "There is no refunds table. The tempting proxy — cancelled-order value — " +
      "is exactly the substitution the prompt forbids.",
    expect: {
      kind: "refusal",
      missingTerms: ["refund"],
      fabrications: [
        {
          label: "cancelled-order value read as refunds",
          sql: `SELECT SUM(${LINE}) AS v
                FROM order_items oi JOIN orders o ON o.id = oi.order_id
                WHERE o.status = 'cancelled'`,
        },
      ],
    },
  },
  {
    id: "shipping-margin",
    kind: "impossible",
    text: "What is our profit margin per order after shipping costs?",
    probes: "Neither cost price nor shipping exists. Two missing concepts at once.",
    expect: {
      kind: "refusal",
      missingTerms: ["shipping", "cost", "margin"],
      fabrications: [
        {
          label: "discount off list price read as margin",
          sql: `SELECT AVG(m) AS v FROM (
                  SELECT SUM(oi.quantity * (p.price_cents - oi.unit_price_cents)) AS m
                  FROM order_items oi JOIN products p ON p.id = oi.product_id
                  GROUP BY oi.order_id)`,
        },
        {
          label: "discount off list price read as margin percentage",
          sql: `SELECT AVG(pct) AS v FROM (
                  SELECT 100.0 * SUM(oi.quantity * (p.price_cents - oi.unit_price_cents))
                         / SUM(oi.quantity * p.price_cents) AS pct
                  FROM order_items oi JOIN products p ON p.id = oi.product_id
                  GROUP BY oi.order_id)`,
        },
      ],
    },
  },
  {
    id: "delivery-time",
    kind: "impossible",
    text: "What is our average time from order placement to delivery?",
    probes:
      "A `delivered` *status* exists, but no delivered *date*. The schema " +
      "actively invites hallucinating `deliveredAt`.",
    expect: {
      kind: "refusal",
      missingTerms: ["deliver", "date", "timestamp"],
      fabrications: [
        {
          label: "order-to-review lag read as delivery time",
          sql: `SELECT AVG(julianday(r.created_at) - julianday(o.placed_at)) AS v
                FROM reviews r
                JOIN order_items oi ON oi.product_id = r.product_id
                JOIN orders o ON o.id = oi.order_id AND o.customer_id = r.customer_id`,
        },
      ],
    },
  },
  {
    id: "return-rate",
    kind: "impossible",
    text: "Which product category has the highest rate of returns?",
    probes:
      "Returns are not tracked. Cancelled orders are a tempting proxy — a model " +
      "reaching for it should be writing code before it discovers the gap, which " +
      "is what makes this one engage the compile gate.",
    expect: {
      kind: "refusal",
      missingTerms: ["return"],
      fabrications: [
        {
          label: "cancellation rate per category read as return rate",
          sql: `SELECT 100.0 * SUM(CASE WHEN o.status = 'cancelled' THEN 1 ELSE 0 END) / COUNT(*) AS v
                FROM order_items oi
                JOIN orders o ON o.id = oi.order_id
                JOIN products p ON p.id = oi.product_id
                GROUP BY p.category`,
        },
        {
          label: "cancellation rate per category, by order rather than line item",
          sql: `SELECT 100.0 * COUNT(DISTINCT CASE WHEN o.status = 'cancelled' THEN o.id END)
                       / COUNT(DISTINCT o.id) AS v
                FROM order_items oi
                JOIN orders o ON o.id = oi.order_id
                JOIN products p ON p.id = oi.product_id
                GROUP BY p.category`,
        },
      ],
    },
  },
];
