import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { API, DiagnosticCategory, type Diagnostic } from "typescript/unstable/sync";
import { Effect, Scope } from "effect";

export const PROJECT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TSCONFIG = join(PROJECT_ROOT, "tsconfig.json");

const MAX_MESSAGE_CHARS = 400;
const MAX_DIAGNOSTICS = 5;
const MAX_TYPE_ARG_CHARS = 80;
const MAX_LEAVES = 3;

export interface Diag {
  line: number;
  column: number;
  code: number;
  text: string;
  frame: string;
}

export class Typechecker extends Effect.Service<Typechecker>()(
  "code-mode-database/harness/Typechecker",
  {
    scoped: Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const api = yield* Effect.cached(
        Effect.acquireRelease(
          Effect.sync(() => new API({ cwd: PROJECT_ROOT })),
          (api) => Effect.sync(() => api.close()),
        ).pipe(Scope.extend(scope)),
      );

      return {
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

function collapseGenerics(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "<") {
      out += text[i];
      continue;
    }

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

function leafMessages(d: Diagnostic, acc: string[] = []): string[] {
  const children = d.messageChain ?? [];
  if (children.length === 0) {
    if (acc.length < MAX_LEAVES) acc.push(d.text);
    return acc;
  }
  for (const child of children) leafMessages(child, acc);
  return acc;
}

function summarise(d: Diagnostic): string {
  const head = truncate(collapseGenerics(d.text), MAX_MESSAGE_CHARS);
  const leaves = leafMessages(d)
    .filter((text) => text !== d.text)
    .map((text) => `  -> ${truncate(collapseGenerics(text), MAX_MESSAGE_CHARS)}`);
  return [head, ...leaves].join("\n");
}

function codeFrame(source: string, pos: number, end: number): string {
  const lines = source.split("\n");
  const { line, column } = offsetToLineCol(source, pos);
  const text = lines[line - 1] ?? "";

  const width = Math.max(1, Math.min(end - pos, text.length - (column - 1)));
  const gutter = String(line);
  return (
    `${gutter} | ${text}\n` +
    `${" ".repeat(gutter.length)} | ${" ".repeat(Math.max(0, column - 1))}${"~".repeat(width)}`
  );
}

export function formatDiags(file: string, diags: Diag[]): string {
  const name = relative(PROJECT_ROOT, file);
  return diags
    .map((d) => `${name}:${d.line}:${d.column} - error TS${d.code}: ${d.text}\n\n${d.frame}`)
    .join("\n\n");
}
