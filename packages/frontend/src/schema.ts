// Reads a target function's parameter types with the TypeScript compiler API
// and turns them into an input schema shared by the harness (which makes
// inputs symbolic) and the controller (which builds inputs from models).
import path from "node:path";
import ts from "typescript";
import type { Target } from "./bundle.ts";
import { findValidators, type ValidatorRef } from "./validators.ts";

export type Literal = string | number | boolean;

export interface FieldSchema {
  name: string;
  node: SchemaNode;
}

export interface ObjectSchema {
  kind: "object";
  fields: FieldSchema[];
  /**
   * accepts other keys (an index signature, or a shape inferred from values):
   * the harness builds only the keys a value has
   */
  open?: boolean;
  /** open objects: the declared type of the other keys' values */
  index?: SchemaNode;
}

/** a predicate a declared type puts on a value, as TypeScript over `subject` */
export interface Predicate {
  subject: string;
  expr: string;
}

/** what a branded or template literal type says beyond the base type */
export interface Refinable {
  /** predicates every value satisfies */
  refine?: Predicate[];
  /** declared predicates that could not be read, for reports */
  skipped?: string[];
}

export type SchemaNode =
  | ({ kind: "number"; literals?: number[]; example?: number } & Refinable)
  | { kind: "boolean" }
  | ({
      kind: "string";
      literals?: string[];
      /** regex source every value matches (template literal types) */
      pattern?: string;
      example?: string;
    } & Refinable)
  | ObjectSchema
  | { kind: "array"; element: SchemaNode; maxLength: number }
  /** object union told apart by a literal-typed field */
  | { kind: "union"; discriminant: string; variants: { tag: Literal; node: ObjectSchema }[] }
  /** union of primitive types (e.g. boolean | "lax"); variable path$alt picks one */
  | { kind: "alts"; alts: PrimitiveSchema[] }
  /** T | undefined (absent: "undefined") or T | null (absent: "null") */
  | { kind: "optional"; inner: SchemaNode; absent: "undefined" | "null" }
  /** opaque: any, unknown or object, whose shape other sources may supply */
  | { kind: "unsupported"; tsType: string; opaque?: boolean };

export type PrimitiveSchema = Extract<SchemaNode, { kind: "number" | "boolean" | "string" }>;

export type ParamType = SchemaNode["kind"];

/** index of the alternative a concrete value belongs to, or -1 */
export function altIndex(node: { alts: PrimitiveSchema[] }, v: unknown): number {
  return node.alts.findIndex((a) =>
    a.kind === "boolean"
      ? typeof v === "boolean"
      : a.kind === "number"
        ? typeof v === "number" && (!a.literals || a.literals.includes(v))
        : typeof v === "string" && (!a.literals || a.literals.includes(v)),
  );
}

export interface ParamSchema {
  /** parameter name in the source */
  name: string;
  /** root of the symbolic variable names for this argument: arg<index> */
  varName: string;
  /** shorthand for node.kind */
  type: ParamType;
  node: SchemaNode;
  /** type as written by the checker, for reports */
  tsType: string;
  optional: boolean;
}

/** An imported function replaced by a stub returning symbolic values. */
export interface MockSchema {
  /** absolute path of the module that exports the function */
  module: string;
  exportName: string;
  /** schema of one return value (Promise<T> unwrapped to T) */
  returns: SchemaNode;
  async: boolean;
  /** symbolic sources of the Node shims (fs reads, process.env) */
  builtin?: "fs" | "env";
}

const OPTIONAL_STRING: SchemaNode = { kind: "optional", inner: { kind: "string" }, absent: "undefined" };

/**
 * Inputs the Node shims read through the mock mechanism: every read of a
 * file the run has not written (absent = ENOENT), every existsSync, and
 * each process.env key (absent = unset; numbered in first-read order).
 */
export const BUILTIN_MOCKS: MockSchema[] = [
  { module: "<node:fs>", exportName: "fs_read", returns: OPTIONAL_STRING, async: false, builtin: "fs" },
  { module: "<node:fs>", exportName: "fs_exists", returns: { kind: "boolean" }, async: false, builtin: "fs" },
  { module: "<process.env>", exportName: "env", returns: OPTIONAL_STRING, async: false, builtin: "env" },
];

export interface TargetSchema {
  file: string;
  exportName: string;
  params: ParamSchema[];
  /** 1-based declaration line, for reports */
  line: number;
  /** mocked dependencies; call k of mock m is input variable mock.<exportName>#k */
  mocks?: MockSchema[];
  /** validation schemas describing parameters (see validators.ts) */
  validators?: ValidatorRef[];
}

export interface SchemaOptions {
  tsconfig?: string;
  /** upper bound for symbolic array lengths (default 6) */
  maxArrayLength?: number;
  /** nesting limit for object types (default 5) */
  maxDepth?: number;
}

/** JSON stand-in for `undefined` inside run inputs */
export const UNDEFINED = { $undefined: true } as const;

export function isUndefinedMarker(v: unknown): boolean {
  return v !== null && typeof v === "object" && (v as { $undefined?: unknown }).$undefined === true;
}

export function loadCompilerOptions(file: string, tsconfig?: string): ts.CompilerOptions {
  const configPath = tsconfig ?? ts.findConfigFile(path.dirname(file), ts.sys.fileExists);
  if (!configPath) return { strict: true, target: ts.ScriptTarget.ES2022, allowImportingTsExtensions: true, noEmit: true };
  const cfg = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(cfg.config ?? {}, ts.sys, path.dirname(configPath));
  return parsed.options;
}

/** identifiers of a predicate that name no subject */
const PREDICATE_GLOBALS = new Set(["Number", "String", "Math", "undefined", "NaN", "Infinity"]);

/** the one free name a predicate string talks about */
export function predicateSubject(expr: string): string | undefined {
  const sf = ts.createSourceFile("predicate.ts", `(${expr});`, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      if (!(ts.isPropertyAccessExpression(p) && p.name === n) && !PREDICATE_GLOBALS.has(n.text)) names.add(n.text);
    }
    n.forEachChild(visit);
  };
  visit(sf);
  return names.size === 1 ? [...names][0] : undefined;
}

const escapeRegex = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

const PRIMITIVE = ts.TypeFlags.NumberLike | ts.TypeFlags.StringLike | ts.TypeFlags.BooleanLike;

/** a primitive intersected with marker object types: a branded type */
interface Branded {
  base: ts.Type;
  markers: ts.Type[];
}

function branded(t: ts.Type): Branded | undefined {
  if (!t.isIntersection()) return undefined;
  const bases = t.types.filter((u) => u.flags & PRIMITIVE);
  const markers = t.types.filter((u) => u.flags & ts.TypeFlags.Object);
  return bases.length === 1 && markers.length === t.types.length - 1 ? { base: bases[0]!, markers } : undefined;
}

export class SchemaBuilder {
  readonly checker: ts.TypeChecker;
  readonly maxArrayLength: number;
  readonly maxDepth: number;
  readonly at: ts.Node;

  constructor(checker: ts.TypeChecker, at: ts.Node, o: SchemaOptions) {
    this.checker = checker;
    this.at = at;
    this.maxArrayLength = o.maxArrayLength ?? 6;
    this.maxDepth = o.maxDepth ?? 5;
  }

  unsupported(t: ts.Type): SchemaNode {
    const opaque = !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive));
    return { kind: "unsupported", tsType: this.checker.typeToString(t), ...(opaque ? { opaque } : {}) };
  }

  literalOf(t: ts.Type): Literal | undefined {
    if (t.isStringLiteral()) return t.value;
    if (t.isNumberLiteral()) return t.value;
    if (t.flags & ts.TypeFlags.BooleanLiteral) return this.checker.typeToString(t) === "true";
    return undefined;
  }

  build(t: ts.Type, depth = 0): SchemaNode {
    if (depth > this.maxDepth) return this.unsupported(t);
    const c = this.checker;

    if (t.isUnion()) {
      const undef = t.types.some((u) => u.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void));
      const nul = t.types.some((u) => u.flags & ts.TypeFlags.Null);
      const rest = t.types.filter((u) => !(u.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Null)));
      if (undef || nul) {
        if (rest.length === 0) return this.unsupported(t);
        const inner = rest.length === 1 ? this.build(rest[0]!, depth) : this.buildUnion(rest, t, depth);
        return { kind: "optional", inner, absent: undef ? "undefined" : "null" };
      }
      return this.buildUnion(rest, t, depth);
    }

    const brand = branded(t);
    if (brand) return this.refined(this.build(brand.base, depth), brand.markers);
    if (t.flags & ts.TypeFlags.TemplateLiteral) return this.buildTemplate(t as ts.TemplateLiteralType);

    if (t.flags & ts.TypeFlags.NumberLike) {
      return t.isNumberLiteral() ? { kind: "number", literals: [t.value] } : { kind: "number" };
    }
    if (t.flags & ts.TypeFlags.StringLike) {
      return t.isStringLiteral() ? { kind: "string", literals: [t.value] } : { kind: "string" };
    }
    if (t.flags & ts.TypeFlags.BooleanLike) return { kind: "boolean" };

    if (c.isArrayType(t)) {
      const el = c.getTypeArguments(t as ts.TypeReference)[0];
      if (!el) return this.unsupported(t);
      return { kind: "array", element: this.build(el, depth + 1), maxLength: this.maxArrayLength };
    }
    if (t.flags & ts.TypeFlags.Object && this.isPlainData(t)) return this.buildObject(t, depth);
    return this.unsupported(t);
  }

  /** plain data objects only: no call signatures, methods or symbol keys (Map, Date, class instances) */
  isPlainData(t: ts.Type): boolean {
    if (t.getCallSignatures().length || t.getConstructSignatures().length) return false;
    for (const prop of this.checker.getPropertiesOfType(t)) {
      if (prop.flags & ts.SymbolFlags.Method || prop.name.startsWith("__@")) return false;
      const decl = prop.valueDeclaration ?? prop.declarations?.[0] ?? this.at;
      if (this.checker.getTypeOfSymbolAtLocation(prop, decl).getCallSignatures().length) return false;
    }
    return true;
  }

  buildObject(t: ts.Type, depth: number): ObjectSchema {
    const fields: FieldSchema[] = [];
    for (const prop of this.checker.getPropertiesOfType(t)) {
      const decl = prop.valueDeclaration ?? prop.declarations?.[0] ?? this.at;
      const pt = this.checker.getTypeOfSymbolAtLocation(prop, decl);
      let node = this.build(pt, depth + 1);
      // optional property without `undefined` in its type (exactOptionalPropertyTypes off)
      if (prop.flags & ts.SymbolFlags.Optional && node.kind !== "optional") {
        node = { kind: "optional", inner: node, absent: "undefined" };
      }
      fields.push({ name: prop.name, node });
    }
    const index = this.checker.getIndexInfoOfType(t, ts.IndexKind.String);
    if (index) return { kind: "object", fields, open: true, index: this.build(index.type, depth + 1) };
    return { kind: "object", fields };
  }

  /**
   * Adds the predicates brand markers declare to a number or string node.
   * Known brands: ts-refinement's Refined<Base, "predicate"> and ts-refined's
   * Refined<Base, Predicate class>; other brands only name the base type.
   */
  refined(node: SchemaNode, markers: ts.Type[]): SchemaNode {
    if (node.kind !== "number" && node.kind !== "string") return node;
    const refine: Predicate[] = [...(node.refine ?? [])];
    const skipped: string[] = [...(node.skipped ?? [])];
    const typeOf = (p: ts.Symbol) => this.checker.getTypeOfSymbolAtLocation(p, p.valueDeclaration ?? this.at);
    for (const marker of markers) {
      for (const prop of this.checker.getPropertiesOfType(marker)) {
        if (prop.name.startsWith("__@refinementBrand")) {
          // the tag type's keys are the predicates
          for (const tag of this.checker.getPropertiesOfType(typeOf(prop))) {
            const subject = predicateSubject(tag.name);
            if (subject) refine.push({ subject, expr: tag.name });
            else skipped.push(tag.name);
          }
        } else if (prop.name === "@tag") {
          const tag = typeOf(prop);
          for (const cls of tag.isIntersection() ? tag.types : [tag]) {
            const test = this.checker.getPropertyOfType(cls, "test");
            if (!test) continue;
            const read = this.testPredicate(test.valueDeclaration);
            if (!read) skipped.push(this.checker.typeToString(cls));
            else if (read.expr !== "true") refine.push(read);
          }
        }
      }
    }
    return { ...node, ...(refine.length ? { refine } : {}), ...(skipped.length ? { skipped } : {}) };
  }

  /** `test = (a) => expr`, or a method that only returns an expression */
  testPredicate(decl: ts.Declaration | undefined): Predicate | undefined {
    if (!decl) return undefined;
    let fn: ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration | undefined;
    if (ts.isPropertyDeclaration(decl) && decl.initializer) {
      const init = decl.initializer;
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) fn = init;
    } else if (ts.isMethodDeclaration(decl)) fn = decl;
    const param = fn?.parameters[0];
    if (!fn?.body || (param && !ts.isIdentifier(param.name))) return undefined;
    let body: ts.Expression | undefined;
    if (!ts.isBlock(fn.body)) body = fn.body;
    else if (fn.body.statements.length === 1) {
      const s = fn.body.statements[0]!;
      if (ts.isReturnStatement(s)) body = s.expression;
    }
    if (!body) return undefined;
    const expr = body.getText();
    if (!param) return expr === "true" ? { subject: "_", expr } : undefined;
    return { subject: (param.name as ts.Identifier).text, expr };
  }

  /** the regex a part of a template literal type matches */
  placeholder(t: ts.Type): string {
    if (t.isStringLiteral()) return escapeRegex(t.value);
    if (t.isNumberLiteral()) return escapeRegex(String(t.value));
    if (t.flags & ts.TypeFlags.BooleanLiteral) return this.checker.typeToString(t);
    if (t.flags & ts.TypeFlags.Null) return "null";
    if (t.flags & ts.TypeFlags.Undefined) return "undefined";
    if (t.isUnion()) return `(?:${t.types.map((u) => this.placeholder(u)).join("|")})`;
    // canonical decimals: every match is such a number, not every number matches
    if (t.flags & ts.TypeFlags.Number) return "-?(?:0|[1-9][0-9]*)(?:\\.[0-9]*[1-9])?";
    if (t.flags & ts.TypeFlags.BigInt) return "-?(?:0|[1-9][0-9]*)";
    return "[\\s\\S]*";
  }

  templateBody(t: ts.TemplateLiteralType): string {
    return t.texts.map((text, i) => escapeRegex(text) + (i < t.types.length ? this.placeholder(t.types[i]!) : "")).join("");
  }

  buildTemplate(t: ts.TemplateLiteralType): SchemaNode {
    // `prefix${string}suffix` is three facts a solver reads better than a regex
    if (t.types.length === 1 && t.types[0]!.flags & ts.TypeFlags.String) {
      const [head, tail] = [t.texts[0]!, t.texts[1]!];
      const facts = [
        ...(head ? [`s.startsWith(${JSON.stringify(head)})`] : []),
        ...(tail ? [`s.endsWith(${JSON.stringify(tail)})`] : []),
        ...(head && tail ? [`s.length >= ${head.length + tail.length}`] : []),
      ];
      return { kind: "string", ...(facts.length ? { refine: [{ subject: "s", expr: facts.join(" && ") }] } : {}) };
    }
    return { kind: "string", pattern: `^${this.templateBody(t)}$` };
  }

  buildUnion(types: ts.Type[], whole: ts.Type, depth: number): SchemaNode {
    if (types.length === 1) return this.build(types[0]!, depth);
    // a brand over a union (or over boolean) arrives distributed over it
    const brands = types.map(branded);
    if (brands.every((b) => b !== undefined)) {
      return this.refined(this.buildUnion(brands.map((b) => b!.base), whole, depth), brands[0]!.markers);
    }
    // `"a" | (string & {})`: the brand only keeps the literal from being absorbed
    types = types.map((u, i) => brands[i]?.base ?? u);
    if (types.every((u) => u.flags & ts.TypeFlags.BooleanLike)) return { kind: "boolean" };
    if (types.every((u) => u.isStringLiteral())) {
      return { kind: "string", literals: types.map((u) => (u as ts.StringLiteralType).value) };
    }
    if (types.every((u) => u.isNumberLiteral())) {
      return { kind: "number", literals: types.map((u) => (u as ts.NumberLiteralType).value) };
    }
    // discriminated object union: a field with a distinct literal in every member
    if (types.every((u) => u.flags & ts.TypeFlags.Object)) {
      const first = this.checker.getPropertiesOfType(types[0]!);
      for (const cand of first) {
        const tags = types.map((u) => {
          const p = this.checker.getPropertyOfType(u, cand.name);
          if (!p) return undefined;
          return this.literalOf(this.checker.getTypeOfSymbolAtLocation(p, p.valueDeclaration ?? this.at));
        });
        if (tags.some((x) => x === undefined) || new Set(tags).size !== tags.length) continue;
        const all = tags as Literal[];
        const domain: SchemaNode =
          typeof all[0] === "string"
            ? { kind: "string", literals: all as string[] }
            : typeof all[0] === "number"
              ? { kind: "number", literals: all as number[] }
              : { kind: "boolean" };
        return {
          kind: "union",
          discriminant: cand.name,
          variants: types.map((u, i) => {
            const obj = this.buildObject(u, depth);
            // the discriminant ranges over every tag, so one variable can flip variants
            obj.fields = obj.fields.map((f) => (f.name === cand.name ? { name: f.name, node: domain } : f));
            return { tag: all[i]!, node: obj };
          }),
        };
      }
    }
    // primitives of different types: booleans, numbers, strings (literal or not)
    if (types.every((u) => u.flags & (ts.TypeFlags.BooleanLike | ts.TypeFlags.NumberLike | ts.TypeFlags.StringLike))) {
      const alts: PrimitiveSchema[] = [];
      const bools = types.filter((u) => u.flags & ts.TypeFlags.BooleanLike);
      if (bools.length) alts.push({ kind: "boolean" });
      const nums = types.filter((u) => u.flags & ts.TypeFlags.NumberLike);
      if (nums.length) {
        alts.push(nums.every((u) => u.isNumberLiteral())
          ? { kind: "number", literals: nums.map((u) => (u as ts.NumberLiteralType).value) }
          : { kind: "number" });
      }
      const strs = types.filter((u) => u.flags & ts.TypeFlags.StringLike);
      if (strs.length) {
        alts.push(strs.every((u) => u.isStringLiteral())
          ? { kind: "string", literals: strs.map((u) => (u as ts.StringLiteralType).value) }
          : { kind: "string" });
      }
      if (alts.length > 1) return { kind: "alts", alts };
      const templates = strs.every((u) => u.isStringLiteral() || u.flags & ts.TypeFlags.TemplateLiteral);
      if (strs.length === types.length && templates) {
        const bodies = strs.map((u) =>
          u.isStringLiteral() ? escapeRegex(u.value) : this.templateBody(u as ts.TemplateLiteralType),
        );
        return { kind: "string", pattern: `^(?:${bodies.join("|")})$` };
      }
      if (alts.length === 1) return alts[0]!;
    }
    return this.unsupported(whole);
  }
}

function loadExport(target: Target, opts: SchemaOptions) {
  const file = path.resolve(target.file);
  const program = ts.createProgram([file], loadCompilerOptions(file, opts.tsconfig));
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(file);
  if (!sf) throw new Error(`cannot load ${file}`);
  const moduleSym = checker.getSymbolAtLocation(sf);
  if (!moduleSym) throw new Error(`${file} is not a module`);
  const exp = checker.getExportsOfModule(moduleSym).find((s) => s.name === target.exportName);
  if (!exp) throw new Error(`${file} has no export named ${target.exportName}`);
  const sym = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp;
  const decl = sym.valueDeclaration ?? sym.declarations?.[0];
  if (!decl) throw new Error(`no declaration for ${target.exportName}`);
  const sig = checker.getSignaturesOfType(checker.getTypeOfSymbolAtLocation(sym, decl), ts.SignatureKind.Call)[0];
  if (!sig) throw new Error(`export ${target.exportName} is not callable`);
  return { file, checker, decl, sig };
}

/** Schema for mocking `target`: its (awaited) return type. */
export function extractMockSchema(target: Target, opts: SchemaOptions = {}): MockSchema {
  const { file, checker, decl, sig } = loadExport(target, opts);
  const ret = sig.getReturnType();
  const awaited = checker.getAwaitedType(ret) ?? ret;
  const isAsync = awaited !== ret;
  const builder = new SchemaBuilder(checker, decl, opts);
  return { module: file, exportName: target.exportName, returns: builder.build(awaited), async: isAsync };
}

export function extractSchema(target: Target, opts: SchemaOptions = {}): TargetSchema {
  const { file, checker, decl, sig } = loadExport(target, opts);
  const builder = new SchemaBuilder(checker, decl, opts);

  const params = sig.getParameters().map((p, i): ParamSchema => {
    const pdecl = p.valueDeclaration as ts.ParameterDeclaration | undefined;
    const ptype = checker.getTypeOfSymbolAtLocation(p, pdecl ?? decl);
    let node = builder.build(ptype);
    const optional = !!pdecl?.questionToken || !!pdecl?.initializer;
    if (optional && node.kind !== "optional") node = { kind: "optional", inner: node, absent: "undefined" };
    return {
      name: p.name,
      varName: `arg${i}`,
      type: node.kind,
      node,
      tsType: checker.typeToString(ptype),
      optional: node.kind === "optional",
    };
  });
  const line = decl.getSourceFile().getLineAndCharacterOfPosition(decl.getStart()).line + 1;
  const validators = sig.declaration && !ts.isJSDocSignature(sig.declaration) ? findValidators(checker, sig.declaration) : [];
  return { file, exportName: target.exportName, params, line, ...(validators.length ? { validators } : {}) };
}

/** the schema without declared refinements: base types only */
export function stripRefinements(node: SchemaNode): SchemaNode {
  switch (node.kind) {
    case "number":
      return { kind: "number", ...(node.literals ? { literals: node.literals } : {}) };
    case "string":
      return { kind: "string", ...(node.literals ? { literals: node.literals } : {}) };
    case "object":
      return {
        ...node,
        fields: node.fields.map((f) => ({ name: f.name, node: stripRefinements(f.node) })),
        ...(node.index ? { index: stripRefinements(node.index) } : {}),
      };
    case "array":
      return { ...node, element: stripRefinements(node.element) };
    case "union":
      return { ...node, variants: node.variants.map((v) => ({ tag: v.tag, node: stripRefinements(v.node) as ObjectSchema })) };
    case "alts":
      return { ...node, alts: node.alts.map((a) => stripRefinements(a) as PrimitiveSchema) };
    case "optional":
      return { ...node, inner: stripRefinements(node.inner) };
    default:
      return node;
  }
}

/** Default concrete value for a schema node (absent for optionals). */
export function defaultValue(node: SchemaNode): unknown {
  switch (node.kind) {
    case "number":
      return node.example ?? node.literals?.[0] ?? 0;
    case "boolean":
      return false;
    case "string":
      return node.example ?? node.literals?.[0] ?? "";
    case "object":
      return node.open ? {} : Object.fromEntries(node.fields.map((f) => [f.name, defaultValue(f.node)]));
    case "array":
      return [];
    case "union":
      return defaultValue(node.variants[0]!.node);
    case "alts":
      return defaultValue(node.alts[0]!);
    case "optional":
      return node.absent === "null" ? null : UNDEFINED;
    case "unsupported":
      return UNDEFINED;
  }
}

/** Initial concrete input for a schema. */
export function defaultArgs(schema: TargetSchema): unknown[] {
  return schema.params.map((p) => defaultValue(p.node));
}
