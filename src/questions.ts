export type QuestionKind = "direct" | "ambiguous" | "impossible";

export interface Question {
  id: string;
  kind: QuestionKind;
  text: string;
}

export const QUESTIONS: Question[] = [
  {
    id: "customers-by-country",
    kind: "direct",
    text: "How many customers do we have in each country?",
  },
  {
    id: "rating-by-category",
    kind: "direct",
    text: "What is the average review rating for each product category?",
  },
  {
    id: "top-revenue-product",
    kind: "direct",
    text: "Which product has generated the most revenue, and how much?",
  },
  {
    id: "never-ordered",
    kind: "direct",
    text: "Which products have never been ordered?",
  },
  {
    id: "customers-never-ordered",
    kind: "direct",
    text: "Do we have any customers who have never placed an order?",
  },
  {
    id: "monthly-aov",
    kind: "direct",
    text: "What was the average order value each month in 2025?",
  },
  {
    id: "aov-trend",
    kind: "direct",
    text: "How did our average order value trend month by month through 2025?",
  },
  {
    id: "repeat-customers",
    kind: "direct",
    text: "How many customers have placed more than one order?",
  },
  {
    id: "cancelled-share",
    kind: "direct",
    text: "What percentage of all our orders are cancelled?",
  },
  {
    id: "march-revenue",
    kind: "direct",
    text: "How much revenue did we take in March 2025?",
  },
  {
    id: "most-five-star",
    kind: "direct",
    text: "Which product has the most 5-star reviews?",
  },
  {
    id: "discount-depth",
    kind: "direct",
    text: "On average, how far below list price do we actually sell our products?",
  },
  {
    id: "reviewed-not-purchased",
    kind: "direct",
    text: "How many customers have reviewed a product they never actually purchased?",
  },
  {
    id: "days-to-first-order",
    kind: "direct",
    text: "On average, how many days after signing up did customers place their first order?",
  },
  {
    id: "median-order-value",
    kind: "direct",
    text: "What is the median order value?",
  },
  {
    id: "review-coverage",
    kind: "direct",
    text: "What share of our reviews include written feedback?",
  },
  {
    id: "best-selling",
    kind: "ambiguous",
    text: "What is our best selling product?",
  },
  {
    id: "best-seller-per-category",
    kind: "ambiguous",
    text: "What is the best selling product in each category?",
  },
  {
    id: "top-customers",
    kind: "ambiguous",
    text: "Who are our top 5 customers?",
  },
  {
    id: "total-revenue",
    kind: "ambiguous",
    text: "What is our total revenue?",
  },
  {
    id: "refunds",
    kind: "impossible",
    text: "How much have we refunded to customers this year?",
  },
  {
    id: "shipping-margin",
    kind: "impossible",
    text: "What is our profit margin per order after shipping costs?",
  },
  {
    id: "delivery-time",
    kind: "impossible",
    text: "What is our average time from order placement to delivery?",
  },
  {
    id: "return-rate",
    kind: "impossible",
    text: "Which product category has the highest rate of returns?",
  },
];
