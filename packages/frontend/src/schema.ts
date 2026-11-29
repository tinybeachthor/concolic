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

export type SchemaNode =
  | { kind: "number"; literals?: number[] }
  | { kind: "boolean" }
  | { kind: "string"; literals?: string[] }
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

  buildUnion(types: ts.Type[], whole: ts.Type, depth: number): SchemaNode {
    if (types.length === 1) return this.build(types[0]!, depth);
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

/** Default concrete value for a schema node (absent for optionals). */
export function defaultValue(node: SchemaNode): unknown {
  switch (node.kind) {
    case "number":
      return node.literals?.[0] ?? 0;
    case "boolean":
      return false;
    case "string":
      return node.literals?.[0] ?? "";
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
