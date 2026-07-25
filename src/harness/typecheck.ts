import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { API, DiagnosticCategory, type Diagnostic } from "typescript/unstable/sync";
import { Effect, Scope } from "effect";

export const PROJECT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TSCONFIG = join(PROJECT_ROOT, "tsconfig.json");

// Drizzle's inferred types are large. An unabridged mismatch can run to thousands
// of characters of expanded generics, which buries the actionable sentence and
// floods the agent's context. These caps keep a diagnostic readable.
const MAX_MESSAGE_CHARS = 400;
const MAX_DIAGNOSTICS = 5;
// Type arguments longer than this are replaced with `<...>`. Tuned so that a row
// shape like `PromiseLike<{ name: string; total: number; }[]>` survives intact
// while `SQLiteSelectBase<"products", "async", ...>` collapses.
const MAX_TYPE_ARG_CHARS = 80;
const MAX_LEAVES = 3;

export interface Diag {
  line: number; // 1-based
  column: number; // 1-based
  code: number;
  text: string;
  frame: string;
}

/**
 * The compiler server as a scoped service.
 *
 * The API spawns a native tsgo process; the scope owns it, so it is reused
 * across every `check` within a run and closed exactly once when the scope
 * ends -- no manual dispose calls threaded through callers.
 */
export class Typechecker extends Effect.Service<Typechecker>()(
  "code-mode-database/harness/Typechecker",
  {
    scoped: Effect.gen(function* () {
      // Spawning the native tsgo process is the expensive part, so it is
      // deferred to the first `check` -- paths that never compile anything
      // (usage errors, argument validation) never pay for it. The service's
      // scope still owns the process and closes it exactly once.
      const scope = yield* Effect.scope;
      const api = yield* Effect.cached(
        Effect.acquireRelease(
          Effect.sync(() => new API({ cwd: PROJECT_ROOT })),
          (api) => Effect.sync(() => api.close()),
        ).pipe(Scope.extend(scope)),
      );

      return {
        /**
         * Typechecks one file in the real project and returns its errors.
         *
         * `sourceText` must be the content already written to `file` on disk --
         * the compiler reads from disk, and it is used here only to render code
         * frames. Pass `newFile` when the file did not exist in the previous
         * snapshot (per-run scratch files), so the compiler discovers it rather
         * than re-reading a known one. A missing project is a setup defect, not
         * a recoverable error, so it dies rather than surfacing in the error
         * channel.
         */
        check: (
          file: string,
          sourceText: string,
          opts: { newFile?: boolean } = {},
        ): Effect.Effect<Diag[]> =>
          Effect.map(api, (api) => {
            const snapshot = api.updateSnapshot({
              openProjects: [TSCONFIG],
              fileChanges: opts.newFile ? { created: [file] } : { changed: [file] },
            });

            try {
              const project = snapshot.getProject(TSCONFIG) ?? snapshot.getDefaultProjectForFile(file);
              if (!project) throw new Error(`no TypeScript project covers ${file}`);

              const syntactic = project.program.getSyntacticDiagnostics(file);
              // A file that does not parse produces meaningless type errors; report only the parse failure.
              const raw = syntactic.length > 0 ? syntactic : project.program.getSemanticDiagnostics(file);

              return raw
                .filter((d) => d.category === DiagnosticCategory.Error)
                .slice(0, MAX_DIAGNOSTICS)
                .map((d) => ({
                  ...offsetToLineCol(sourceText, d.pos),
                  code: d.code,
                  text: summarise(d),
                  frame: codeFrame(sourceText, d.pos, d.end),
                }));
            } finally {
              snapshot.dispose();
            }
          }),

        /**
         * Tells the compiler a scratch file is gone, so snapshots stop
         * accumulating dead entries across a long suite run.
         */
        forget: (file: string): Effect.Effect<void> =>
          Effect.map(api, (api) => {
            api
              .updateSnapshot({ openProjects: [TSCONFIG], fileChanges: { deleted: [file] } })
              .dispose();
          }),
      };
    }),
  },
) {}

function offsetToLineCol(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lastBreak = -1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      lastBreak = i;
    }
  }
  return { line, column: offset - lastBreak };
}

/**
 * Replaces oversized generic type arguments with `<...>`.
 *
 * A Drizzle builder's printed type is mostly column metadata that says nothing
 * about why the code is wrong. Collapsing it recursively keeps short, meaningful
 * arguments (the declared row shape) and discards the noise around them.
 */
function collapseGenerics(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "<") {
      out += text[i];
      continue;
    }

    // Find the matching '>' for this '<'.
    let depth = 0;
    let end = -1;
    for (let j = i; j < text.length; j++) {
      if (text[j] === "<") depth++;
      else if (text[j] === ">" && --depth === 0) {
        end = j;
        break;
      }
    }
    if (end === -1) {
      // TypeScript pre-elided this type ("SQLiteColumn<....."), so there is no
      // matching '>'. Collapse to the end of the quoted type name.
      const closingQuote = text.indexOf("'", i);
      out += "<...>";
      if (closingQuote === -1) return out;
      i = closingQuote - 1;
      continue;
    }

    const inner = text.slice(i + 1, end);
    out += inner.length > MAX_TYPE_ARG_CHARS ? "<...>" : `<${collapseGenerics(inner)}>`;
    i = end;
  }
  return out;
}

function truncate(s: string, limit: number): string {
  return s.length <= limit ? s : `${s.slice(0, limit)} […]`;
}

/** Collects the messages at the tips of the chain, which carry the specific cause. */
function leafMessages(d: Diagnostic, acc: string[] = []): string[] {
  const children = d.messageChain ?? [];
  if (children.length === 0) {
    if (acc.length < MAX_LEAVES) acc.push(d.text);
    return acc;
  }
  for (const child of children) leafMessages(child, acc);
  return acc;
}

/**
 * Renders a diagnostic as its outermost claim plus the innermost cause.
 *
 * TypeScript orders a message chain outermost-first, so for a deeply generic
 * type the useful sentence is the *last* one -- "Property 'total' is missing..."
 * sits beneath four layers of `PromiseLike` plumbing. Truncating from the top
 * keeps the framing and throws away the answer, so the intermediate layers are
 * dropped instead.
 */
function summarise(d: Diagnostic): string {
  const head = truncate(collapseGenerics(d.text), MAX_MESSAGE_CHARS);
  const leaves = leafMessages(d)
    .filter((text) => text !== d.text)
    .map((text) => `  -> ${truncate(collapseGenerics(text), MAX_MESSAGE_CHARS)}`);
  return [head, ...leaves].join("\n");
}

/** Renders the offending source line with a `~~~~` underline, as tsc does. */
function codeFrame(source: string, pos: number, end: number): string {
  const lines = source.split("\n");
  const { line, column } = offsetToLineCol(source, pos);
  const text = lines[line - 1] ?? "";

  // Clamp the squiggle to this line; multi-line spans would otherwise overrun.
  const width = Math.max(1, Math.min(end - pos, text.length - (column - 1)));
  const gutter = String(line);
  return (
    `${gutter} | ${text}\n` +
    `${" ".repeat(gutter.length)} | ${" ".repeat(Math.max(0, column - 1))}${"~".repeat(width)}`
  );
}

/** Formats diagnostics into the block of text handed back to the agent. */
export function formatDiags(file: string, diags: Diag[]): string {
  const name = relative(PROJECT_ROOT, file);
  return diags
    .map((d) => `${name}:${d.line}:${d.column} - error TS${d.code}: ${d.text}\n\n${d.frame}`)
    .join("\n\n");
}
