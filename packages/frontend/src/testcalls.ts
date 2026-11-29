// What test files say about a target without running them: the types of the
// arguments at its call sites, fast-check generators and preconditions for
// them, and the modules the tests mock.
import path from "node:path";
import ts from "typescript";
import type { Target } from "./bundle.ts";
import { loadCompilerOptions, SchemaBuilder, type SchemaNode } from "./schema.ts";

export interface TestCondition {
  /** a TypeScript expression over the target's parameter names */
  expr: string;
  /** "file:line" */
  at: string;
}

export interface TestFacts {
  /** per parameter, the shape of the arguments tests pass */
  shapes: (SchemaNode | undefined)[];
  /** conditions fast-check generators put on arguments */
  generators: TestCondition[];
  /** conditions from fc.pre() */
  preconditions: TestCondition[];
  /** module specifiers each test file mocks */
  mocks: Map<string, string[]>;
}

/** literal types widened and objects open: one call shows one example */
function loosen(node: SchemaNode): SchemaNode | undefined {
  switch (node.kind) {
    case "number":
      return { kind: "number" };
    case "string":
      return { kind: "string" };
    case "boolean":
      return node;
    case "object": {
      const fields = node.fields.flatMap((f) => {
        const inner = loosen(f.node);
        return inner ? [{ name: f.name, node: inner }] : [];
      });
      return { kind: "object", fields, open: true };
    }
    case "array": {
      const element = loosen(node.element);
      return element && { ...node, element };
    }
    case "optional": {
      const inner = loosen(node.inner);
      return inner && { ...node, inner };
    }
    case "union":
    case "alts":
      return node;
    case "unsupported":
      return undefined;
  }
}

/** both shapes at once; undefined where they disagree */
function merge(a: SchemaNode, b: SchemaNode): SchemaNode | undefined {
  if (a.kind === "optional" || b.kind === "optional") {
    const inner = merge(a.kind === "optional" ? a.inner : a, b.kind === "optional" ? b.inner : b);
    const absent = a.kind === "optional" ? a.absent : (b as { absent: "undefined" | "null" }).absent;
    return inner && { kind: "optional", inner, absent };
  }
  if (a.kind === "object" && b.kind === "object") {
    const fields = [...a.fields];
    for (const f of b.fields) {
      const i = fields.findIndex((x) => x.name === f.name);
      if (i < 0) fields.push(f);
      else {
        const node = merge(fields[i]!.node, f.node);
        if (node) fields[i] = { name: f.name, node };
        else fields.splice(i, 1);
      }
    }
    return { kind: "object", fields, open: true };
  }
  if (a.kind === "array" && b.kind === "array") {
    const element = merge(a.element, b.element);
    return element && { kind: "array", element, maxLength: Math.max(a.maxLength, b.maxLength) };
  }
  if (a.kind !== b.kind) return undefined;
  return JSON.stringify(a) === JSON.stringify(b) || a.kind === "number" || a.kind === "string" || a.kind === "boolean" ? a : undefined;
}

const MOCK_CALLS = new Set(["vi.mock", "vi.doMock", "jest.mock", "mock.module"]);

/** a source with fast-check properties or module mocks, which readTestCalls finds */
export const hasTestFacts = (source: string): boolean => /\b(vi\.mock|vi\.doMock|jest\.mock|mock\.module|property|asyncProperty)\s*\(/.test(source);

export function readTestCalls(target: Target, testFiles: string[], o: { tsconfig?: string; maxArrayLength?: number } = {}): TestFacts {
  const file = path.resolve(target.file);
  const options: ts.CompilerOptions = { ...loadCompilerOptions(file, o.tsconfig), allowJs: true, noEmit: true };
  const program = ts.createProgram([file, ...testFiles], options);
  const checker = program.getTypeChecker();
  const resolve = (s: ts.Symbol | undefined) => (s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);
  const sf = program.getSourceFile(file);
  const moduleSym = sf && checker.getSymbolAtLocation(sf);
  const exported = moduleSym && resolve(checker.getExportsOfModule(moduleSym).find((s) => s.name === target.exportName));
  const decl = exported?.valueDeclaration ?? exported?.declarations?.[0];
  const signature = exported && decl && checker.getSignaturesOfType(checker.getTypeOfSymbolAtLocation(exported, decl), ts.SignatureKind.Call)[0];
  const params = signature?.getParameters().map((p) => p.name) ?? [];
  const facts: TestFacts = { shapes: params.map(() => undefined), generators: [], preconditions: [], mocks: new Map() };
  if (!exported) return facts;
  /** parameters whose call sites disagree: no shape */
  const conflicting = new Set<number>();
  const isTarget = (e: ts.Expression) => {
    const name = ts.isPropertyAccessExpression(e) ? e.name : e;
    return resolve(checker.getSymbolAtLocation(name)) === exported;
  };

  for (const testFile of testFiles) {
    const tf = program.getSourceFile(path.resolve(testFile));
    if (!tf) continue;
    const at = (n: ts.Node) => `${path.relative(process.cwd(), tf.fileName)}:${tf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;

    const argumentShape = (i: number, arg: ts.Expression) => {
      const type = checker.getBaseTypeOfLiteralType(checker.getTypeAtLocation(arg));
      const node = loosen(new SchemaBuilder(checker, arg, { maxArrayLength: o.maxArrayLength }).build(type));
      if (!node || conflicting.has(i)) return;
      const prev = facts.shapes[i];
      const next = prev ? merge(prev, node) : node;
      facts.shapes[i] = next;
      if (!next) conflicting.add(i);
    };

    /** fc.property(arbitraries..., (a, b) => ... target(a, b) ...) */
    const property = (call: ts.CallExpression) => {
      const body = call.arguments[call.arguments.length - 1];
      if (!body || !(ts.isArrowFunction(body) || ts.isFunctionExpression(body))) return;
      const arbitraries = call.arguments.slice(0, -1);
      /** the property's parameter symbol -> the target parameter it is passed as */
      const passed = new Map<ts.Symbol, string>();
      const inner = body.parameters.map((p) => (ts.isIdentifier(p.name) ? checker.getSymbolAtLocation(p.name) : undefined));
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) && isTarget(n.expression)) {
          n.arguments.forEach((a, i) => {
            const sym = ts.isIdentifier(a) ? checker.getSymbolAtLocation(a) : undefined;
            const j = sym ? inner.indexOf(sym) : -1;
            const arbitrary = j >= 0 ? arbitraries[j] : undefined;
            if (!sym || !arbitrary || !params[i] || passed.has(sym)) return;
            passed.set(sym, params[i]!);
            for (const expr of conditionsOf(arbitrary, params[i]!)) facts.generators.push({ expr, at: at(arbitrary) });
          });
        }
        ts.forEachChild(n, visit);
      };
      visit(body);
      const pre = (n: ts.Node) => {
        if (ts.isCallExpression(n) && /(^|\.)pre$/.test(n.expression.getText()) && n.arguments[0]) {
          const expr = rename(n.arguments[0], passed);
          if (expr) facts.preconditions.push({ expr, at: at(n) });
        }
        ts.forEachChild(n, pre);
      };
      pre(body);
    };

    /** `e` with the property's names replaced by the target's; undefined if it uses others */
    const rename = (e: ts.Expression, names: Map<ts.Symbol, string>): string | undefined => {
      const base = e.getStart();
      const edits: [number, number, string][] = [];
      let ok = true;
      const visit = (n: ts.Node) => {
        if (ts.isIdentifier(n)) {
          if (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) return;
          const sym = checker.getSymbolAtLocation(n);
          const to = sym && names.get(sym);
          if (to) edits.push([n.getStart() - base, n.getEnd() - base, to]);
          else if (n.text !== "undefined") ok = false;
          return;
        }
        ts.forEachChild(n, visit);
      };
      visit(e);
      if (!ok || !edits.length) return undefined;
      let text = e.getText();
      for (const [from, to, name] of edits.reverse()) text = text.slice(0, from) + name + text.slice(to);
      return text.replace(/\s+/g, " ");
    };

    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const callee = n.expression.getText();
        if (isTarget(n.expression)) n.arguments.slice(0, params.length).forEach((a, i) => argumentShape(i, a));
        else if (/(^|\.)property$|(^|\.)asyncProperty$/.test(callee)) property(n);
        const spec = n.arguments[0];
        if (MOCK_CALLS.has(callee) && spec && ts.isStringLiteralLike(spec)) {
          const key = path.resolve(testFile);
          facts.mocks.set(key, [...(facts.mocks.get(key) ?? []), spec.text]);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(tf);
  }
  return facts;
}

/** a number or string literal in the arbitrary's source */
function literal(e: ts.Expression | undefined): number | string | boolean | undefined {
  if (!e) return undefined;
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) return -Number(e.operand.text);
  if (ts.isStringLiteralLike(e)) return e.text;
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
}

function option(call: ts.CallExpression, name: string): number | undefined {
  for (const a of call.arguments) {
    if (!ts.isObjectLiteralExpression(a)) continue;
    for (const p of a.properties) {
      if (ts.isPropertyAssignment(p) && p.name.getText() === name) {
        const v = literal(p.initializer);
        return typeof v === "number" ? v : undefined;
      }
    }
  }
  return undefined;
}

/** conditions a fast-check arbitrary puts on the value named `at` */
function conditionsOf(arbitrary: ts.Expression, at: string): string[] {
  if (!ts.isCallExpression(arbitrary)) return [];
  const callee = arbitrary.expression;
  const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText();
  const bounds = (subject: string, min: number | undefined, max: number | undefined) =>
    [min !== undefined ? `${subject} >= ${min}` : "", max !== undefined ? `${subject} <= ${max}` : ""].filter(Boolean);
  const join = (parts: string[]) => (parts.length ? [parts.join(" && ")] : []);
  switch (name) {
    case "integer":
      return join(bounds(at, option(arbitrary, "min"), option(arbitrary, "max")));
    case "nat": {
      const direct = literal(arbitrary.arguments[0]);
      return join(bounds(at, 0, typeof direct === "number" ? direct : option(arbitrary, "max")));
    }
    case "string":
      return join(bounds(`${at}.length`, option(arbitrary, "minLength"), option(arbitrary, "maxLength")));
    case "array":
      return join(bounds(`${at}.length`, option(arbitrary, "minLength"), option(arbitrary, "maxLength")));
    case "constantFrom": {
      const values = arbitrary.arguments.map(literal);
      if (!values.length || values.some((v) => v === undefined)) return [];
      return [values.map((v) => `${at} === ${JSON.stringify(v)}`).join(" || ")];
    }
    case "record": {
      const shape = arbitrary.arguments[0];
      if (!shape || !ts.isObjectLiteralExpression(shape)) return [];
      return shape.properties.flatMap((p) =>
        ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) ? conditionsOf(p.initializer, `${at}.${p.name.text}`) : [],
      );
    }
    default:
      return [];
  }
}
