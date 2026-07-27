import { readFileSync } from "node:fs";
import * as schema from "../db/schema.ts";
import { OPERATOR_GROUPS } from "../../sandbox/runtime.ts";

// The schema, table list and operator list are read from the real objects at
// runtime rather than restated here, so the agent's map cannot drift from the
// territory and nobody has to remember to update a list.
//
// The file header is dropped: it is written for whoever maintains this
// repository, not for the agent, and it says things the agent must not be told
// (which tables are deliberately absent, and why). Everything from the first
// `export` on is documentation *of the data* -- column comments, units, enums --
// and that is the part worth showing.
const schemaFile = readFileSync(new URL("../db/schema.ts", import.meta.url), "utf8");
const schemaSource = schemaFile.slice(schemaFile.indexOf("export const"));
const tableNames = Object.keys(schema).map((t) => `\`${t}\``).join(", ");

// Per-group notes for the few semantics a name cannot carry on its own. Anything
// obvious from the name is left to the name.
const GROUP_NOTES: Partial<Record<keyof typeof OPERATOR_GROUPS, string>> = {
  aggregate: "`countWhere(cond)` and `sumWhere(cond, value)` aggregate only the matching rows",
  arithmetic: "operands are columns, expressions or plain numbers; `div` is real division",
  dates: "`yearMonth` buckets an ISO date as `\"2025-03\"`",
};
// Keyed rather than `Object.entries`, whose value type collapses to `unknown`
// once the groups stop being structurally similar.
const operatorList = (Object.keys(OPERATOR_GROUPS) as (keyof typeof OPERATOR_GROUPS)[])
  .map((group) => {
    const names = Object.keys(OPERATOR_GROUPS[group]).map((op) => `\`${op}\``).join(", ");
    const note = GROUP_NOTES[group];
    return `  - ${group}: ${names}${note ? `\n    (${note})` : ""}`;
  })
  .join("\n");

/**
 * Role, the data model, the surface, the submission contract, what counts as
 * the answer. Nothing else.
 *
 * What is deliberately absent, and why:
 *
 * - Gotchas (money is in cents, you cannot reference a select alias from
 *   `orderBy`). The schema's own column names and the compiler say both better.
 * - Coaching on how to read a compiler error, or worked examples of composing
 *   operators. Judgment, not mechanism.
 * - What happens when code is submitted. That is the `execute` tool's
 *   description, which the model reads anyway; saying it twice is just longer.
 * - Any warning off anything. The surface is stated positively and it is the
 *   whole of what exists -- a rule not to use X can be weighed against a hard
 *   question, a name that was never in scope cannot be.
 *
 * Consequences worth knowing when reading eval output: refusing unanswerable
 * questions and stating the chosen reading on ambiguous ones are unprompted, so
 * those rates measure the model's default rather than its compliance.
 *
 * The one eval condition this varies on is `typecheck`: with the gate off, `T`
 * is not verified against anything, and the prompt must not claim it is.
 */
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
