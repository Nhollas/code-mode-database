import { parse } from "acorn";
import type * as acorn from "acorn";
import { stripTypeScriptTypes } from "node:module";
import { Data, Effect } from "effect";
import * as schema from "../src/db/schema.ts";
import { createDb } from "../src/db/client.ts";
import { OPERATORS } from "./runtime.ts";

const MAX_STEPS = 100_000;

const BLOCKED_PROPS = new Set(["constructor", "__proto__", "prototype"]);

const SAFE_GLOBALS = { Number, String, Boolean, Math, JSON, Date, Array, Object };

const CONSTRUCTIBLE: ReadonlySet<unknown> = new Set([Date, Array, Object]);

function isIndexable(value: unknown): value is Record<PropertyKey, unknown> {
  return value !== null && value !== undefined;
}

function isCallable(value: unknown): value is (this: unknown, ...args: unknown[]) => unknown {
  return typeof value === "function";
}

function isConstructible(value: unknown): value is new (...args: unknown[]) => unknown {
  return CONSTRUCTIBLE.has(value);
}

function toPropertyKey(key: unknown): PropertyKey {
  return typeof key === "string" || typeof key === "number" || typeof key === "symbol"
    ? key
    : String(key);
}

function toSpread(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TypeError("only arrays can be spread");
  return value;
}

export class ParseError extends Data.TaggedError("ParseError")<{
  readonly message: string;
}> {}

export class UnsupportedNodeError extends Data.TaggedError("UnsupportedNodeError")<{
  readonly message: string;
  readonly nodeType: string;
  readonly offset: number;
}> {}

export class SandboxViolation extends Data.TaggedError("SandboxViolation")<{
  readonly message: string;
}> {}

export class StepBudgetExceeded extends Data.TaggedError("StepBudgetExceeded")<{
  readonly message: string;
}> {}

export class NoDefaultExport extends Data.TaggedError("NoDefaultExport")<{
  readonly message: string;
}> {}

export class QueryRuntimeError extends Data.TaggedError("QueryRuntimeError")<{
  readonly name: string;
  readonly message: string;
}> {}

export type InterpretError =
  | ParseError
  | UnsupportedNodeError
  | SandboxViolation
  | StepBudgetExceeded
  | NoDefaultExport
  | QueryRuntimeError;

const unsupported = (node: acorn.Node) =>
  new UnsupportedNodeError({
    message: `interpreter does not support ${node.type} (offset ${node.start})`,
    nodeType: node.type,
    offset: node.start,
  });

function toInterpretError(error: unknown): InterpretError {
  if (
    error instanceof ParseError ||
    error instanceof UnsupportedNodeError ||
    error instanceof SandboxViolation ||
    error instanceof StepBudgetExceeded ||
    error instanceof NoDefaultExport ||
    error instanceof QueryRuntimeError
  ) {
    return error;
  }
  return new QueryRuntimeError({
    name: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? withCauses(error) : String(error),
  });
}

const MAX_CAUSE_DEPTH = 4;

function withCauses(error: Error): string {
  const parts = [error.message];
  let current: unknown = error.cause;

  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null; depth++) {
    const message = current instanceof Error ? current.message : String(current);
    if (message && !parts.includes(message)) parts.push(message);
    current = current instanceof Error ? current.cause : undefined;
  }

  return parts.join("\ncaused by: ");
}

type Scope = { vars: Map<string, unknown>; parent?: Scope };

function lookup(scope: Scope, name: string): unknown {
  for (let s: Scope | undefined = scope; s; s = s.parent) {
    if (s.vars.has(name)) return s.vars.get(name);
  }
  throw new ReferenceError(`${name} is not defined`);
}

const dbCache = new Map<string | undefined, ReturnType<typeof createDb>>();

function baseEnv(dbPath?: string): Map<string, unknown> {
  const env = new Map<string, unknown>(Object.entries(OPERATORS));
  for (const [name, table] of Object.entries(schema)) env.set(name, table);
  let dbHandle = dbCache.get(dbPath);
  if (!dbHandle) {
    dbHandle = createDb(dbPath, { readOnly: true });
    dbCache.set(dbPath, dbHandle);
  }
  env.set("db", dbHandle);
  env.set("query", <T>(result: PromiseLike<T>): Promise<T> => Promise.resolve(result));
  for (const [name, g] of Object.entries(SAFE_GLOBALS)) env.set(name, g);
  return env;
}

export function interpret(
  source: string,
  opts: { dbPath?: string } = {},
): Effect.Effect<unknown, InterpretError> {
  return Effect.gen(function* () {
    const program = yield* Effect.try({
      try: () => parse(stripTypeScriptTypes(source), { ecmaVersion: "latest", sourceType: "module" }),
      catch: (error) =>
        new ParseError({ message: error instanceof Error ? error.message : String(error) }),
    });

    const defaultExport = yield* Effect.try({
      try: () => evaluate(program, opts.dbPath),
      catch: toInterpretError,
    });

    return yield* Effect.tryPromise({
      try: async () => await defaultExport,
      catch: toInterpretError,
    });
  });
}

function evaluate(program: acorn.Program, dbPath?: string): unknown {
  let steps = 0;
  const tick = (node: acorn.Node) => {
    if (++steps > MAX_STEPS) {
      throw new StepBudgetExceeded({
        message: `interpreter step budget of ${MAX_STEPS} exceeded (offset ${node.start})`,
      });
    }
  };

  const scope: Scope = { vars: baseEnv(dbPath) };
  let defaultExport: unknown;
  let sawDefault = false;

  for (const stmt of program.body) {
    tick(stmt);
    switch (stmt.type) {
      case "ExportDefaultDeclaration": {
        const decl = stmt.declaration;
        if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
          throw unsupported(decl);
        }
        defaultExport = evalExpr(decl, scope);
        sawDefault = true;
        break;
      }
      case "VariableDeclaration":
        execVarDecl(stmt, scope);
        break;
      default:
        throw unsupported(stmt);
    }
  }

  if (!sawDefault) {
    throw new NoDefaultExport({
      message: "query file has no default export -- it must be `export default query<T>(...)`",
    });
  }
  return defaultExport;

  function execVarDecl(decl: acorn.VariableDeclaration, s: Scope): void {
    for (const d of decl.declarations) {
      tick(d);
      if (d.id.type !== "Identifier") throw unsupported(d.id);
      s.vars.set(d.id.name, d.init ? evalExpr(d.init, s) : undefined);
    }
  }

  function getMember(node: acorn.MemberExpression, s: Scope): { obj: unknown; value: unknown } {
    if (node.object.type === "Super") throw unsupported(node.object);
    const obj = evalExpr(node.object, s);
    let key: PropertyKey;
    if (node.computed) {
      if (node.property.type === "PrivateIdentifier") throw unsupported(node.property);
      key = toPropertyKey(evalExpr(node.property, s));
    } else if (node.property.type === "Identifier") {
      key = node.property.name;
    } else {
      throw unsupported(node.property);
    }
    if (BLOCKED_PROPS.has(String(key))) {
      throw new SandboxViolation({ message: `access to "${String(key)}" is not allowed` });
    }
    if (!isIndexable(obj)) {
      if (node.optional) return { obj, value: undefined };
      throw new TypeError(`cannot read "${String(key)}" of ${String(obj)}`);
    }
    return { obj, value: obj[key] };
  }

  function evalExpr(node: acorn.Expression, s: Scope): unknown {
    tick(node);
    switch (node.type) {
      case "Literal":
        return node.value;
      case "Identifier":
        return lookup(s, node.name);
      case "TemplateLiteral": {
        let out = "";
        node.quasis.forEach((q, i) => {
          out += q.value.cooked ?? "";
          const expr = node.expressions[i];
          if (expr !== undefined) out += String(evalExpr(expr, s));
        });
        return out;
      }
      case "TaggedTemplateExpression": {
        const strings: TemplateStringsArray = Object.assign(
          node.quasi.quasis.map((q) => q.value.cooked ?? ""),
          { raw: node.quasi.quasis.map((q) => q.value.raw) },
        );
        const values = node.quasi.expressions.map((e) => evalExpr(e, s));
        if (node.tag.type === "MemberExpression") {
          const { obj, value } = getMember(node.tag, s);
          if (!isCallable(value)) throw new TypeError(`${propName(node.tag)} is not a function`);
          return value.call(obj, strings, ...values);
        }
        const tag = evalExpr(node.tag, s);
        if (!isCallable(tag)) throw new TypeError("template tag is not a function");
        return tag(strings, ...values);
      }
      case "ArrayExpression":
        return node.elements.flatMap((el) => {
          if (el === null) return [undefined];
          if (el.type === "SpreadElement") return toSpread(evalExpr(el.argument, s));
          return [evalExpr(el, s)];
        });
      case "ObjectExpression": {
        const out: Record<PropertyKey, unknown> = {};
        for (const prop of node.properties) {
          tick(prop);
          if (prop.type === "SpreadElement") {
            Object.assign(out, evalExpr(prop.argument, s));
            continue;
          }
          if (prop.kind !== "init") throw unsupported(prop);
          let key: PropertyKey;
          if (prop.computed) key = toPropertyKey(evalExpr(prop.key, s));
          else if (prop.key.type === "Identifier") key = prop.key.name;
          else if (prop.key.type === "Literal") key = String(prop.key.value);
          else throw unsupported(prop.key);
          out[key] = evalExpr(prop.value, s);
        }
        return out;
      }
      case "MemberExpression":
        return getMember(node, s).value;
      case "CallExpression": {
        const args = node.arguments.flatMap((a) =>
          a.type === "SpreadElement" ? toSpread(evalExpr(a.argument, s)) : [evalExpr(a, s)],
        );
        if (node.callee.type === "MemberExpression") {
          const { obj, value } = getMember(node.callee, s);
          if (!isCallable(value)) {
            throw new TypeError(`${propName(node.callee)} is not a function`);
          }
          return value.apply(obj, args);
        }
        if (node.callee.type === "Super") throw unsupported(node.callee);
        const fn = evalExpr(node.callee, s);
        if (!isCallable(fn)) throw new TypeError("callee is not a function");
        return fn(...args);
      }
      case "NewExpression": {
        const ctor = evalExpr(node.callee, s);
        const args = node.arguments.map((a) => {
          if (a.type === "SpreadElement") throw unsupported(a);
          return evalExpr(a, s);
        });
        if (!isConstructible(ctor)) {
          throw new SandboxViolation({ message: "only Date, Array, and Object may be constructed" });
        }
        return new ctor(...args);
      }
      case "ArrowFunctionExpression": {
        if (node.body.type === "BlockStatement") throw unsupported(node.body);
        const body = node.body;
        return (...args: unknown[]) => {
          const inner: Scope = { vars: new Map(), parent: s };
          node.params.forEach((p, i) => {
            if (p.type !== "Identifier") throw unsupported(p);
            inner.vars.set(p.name, args[i]);
          });
          return evalExpr(body, inner);
        };
      }
      case "BinaryExpression": {
        if (node.left.type === "PrivateIdentifier") throw unsupported(node.left);
        const l = evalExpr(node.left, s);
        const r = evalExpr(node.right, s);
        switch (node.operator) {
          case "===":
            return l === r;
          case "!==":
            return l !== r;
          case "+": {
            if (typeof l === "number" && typeof r === "number") return l + r;
            if (typeof l === "string" && typeof r === "string") return l + r;
            throw new TypeError(`+ needs two numbers or two strings (offset ${node.start})`);
          }
          case "-":
          case "*":
          case "/":
          case "%":
          case "**": {
            if (typeof l !== "number" || typeof r !== "number") {
              throw new TypeError(`${node.operator} needs number operands (offset ${node.start})`);
            }
            switch (node.operator) {
              case "-": return l - r;
              case "*": return l * r;
              case "/": return l / r;
              case "%": return l % r;
              case "**": return l ** r;
            }
          }
          case "<":
          case ">":
          case "<=":
          case ">=": {
            if (typeof l === "number" && typeof r === "number") {
              switch (node.operator) {
                case "<": return l < r;
                case ">": return l > r;
                case "<=": return l <= r;
                case ">=": return l >= r;
              }
            }
            if (typeof l === "string" && typeof r === "string") {
              switch (node.operator) {
                case "<": return l < r;
                case ">": return l > r;
                case "<=": return l <= r;
                case ">=": return l >= r;
              }
            }
            throw new TypeError(
              `${node.operator} needs two numbers or two strings (offset ${node.start})`,
            );
          }
          default:
            throw unsupported(node);
        }
      }
      case "LogicalExpression": {
        const l = evalExpr(node.left, s);
        switch (node.operator) {
          case "&&": return l ? evalExpr(node.right, s) : l;
          case "||": return l ? l : evalExpr(node.right, s);
          case "??": return l ?? evalExpr(node.right, s);
        }
      }
      case "ConditionalExpression":
        return evalExpr(node.test, s) ? evalExpr(node.consequent, s) : evalExpr(node.alternate, s);
      case "UnaryExpression": {
        const v = evalExpr(node.argument, s);
        switch (node.operator) {
          case "-": {
            if (typeof v !== "number") {
              throw new TypeError(`unary - needs a number (offset ${node.start})`);
            }
            return -v;
          }
          case "+": {
            if (typeof v === "number") return v;
            if (typeof v === "string" || typeof v === "boolean") return Number(v);
            throw new TypeError(`unary + needs a number, string, or boolean (offset ${node.start})`);
          }
          case "!":
            return !v;
          case "typeof":
            return typeof v;
          default:
            throw unsupported(node);
        }
      }
      default:
        throw unsupported(node);
    }
  }

  function propName(node: acorn.MemberExpression): string {
    return node.property.type === "Identifier" ? node.property.name : "(computed)";
  }
}
