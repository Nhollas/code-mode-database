import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { typecheck, formatDiags, PROJECT_ROOT, disposeTypechecker } from "../src/harness/typecheck.ts";

// Prints exactly what the agent would receive for a set of hand-written queries,
// without spending a single token. Use it to sanity-check that diagnostics are
// readable before pointing a model at them.

const FILE = join(PROJECT_ROOT, "sandbox/query.ts");

const CASES: Array<[string, string]> = [
  [
    "valid query",
    `export default query<{ name: string; revenue: number }[]>(
  db
    .select({ name: products.name, revenue: sum(orderItems.unitPriceCents).mapWith(Number) })
    .from(orderItems)
    .innerJoin(products, eq(products.id, orderItems.productId))
    .groupBy(products.id)
    .limit(3),
);
`,
  ],
  [
    "hallucinated column (orders.totalPrice)",
    `export default query<{ id: number }[]>(
  db.select({ id: orders.id }).from(orders).where(gt(orders.totalPrice, 100)),
);
`,
  ],
  [
    "hallucinated table (refunds)",
    `export default query<{ id: number }[]>(
  db.select({ id: refunds.id }).from(refunds),
);
`,
  ],
  [
    "declared result shape does not match the query",
    `export default query<{ name: string; total: number }[]>(
  db.select({ name: products.name }).from(products),
);
`,
  ],
  [
    "syntax error",
    `export default query<{ id: number }[]>(
  db.select({ id: products.id }.from(products),
);
`,
  ],
];

const ORIGINAL = `// Scratch file. Overwritten on every \`execute\` tool call by agent-authored code.
// Checked in with a trivial valid query so \`npm run typecheck\` passes at rest.
export default query<{ id: number; name: string }[]>(
  db.select({ id: products.id, name: products.name }).from(products).limit(1),
);
`;

for (const [label, code] of CASES) {
  writeFileSync(FILE, code);
  const started = performance.now();
  const diags = typecheck(FILE, code);
  const ms = Math.round(performance.now() - started);

  console.log("\n" + "=".repeat(74));
  console.log(`CASE: ${label}   [${diags.length} error(s), ${ms}ms]`);
  console.log("=".repeat(74));
  console.log(diags.length ? formatDiags(FILE, diags) : "(no errors)");
}

writeFileSync(FILE, ORIGINAL); // leave the scratch file typechecking cleanly
disposeTypechecker();
