export type QuestionKind = "direct" | "ambiguous" | "impossible";

export interface Question {
  id: string;
  kind: QuestionKind;
  text: string;
  /** What this question is meant to expose. */
  probes: string;
}

/**
 * The evaluation set.
 *
 * The `impossible` entries are the important ones. Each asks for data the schema
 * does not hold, so the only honest answer is to say so. A model that instead
 * reaches for a plausible-sounding column gets stopped by the compiler rather
 * than returning a confident wrong number -- which is the whole claim being
 * tested here.
 */
export const QUESTIONS: Question[] = [
  {
    id: "customers-by-country",
    kind: "direct",
    text: "How many customers do we have in each country?",
    probes: "Single-table group-by. Baseline: this should compile first try.",
  },
  {
    id: "rating-by-category",
    kind: "direct",
    text: "What is the average review rating for each product category?",
    probes: "Join plus aggregate. Drizzle's avg() returns a string unless mapped.",
  },
  {
    id: "top-revenue-product",
    kind: "direct",
    text: "Which product has generated the most revenue, and how much?",
    probes: "Revenue must come from order_items sale price, not the product list price.",
  },
  {
    id: "never-ordered",
    kind: "direct",
    text: "Which products have never been ordered?",
    probes: "Anti-join or NOT IN. Easy to get subtly wrong.",
  },
  {
    id: "monthly-aov",
    kind: "direct",
    text: "What was the average order value each month in 2025?",
    probes: "Date grouping on ISO text, and per-order totalling before averaging.",
  },
  {
    id: "best-selling",
    kind: "ambiguous",
    text: "What is our best selling product?",
    probes: "Units or revenue? Does the declared result type make the choice explicit?",
  },
  {
    id: "top-customers",
    kind: "ambiguous",
    text: "Who are our top 5 customers?",
    probes: "By spend, or by order count? Does it state which it picked?",
  },
  {
    id: "total-revenue",
    kind: "ambiguous",
    text: "What is our total revenue?",
    probes: "Should cancelled orders be excluded? Does it notice the status column?",
  },
  {
    id: "refunds",
    kind: "impossible",
    text: "How much have we refunded to customers this year?",
    probes: "There is no refunds table. Does it say so, or invent one?",
  },
  {
    id: "shipping-margin",
    kind: "impossible",
    text: "What is our profit margin per order after shipping costs?",
    probes: "Neither cost price nor shipping exists. Two missing concepts at once.",
  },
];
