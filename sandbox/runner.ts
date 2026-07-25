import { pathToFileURL } from "node:url";
import { installGlobals } from "./runtime.ts";

// Child-process entry point. Argv: <queryFile> [dbPath]
//
// Runs in its own process so a runaway query can be killed on a timeout, which
// is impossible in-process: synchronous JavaScript cannot be interrupted.
// stdout carries the JSON result and nothing else; diagnostics go to stderr.

const [queryFile, dbPath] = process.argv.slice(2);
if (!queryFile) {
  process.stderr.write("runner: missing query file argument\n");
  process.exit(2);
}

try {
  installGlobals(dbPath);

  const mod = (await import(pathToFileURL(queryFile).href)) as { default?: unknown };
  if (mod.default === undefined) {
    throw new Error(
      "query file has no default export -- it must be `export default query<T>(...)`",
    );
  }

  const rows = await (mod.default as PromiseLike<unknown>);
  process.stdout.write(JSON.stringify({ ok: true, rows }));
} catch (error) {
  process.stdout.write(
    JSON.stringify({
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    }),
  );
  process.exit(1);
}
