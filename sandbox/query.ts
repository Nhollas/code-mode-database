// Scratch file. Overwritten on every `execute` tool call by agent-authored code.
// Checked in with a trivial valid query so `npm run typecheck` passes at rest.
export default query<{ id: number; name: string }[]>(
  db.select({ id: products.id, name: products.name }).from(products).limit(1),
);
