// Language features that keep exploration from seeing into a target, as rules a
// codebase can blocklist. "run" rules come from what runs report (data was
// input data at that line), "static" rules from the sources and types alone.
// `// concolic-allow <rule>: <reason>` on the line or the one above allows one.
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ENGINE_SHIM_NAMES, SHIMS_DIR } from "../../frontend/src/index.ts";
import { LRE_FLAG, regexTestTerm, RegexUnsupported } from "./regex.ts";

export interface Rule {
  id: string;
  source: "static" | "run";
  why: string;
  fix: string;
}

export const RULES: readonly Rule[] = [
  {
    id: "unmodeled-call",
    source: "run",
    why: "a native the engine cannot follow was given input data: its result is a plain value",
    fix: "use a modeled operation, or write it in code the engine can trace",
  },
  {
    id: "symbolic-key",
    source: "run",
    why: "an object or array was read by a key that comes from the input",
    fix: "use a Map (lookups of up to 32 keys are followed) or compare the key",
  },
  {
    id: "unsupported-operand",
    source: "run",
    why: "an operator was given a value it cannot express, such as an object coerced by + or ==",
    fix: "convert explicitly (String(), Number()) and compare with ===",
  },
  {
    id: "bitwise-mix",
    source: "run",
    why: "a bitwise operator on the path puts the query in bit-vectors, which have no string length, division or fractions: the condition was left out",
    fix: "use Math.trunc, % or / instead of | 0, >>> 0 and & on input data",
  },
  {
    id: "untranslatable",
    source: "run",
    why: "a condition has no SMT form and was left out of the queries",
    fix: "rewrite the condition with operations the solver has",
  },
  {
    id: "checkpoint-refused",
    source: "run",
    why: "a branch on input inside a native callback cannot be resumed from: it runs from the start",
    fix: "use a for...of loop on hot paths",
  },
  {
    id: "unmodeled-type",
    source: "static",
    why: "no input is generated for this part of a parameter's type",
    fix: "declare a type that says what the value holds (not any, unknown, object, a class or bigint)",
  },
  {
    id: "eval",
    source: "static",
    why: "code built from strings cannot be traced to its source",
    fix: "write the code out",
  },
  {
    id: "regex-unsupported",
    source: "static",
    why: "the regular expression cannot be followed, so what depends on the match is not explored",
    fix: "rewrite without the feature, or check the string with string methods",
  },
  {
    id: "node-builtin",
    source: "static",
    why: "the Node module has no stand-in in the engine: calling it throws",
    fix: "put it behind a dependency that can be mocked",
  },
];

const BY_ID = new Map(RULES.map((r) => [r.id, r]));
export const ruleById = (id: string): Rule => BY_ID.get(id)!;

export interface FeatureHit {
  rule: string;
  detail: string;
  /** absolute file and 1-based position; `endLine` for a hit spanning lines */
  source?: { file: string; line: number; column: number; endLine?: number };
  count: number;
  /** the reason of an allow comment covering it */
  allowed?: string;
}

/** `rule` or `rule:detail`, as configs name them */
export function matchesRule(pattern: string, hit: FeatureHit): boolean {
  const i = pattern.indexOf(":");
  if (i < 0) return pattern === hit.rule;
  return pattern.slice(0, i) === hit.rule && pattern.slice(i + 1) === hit.detail;
}

/** throws for a pattern naming no rule, so a typo does not silently allow all */
export function checkRulePatterns(patterns: readonly string[]): void {
  for (const p of patterns) {
    if (!BY_ID.has(p.split(":")[0]!)) {
      throw new Error(`no rule "${p}" (rules: ${RULES.map((r) => r.id).join(", ")})`);
    }
  }
}

/**
 * Natives the engine reports as unmodeled that only store or hand on values,
 * or look at structure: no condition on the input is lost through them.
 */
const ONLY_MOVES = new Set([
  "push", "unshift", "isArray", "assign", "create", "defineProperty", "defineProperties",
  "getPrototypeOf", "setPrototypeOf", "freeze", "seal", "preventExtensions", "bind",
]);

/** the rule an event of `Session.unmodeled()` falls under, if any */
function ruleOf(kind: string, detail: string): string | undefined {
  switch (kind) {
    case "unmodeled-call":
      return ONLY_MOVES.has(detail) ? undefined : kind;
    case "unsupported-operand":
    case "checkpoint-refused":
    case "unmodeled-type":
      return kind;
    case "symbolic-key":
    case "symbolic-index":
      return "symbolic-key";
    case "untranslatable":
      return detail.includes("bit-vector") ? "bitwise-mix" : "untranslatable";
    // model-divergent is a fault of the engine's model, unmodeled-refinement of a declaration
    default:
      return undefined;
  }
}

/** code a target's author can change: not a dependency, shim or the harness */
export function isOwnSource(file: string): boolean {
  return !file.includes("/node_modules/") && !file.startsWith(SHIMS_DIR) && !file.endsWith("<harness>");
}

/**
 * The hits among the events of `Session.unmodeled()`. An `unmodeled-type` has
 * no position of its own: it is put at the target's parameter list.
 */
export function eventHits(
  events: readonly { kind: string; detail: string; source?: { file: string; line: number; column: number }; count: number }[],
  target?: { file: string; exportName: string },
): FeatureHit[] {
  const params = target ? parameterRange(target.file, target.exportName) : undefined;
  const out: FeatureHit[] = [];
  for (const e of events) {
    const rule = ruleOf(e.kind, e.detail);
    if (!rule) continue;
    const source = e.source ?? (rule === "unmodeled-type" ? params : undefined);
    if (source && !isOwnSource(source.file)) continue;
    out.push({ rule, detail: e.detail, source, count: e.count });
  }
  return out;
}

/** the lines of the parameter list of `exportName` in `file` */
function parameterRange(file: string, exportName: string): FeatureHit["source"] {
  const sf = parse(file);
  if (!sf) return undefined;
  let found: ts.SignatureDeclaration | undefined;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isFunctionDeclaration(n) && (n.name?.text === exportName || (exportName === "default" && !n.name))) found = n;
    else if (ts.isVariableDeclaration(n) && n.name.getText(sf) === exportName && n.initializer) {
      if (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) found = n.initializer;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (!found) return { file, line: 1, column: 1 };
  const at = (pos: number) => sf.getLineAndCharacterOfPosition(pos);
  const start = at(found.getStart(sf));
  return { file, line: start.line + 1, column: start.character + 1, endLine: at(found.parameters.end).line + 1 };
}

function parse(file: string): ts.SourceFile | undefined {
  try {
    return ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  } catch {
    return undefined;
  }
}

// ---- static scan -----------------------------------------------------------

const BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));
const SHIMMED = new Set<string>(ENGINE_SHIM_NAMES);

interface Models {
  parsePattern(source: string): { nonAscii: boolean };
}
let models: Models | undefined;
/** host/models.js, which also loads in Node: its parser says what it declines */
function loadModels(): Models {
  const file = fileURLToPath(new URL("../../../host/models.js", import.meta.url));
  return (models ??= vm.runInThisContext(readFileSync(file, "utf8")) as Models);
}

/** why the models (exec, replace, match, split, search) would leave a pattern to the native */
function modelDeclines(source: string, flags: string): string | undefined {
  const flag = [...flags].find((f) => !"gimsy".includes(f));
  if (flag) return `the ${flag} flag`;
  try {
    if (loadModels().parsePattern(source).nonAscii && flags.includes("i")) return "case folding beyond ASCII";
  } catch (e) {
    return (e as Error).message;
  }
  return undefined;
}

const FLAG_BITS: Record<string, number> = {
  g: LRE_FLAG.GLOBAL, i: LRE_FLAG.IGNORECASE, m: LRE_FLAG.MULTILINE, s: LRE_FLAG.DOTALL,
  u: LRE_FLAG.UNICODE, y: LRE_FLAG.STICKY, d: LRE_FLAG.INDICES, v: LRE_FLAG.UNICODE_SETS,
};

/** why `test` cannot follow a pattern: it is compiled for the solver, or with g or y modeled */
function testDeclines(source: string, flags: string): string | undefined {
  if (/[gy]/.test(flags)) return modelDeclines(source, flags);
  try {
    regexTestTerm("s", source, [...flags].reduce((a, f) => a | (FLAG_BITS[f] ?? 0), 0));
  } catch (e) {
    if (e instanceof RegexUnsupported) return e.message.replace(/ in \/.*\/$/, "");
    throw e;
  }
  return undefined;
}

const MODELED_METHODS = new Set(["replace", "replaceAll", "match", "search", "split"]);

/** which of the two ways of following a pattern its use takes; both if unclear */
function regexProblem(node: ts.Node, source: string, flags: string): string | undefined {
  const parent = node.parent;
  if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    if (parent.name.text === "test") return testDeclines(source, flags);
    if (parent.name.text === "exec") return modelDeclines(source, flags);
  }
  if (parent && ts.isCallExpression(parent) && parent.arguments[0] === node && ts.isPropertyAccessExpression(parent.expression)) {
    if (MODELED_METHODS.has(parent.expression.name.text)) return modelDeclines(source, flags);
  }
  const model = modelDeclines(source, flags);
  if (model) return model;
  const test = testDeclines(source, flags);
  return test && `${test} (test() only)`;
}

/** the hits the source file shows on its own */
export function scanSource(file: string): FeatureHit[] {
  const sf = parse(file);
  if (!sf) return [];
  const out: FeatureHit[] = [];
  const add = (rule: string, detail: string, node: ts.Node) => {
    const at = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    out.push({ rule, detail, source: { file, line: at.line + 1, column: at.character + 1 }, count: 1 });
  };
  const moduleName = (spec: ts.Node | undefined) => {
    if (!spec || !ts.isStringLiteralLike(spec)) return;
    const name = spec.text.replace(/^node:/, "");
    const builtin = spec.text.startsWith("node:") || BUILTINS.has(name);
    if (builtin && !SHIMMED.has(name)) add("node-builtin", name, spec);
  };
  const regex = (node: ts.Node, source: string, flags: string) => {
    const why = regexProblem(node, source, flags);
    if (why) add("regex-unsupported", `/${source}/${flags}: ${why}`, node);
  };
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n)) {
      if (!n.importClause?.isTypeOnly) moduleName(n.moduleSpecifier);
    } else if (ts.isExportDeclaration(n)) {
      if (!n.isTypeOnly) moduleName(n.moduleSpecifier);
    } else if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const callee = n.expression;
      const args = n.arguments ?? ([] as unknown as ts.NodeArray<ts.Expression>);
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) moduleName(args[0]);
      else if (ts.isIdentifier(callee) && (callee.text === "eval" || callee.text === "Function")) add("eval", callee.text, n);
      else if (ts.isIdentifier(callee) && callee.text === "RegExp" && args[0] && ts.isStringLiteralLike(args[0])) {
        const flags = args[1];
        if (!flags || ts.isStringLiteralLike(flags)) regex(n, args[0].text, flags ? (flags as ts.StringLiteralLike).text : "");
      }
    } else if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      const text = (n as ts.RegularExpressionLiteral).text;
      const i = text.lastIndexOf("/");
      regex(n, text.slice(1, i), text.slice(i + 1));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** the static hits in every one of a target's own sources */
export function scanSources(files: readonly string[]): FeatureHit[] {
  return files.filter(isOwnSource).flatMap((f) => scanSource(path.resolve(f)));
}

// ---- allow comments ----------------------------------------------------------

const ALLOW = /\/\/\s*concolic-allow\s+([\w-]+(?::[^\s:]+)?)\s*:\s*(\S.*)/;

/** marks the hits an allow comment on their line, or the one above, covers */
export function applyAllows(hits: FeatureHit[]): FeatureHit[] {
  const files = new Map<string, string[]>();
  const lines = (file: string) => {
    let l = files.get(file);
    if (!l) {
      try {
        l = readFileSync(file, "utf8").split("\n");
      } catch {
        l = [];
      }
      files.set(file, l);
    }
    return l;
  };
  for (const h of hits) {
    if (!h.source) continue;
    const l = lines(h.source.file);
    for (let n = h.source.line - 1; n <= (h.source.endLine ?? h.source.line); n++) {
      const m = ALLOW.exec(l[n - 1] ?? "");
      if (m && matchesRule(m[1]!, h)) h.allowed = m[2]!.trim();
    }
  }
  return hits;
}
