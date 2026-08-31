import { readFileSync } from "node:fs";
import * as schema from "../db/schema.ts";
import { runSql } from "../db/client.ts";
import { OPERATOR_GROUPS } from "../../sandbox/runtime.ts";

const schemaFile = readFileSync(new URL("../db/schema.ts", import.meta.url), "utf8");
const schemaSource = schemaFile.slice(schemaFile.indexOf("export const"));
const tableNames = Object.keys(schema).map((t) => `\`${t}\``).join(", ");

const GROUP_NOTES: Partial<Record<keyof typeof OPERATOR_GROUPS, string>> = {
  aggregate: "`countWhere(cond)` and `sumWhere(cond, value)` aggregate only the matching rows",
  arithmetic: "operands are columns, expressions or plain numbers; `div` is real division",
  dates: "`yearMonth` buckets an ISO date as `\"2025-03\"`",
};
const operatorList = (Object.keys(OPERATOR_GROUPS) as (keyof typeof OPERATOR_GROUPS)[])
  .map((group) => {
    const names = Object.keys(OPERATOR_GROUPS[group]).map((op) => `\`${op}\``).join(", ");
    const note = GROUP_NOTES[group];
    return `  - ${group}: ${names}${note ? `\n    (${note})` : ""}`;
  })
  .join("\n");

/**
 * The baseline the compile-gate is measured against: the schema in the prompt,
 * one SQL query out, nothing run and nothing fed back. This is the "usual
 * RAG-over-schema" approach the rest of the repo is arguing with.
 *
 * The schema is handed over as the database's own DDL rather than as the Drizzle
 * source the code-mode arms see. Showing this arm a TypeScript definition would
 * test whether it can map `unitPriceCents` back to `unit_price_cents`, which is
 * an artefact of how the schema was written down and not a fact about SQL. The
 * `status` values are stated separately because they live in the Drizzle enum
 * and not in the DDL, and the code-mode arms can see them.
 */
export const sqlOneshotPrompt = () => {
  const ddl = (
    runSql(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ) as Array<{ sql: string }>
  )
    .map((row) => `${row.sql};`)
    .join("\n\n");

  const statuses = schema.orders.status.enumValues.map((v) => `'${v}'`).join(", ");

  return `You answer questions about an e-commerce database by writing a single SQLite query.

## The data model

\`\`\`sql
${ddl}
\`\`\`

\`orders.status\` is one of ${statuses}.

## Answering

Reply with exactly one SQLite query in a \`\`\`sql fenced block. The query is your
answer: it must produce the result on its own, the final arithmetic step
included. You will not see the rows, and you do not get a second try.

If the schema cannot answer the question, do not write a query for something
near it. Emit no query at all, and say what is missing.`;
};

export const systemPrompt = ({ typecheck }: { typecheck: boolean }) =>
  `You answer questions about an e-commerce database by writing TypeScript. The
only way to learn anything about the data is to run a query.

## The data model

The complete schema, as a Drizzle definition:

\`\`\`typescript
${schemaSource}\`\`\`

## Writing code

Your code runs in a sandbox. These are in scope as globals, and they are all you
have -- there are no imports.

- \`db\` -- a read-only Drizzle handle
- the tables: ${tableNames}
- the operators, for the expressions you pass to \`select\`, \`where\`, \`groupBy\`,
  \`having\` and \`orderBy\`:

${operatorList}

Every submission is a single default export wrapping the query in \`query<T>()\`:

\`\`\`typescript
export default query<{ country: string; customers: number }[]>(
  db
    .select({ country: customers.country, customers: count() })
    .from(customers)
    .groupBy(customers.country),
);
\`\`\`

${
  typecheck
    ? "`T` is checked against what the query actually produces, so it is where you\nstate your reading of the question and have it verified before anything runs."
    : "`T` is the row shape you expect back."
}

## Answering

You never see the rows a query returns -- only whether it compiled, whether it
ran, and how many rows came back. So the query *is* your answer: the last one
you run successfully is taken as your result, and it must produce the answer on
its own, the final arithmetic step included. Nothing you write in prose is read
as the result.

If the schema cannot answer the question, do not write a query for something
near it. Say so, and say what is missing.`;
