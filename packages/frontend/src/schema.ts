// Reads a target function's parameter types with the TypeScript compiler API
// and turns them into an input schema shared by the harness (which makes
// inputs symbolic) and the controller (which builds inputs from models).
import path from "node:path";
import ts from "typescript";
import type { Target } from "./bundle.ts";
import { findValidators, type ValidatorRef } from "./validators.ts";
import { defaultValue, isStructured, requiredFields, UNDEFINED } from "./values.ts";

export {
  admitsNull,
  altIndex,
  DEFAULT_TIME,
  defaultValue,
  isAbsent,
  isPlainObject,
  isStepped,
  isStructured,
  isUndefinedMarker,
  markerOf,
  UNDEFINED,
  type Marker,
} from "./values.ts";

export type Literal = string | number | boolean;

export interface FieldSchema {
  name: string;
  node: SchemaNode;
  /**
   * a union variant's field whose type differs from the same-named field of
   * another variant: its variables are named under variant `own`
   * (arg0$1.size), so each keeps its own type
   */
  own?: number;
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

export type SchemaNode = (
  | ({ kind: "number"; literals?: number[]; example?: number } & Refinable)
  | { kind: "boolean" }
  | ({
      kind: "string";
      literals?: string[];
      /** regex source every value matches (template literal types) */
      pattern?: string;
      example?: string;
    } & Refinable)
  /** only as an alternative of a type that also admits undefined */
  | { kind: "null" }
  | ObjectSchema
  /** minLength: required leading elements, as in [T, ...T[]] */
  | { kind: "array"; element: SchemaNode; maxLength: number; minLength?: number }
  /** fixed length, each element with its own type */
  | { kind: "tuple"; elements: SchemaNode[] }
  /** a Date: variables path$valid and, if valid, path$time */
  | { kind: "date" }
  /** a Map with primitive keys: path$size, path$key[i], path$val[i] */
  | { kind: "map"; key: SchemaNode; value: SchemaNode; maxLength: number }
  /** a Set: path$size, path$key[i] */
  | { kind: "set"; element: SchemaNode; maxLength: number }
  /** object union told apart by a literal-typed field */
  | { kind: "union"; discriminant: string; variants: Variant[] }
  /**
   * a union of different kinds of value (boolean | "lax", string | string[]);
   * variable path$alt picks one (see altIndex)
   */
  | { kind: "alts"; alts: SchemaNode[] }
  /** T | undefined (absent: "undefined") or T | null (absent: "null") */
  | { kind: "optional"; inner: SchemaNode; absent: "undefined" | "null" }
  /** opaque: any, unknown or object, whose shape other sources may supply */
  | { kind: "unsupported"; tsType: string; opaque?: boolean }
  /**
   * a function the target is given: each call returns the next value of the
   * mock `name` (see nameCallbacks), or undefined without `returns`
   */
  | { kind: "callback"; name: string; returns?: SchemaNode; async: boolean }
) & {
  /** members of the declared type that no input is generated for */
  dropped?: string[];
  /**
   * the declared type is a Promise of this node's value, or an async iterable
   * of its elements: inputs are those of the node, the harness wraps the value
   */
  wrap?: "promise" | "asyncIterable";
  /** promise parameters: the mock whose $fails input says whether it rejects (see nameCallbacks) */
  pf?: string;
};

export type ParamType = SchemaNode["kind"];

export type Variant = { tag: Literal; node: ObjectSchema };

/** sets `own` on the fields that differ between variants (see FieldSchema.own) */
export function markOwn(variants: Variant[]): Variant[] {
  const seen = new Map<string, string>();
  const differ = new Set<string>();
  for (const v of variants) {
    for (const f of v.node.fields) {
      const as = JSON.stringify(f.node);
      if ((seen.get(f.name) ?? as) !== as) differ.add(f.name);
      seen.set(f.name, as);
    }
  }
  return variants.map((v, k) => ({
    tag: v.tag,
    node: { ...v.node, fields: v.node.fields.map(({ own: _, ...f }) => (differ.has(f.name) ? { ...f, own: k } : f)) },
  }));
}

/** alternatives one union is split into; the rest are left out */
const MAX_ALTS = 8;

/** the kind of value a node always holds, where there is only one */
function valueClass(node: SchemaNode): string | undefined {
  if (node.kind === "union") return "object";
  if (node.kind === "tuple") return "array";
  return node.kind === "alts" || node.kind === "optional" || node.kind === "unsupported" ? undefined : node.kind;
}

/** whether no value has both types */
function disjoint(a: SchemaNode, b: SchemaNode): boolean {
  const [x, y] = [valueClass(a), valueClass(b)];
  if (!x || !y) return false;
  if (x !== y) return true;
  const literals = (n: SchemaNode) => (n.kind === "number" || n.kind === "string" ? (n.literals as unknown[] | undefined) : undefined);
  const [l, m] = [literals(a), literals(b)];
  return !!l && !!m && !l.some((v) => m.includes(v));
}

/** whether values can be told apart (see altIndex) */
function distinguishable(a: SchemaNode, b: SchemaNode): boolean {
  if (a.kind !== "object" || b.kind !== "object") return false;
  const [x, y] = [requiredFields(a), requiredFields(b)];
  if (x.length !== y.length || x.some((f) => !y.some((g) => g.name === f.name))) return true;
  return x.some((f) => disjoint(f.node, y.find((g) => g.name === f.name)!.node));
}

/** how a value is recognised: arrays, tuples; objects, unions; each other kind */
export function sortOf(node: SchemaNode): string {
  return node.kind === "tuple" ? "array" : node.kind === "union" ? "object" : node.kind;
}

/** the same primitive type with the values of both */
function widest(a: SchemaNode, b: SchemaNode): SchemaNode {
  if ((a.kind !== "number" && a.kind !== "string") || a.kind !== b.kind) return a;
  if (a.literals && b.literals) return { ...a, literals: [...new Set<never>([...a.literals, ...b.literals] as never[])] };
  return JSON.stringify(a) === JSON.stringify(b) ? a : { kind: a.kind };
}

const RANK: Partial<Record<ParamType, number>> = { boolean: 0, number: 1, string: 2, null: 4 };

/**
 * A node holding any of the candidates' values: one alternative per primitive
 * type, one array or tuple, and the objects that can be told apart. What
 * cannot be generated is listed as dropped. `names` describe the candidates.
 * Returns undefined if nothing can be generated.
 */
export function altsOf(candidates: SchemaNode[], names: string[] = [], droppedBefore: string[] = []): SchemaNode | undefined {
  const dropped = [...droppedBefore];
  const kept: SchemaNode[] = [];
  candidates.forEach((candidate, i) => {
    const name = names[i] ?? candidate.kind;
    dropped.push(...(candidate.dropped ?? []));
    for (const node of candidate.kind === "alts" ? candidate.alts : [candidate]) {
      if (node.kind === "unsupported") dropped.push(node.tsType);
      else if (node.wrap || node.kind === "callback") dropped.push(name);
      else if (node.kind === "optional") dropped.push(name);
      else if (!isStructured(node)) {
        const same = kept.findIndex((k) => k.kind === node.kind);
        if (same < 0) kept.push(node);
        else kept[same] = widest(kept[same]!, node);
      } else {
        // one array or tuple, one Map, one Set; objects if told apart
        const clash = kept.some((o) => sortOf(o) === sortOf(node) && !distinguishable(o, node));
        if (clash) dropped.push(name);
        else kept.push(node);
      }
    }
  });
  dropped.push(...kept.splice(MAX_ALTS).map((n) => n.kind));
  // stable: primitives first, as the variables of primitive unions are numbered
  kept.sort((a, b) => (RANK[a.kind] ?? 3) - (RANK[b.kind] ?? 3));
  const left = dropped.length ? { dropped: [...new Set(dropped)] } : {};
  if (!kept.length) return undefined;
  if (kept.length > 1) return { kind: "alts", alts: kept, ...left };
  const { dropped: _, ...only } = kept[0]!;
  return { ...(only as SchemaNode), ...left };
}

/** `node | null`, for a type that also admits undefined */
function withNull(node: SchemaNode): SchemaNode {
  if (node.kind === "unsupported") return node;
  return altsOf([node, { kind: "null" }]) ?? node;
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
  /** `...name`: the value is an array, passed one argument per element */
  rest?: boolean;
}

/** An imported function replaced by a stub returning symbolic values. */
export interface MockSchema {
  /** absolute path of the module that exports the function */
  module: string;
  exportName: string;
  /** schema of one return value (Promise<T> unwrapped to T) */
  returns: SchemaNode;
  async: boolean;
  /**
   * symbolic sources the stubs read: of the Node shims (fs reads,
   * process.env), or whether a mocked call fails ("fails")
   */
  builtin?: "fs" | "env" | "fails" | "order" | "callback";
}

/**
 * Which of several things the run waits for goes first (calls of async mocks
 * in call order, then the next timer): choice c is mock.$order#c, the index
 * among those waiting, 0 (the first) unless the input says otherwise. A run
 * reads at most MAX_SCHEDULE_CHOICES of them; after that the first goes first.
 */
export const MAX_SCHEDULE_CHOICES = 6;
export const ORDER_MOCK: MockSchema = { module: "<schedule>", exportName: "$order", returns: { kind: "number" }, async: false, builtin: "order" };

/** the name of the input that says whether call k of the mock `name` fails */
export const failsName = (name: string): string => `${name}$fails`;

/** the companion input of a mock whose calls may fail: call k fails if mock.<name>$fails#k */
export function failsMock(name: string): MockSchema {
  return { module: "<fails>", exportName: failsName(name), returns: { kind: "boolean" }, async: false, builtin: "fails" };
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
  ORDER_MOCK,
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

/** types that stand for what a type parameter is later given */
const DEFERRED =
  ts.TypeFlags.TypeParameter | ts.TypeFlags.IndexedAccess | ts.TypeFlags.Conditional | ts.TypeFlags.Index | ts.TypeFlags.Substitution;

/** types one parameter may expand into; the rest are left out */
const MAX_NODES = 2000;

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
  /** types expanded since the last reset (see MAX_NODES) */
  nodes = 0;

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
    if (depth > this.maxDepth || ++this.nodes > MAX_NODES) return this.unsupported(t);
    const c = this.checker;

    if (t.isUnion()) {
      const undef = t.types.some((u) => u.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void));
      const nul = t.types.some((u) => u.flags & ts.TypeFlags.Null);
      const rest = t.types.filter((u) => !(u.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Null)));
      if (undef || nul) {
        if (rest.length === 0) return this.unsupported(t);
        let inner = rest.length === 1 ? this.build(rest[0]!, depth) : this.buildUnion(rest, t, depth);
        if (undef && nul) inner = withNull(inner);
        return { kind: "optional", inner, absent: undef ? "undefined" : "null" };
      }
      return this.buildUnion(rest, t, depth);
    }

    const brand = branded(t);
    if (brand) return this.refined(this.build(brand.base, depth), brand.markers);
    if (t.flags & ts.TypeFlags.TemplateLiteral) return this.buildTemplate(t as ts.TemplateLiteralType);

    if (t.isIntersection()) return this.buildIntersection(t, depth);
    if (t.flags & DEFERRED) return this.buildDeferred(t, depth);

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
    if (c.isTupleType(t)) return this.buildTuple(t as ts.TupleTypeReference, depth);
    const callback = this.callbackOf(t);
    if (callback) return this.buildCallback(callback, t, depth);
    const wrap = this.wrapOf(t);
    if (wrap) return this.buildWrapped(wrap, t as ts.TypeReference, depth);
    const builtin = this.builtinName(t);
    if (builtin) return this.buildBuiltin(builtin, t as ts.TypeReference, depth);
    if (t.flags & ts.TypeFlags.Object && this.isPlainData(t)) return this.buildObject(t, depth);
    return this.unsupported(t);
  }

  /** the name of a Date, Map or Set type of the default library (not a subclass) */
  builtinName(t: ts.Type): "Date" | "Map" | "Set" | undefined {
    const symbol = t.getSymbol();
    const name = symbol?.name.replace(/^Readonly(?=Map|Set)/, "");
    if (name !== "Date" && name !== "Map" && name !== "Set") return undefined;
    const standard = symbol!.declarations?.every((d) => /[\\/]lib\.[^\\/]*\.d\.ts$/.test(d.getSourceFile().fileName));
    return standard ? name : undefined;
  }

  /** the one signature of a plain function type (no properties, no overloads) */
  callbackOf(t: ts.Type): ts.Signature | undefined {
    if (!(t.flags & ts.TypeFlags.Object)) return undefined;
    const sigs = t.getCallSignatures();
    if (sigs.length !== 1 || t.getConstructSignatures().length || this.checker.getPropertiesOfType(t).length) return undefined;
    return sigs[0];
  }

  /** a function whose calls return the (awaited) values of its return type */
  buildCallback(sig: ts.Signature, t: ts.Type, depth: number): SchemaNode {
    const ret = sig.getReturnType();
    const awaited = this.checker.getAwaitedType(ret) ?? ret;
    const async = awaited !== ret;
    const returns = awaited.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined | ts.TypeFlags.Never) ? undefined : this.build(awaited, depth + 1);
    if (!returns || returns.kind === "unsupported") {
      const dropped = returns ? [this.checker.typeToString(t)] : [];
      return { kind: "callback", name: "", async, ...(dropped.length ? { dropped } : {}) };
    }
    return { kind: "callback", name: "", returns, async };
  }

  /** Promise<T> or an async iterable of the default library: what the harness wraps */
  wrapOf(t: ts.Type): "promise" | "asyncIterable" | undefined {
    const symbol = t.getSymbol();
    const name = symbol?.name;
    const kind =
      name === "Promise" || name === "PromiseLike"
        ? "promise"
        : name === "AsyncIterable" || name === "AsyncIterableIterator" || name === "AsyncGenerator"
          ? "asyncIterable"
          : undefined;
    if (!kind || !(t.flags & ts.TypeFlags.Object)) return undefined;
    const standard = symbol!.declarations?.every((d) => /[\\/]lib\.[^\\/]*\.d\.ts$/.test(d.getSourceFile().fileName));
    return standard && this.checker.getTypeArguments(t as ts.TypeReference).length ? kind : undefined;
  }

  /** the node of the value a promise resolves to (or of the elements an async iterable yields) */
  buildWrapped(wrap: "promise" | "asyncIterable", t: ts.TypeReference, depth: number): SchemaNode {
    const arg = this.checker.getTypeArguments(t)[0]!;
    const inner = this.build(arg, depth + 1);
    if (inner.kind === "unsupported") return this.unsupported(t);
    if (wrap === "promise") return { ...inner, wrap };
    return { kind: "array", element: inner, maxLength: this.maxArrayLength, wrap };
  }

  buildBuiltin(name: "Date" | "Map" | "Set", t: ts.TypeReference, depth: number): SchemaNode {
    if (name === "Date") return { kind: "date" };
    const [first, second] = this.checker.getTypeArguments(t).map((u) => this.build(u, depth + 1));
    const primitive = (n: SchemaNode): boolean =>
      n.kind === "boolean" || n.kind === "number" || n.kind === "string" || (n.kind === "alts" && n.alts.every(primitive));
    const maxLength = this.maxArrayLength;
    // keys are compared by value only if they are primitive
    if (name === "Map") return first && second && primitive(first) ? { kind: "map", key: first, value: second, maxLength } : this.unsupported(t);
    return first && first.kind !== "unsupported" ? { kind: "set", element: first, maxLength } : this.unsupported(t);
  }

  /**
   * Required elements followed by a rest of the same type become an array
   * with a minimum length; any other rest stays empty.
   */
  buildTuple(t: ts.TupleTypeReference, depth: number): SchemaNode {
    const flags = t.target.elementFlags;
    const types = this.checker.getTypeArguments(t);
    const elements: SchemaNode[] = [];
    const rest: ts.Type[] = [];
    types.forEach((u, i) => {
      if (flags[i]! & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic)) return void rest.push(u);
      let node = this.build(u, depth + 1);
      if (flags[i]! & ts.ElementFlags.Optional && node.kind !== "optional") node = { kind: "optional", inner: node, absent: "undefined" };
      elements.push(node);
    });
    const open = flags.at(-1)! & ts.ElementFlags.Rest;
    if (open && flags.slice(0, -1).every((f) => f & ts.ElementFlags.Required)) {
      const element = this.build(types.at(-1)!, depth + 1);
      if (elements.every((e) => JSON.stringify(e) === JSON.stringify(element))) {
        const min = elements.length;
        return { kind: "array", element, minLength: min, maxLength: Math.max(this.maxArrayLength, min) };
      }
    }
    const dropped = rest.map((u) => `...${this.checker.typeToString(u)}`);
    return { kind: "tuple", elements, ...(dropped.length ? { dropped } : {}) };
  }

  /** a type parameter (or a type computed from one) is whatever its constraint allows */
  buildDeferred(t: ts.Type, depth: number): SchemaNode {
    const constraint = this.checker.getBaseConstraintOfType(t);
    if (!constraint || constraint === t || constraint.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) {
      // any type will do: validation schemas and tests may say which
      return { kind: "unsupported", tsType: this.checker.typeToString(t), opaque: true };
    }
    return this.build(constraint, depth);
  }

  /** an object with only underscore-named or symbol-keyed properties, which an array can carry unnoticed */
  isMarker(t: ts.Type): boolean {
    if (!(t.flags & ts.TypeFlags.Object) || t.getCallSignatures().length) return false;
    return this.checker.getPropertiesOfType(t).every((p) => p.name.startsWith("__"));
  }

  /** objects combined into one, or an array with brand markers */
  buildIntersection(t: ts.IntersectionType, depth: number): SchemaNode {
    if (t.types.some((u) => u.flags & DEFERRED)) {
      const constraint = this.checker.getBaseConstraintOfType(t);
      if (constraint && constraint !== t) return this.build(constraint, depth);
    }
    const lists = t.types.filter((u) => this.checker.isArrayType(u) || this.checker.isTupleType(u));
    if (lists.length === 1 && t.types.every((u) => u === lists[0] || this.isMarker(u))) return this.build(lists[0]!, depth);
    if (!lists.length && t.types.every((u) => u.flags & (ts.TypeFlags.Object | DEFERRED)) && this.isPlainData(t, true)) {
      return this.buildObject(t, depth);
    }
    return this.unsupported(t);
  }

  /**
   * plain data objects only: no call signatures, methods or symbol keys (Map,
   * Date, class instances). With `brands`, symbol-keyed properties are taken
   * for brands, which values do not have at run time.
   */
  isPlainData(t: ts.Type, brands = false): boolean {
    if (t.getCallSignatures().length || t.getConstructSignatures().length) return false;
    const instance = !!((t.getSymbol()?.flags ?? 0) & ts.SymbolFlags.Class);
    for (const prop of this.checker.getPropertiesOfType(t)) {
      if (prop.name.startsWith("__@")) {
        if (brands) continue;
        return false;
      }
      const decl = prop.valueDeclaration ?? prop.declarations?.[0] ?? this.at;
      const pt = this.checker.getTypeOfSymbolAtLocation(prop, decl);
      // a function member is a callback the target is given, unless a class instance has it
      if (pt.getCallSignatures().length || prop.flags & ts.SymbolFlags.Method) {
        if (instance || !this.callbackOf(pt)) return false;
      }
    }
    return true;
  }

  buildObject(t: ts.Type, depth: number): ObjectSchema {
    const fields: FieldSchema[] = [];
    for (const prop of this.checker.getPropertiesOfType(t)) {
      if (prop.name.startsWith("__@")) continue;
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
    if (node.kind === "alts") return { ...node, alts: node.alts.map((a) => this.refined(a, markers)) };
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
    if (
      !types.some((u) => this.wrapOf(u)) &&
      types.every((u) => u.flags & ts.TypeFlags.Object || (u.isIntersection() && this.isPlainData(u, true)))
    ) {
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
          variants: markOwn(
            types.map((u, i) => {
              const obj = this.buildObject(u, depth);
              // the discriminant ranges over every tag, so one variable can flip variants
              obj.fields = obj.fields.map((f) => (f.name === cand.name ? { name: f.name, node: domain } : f));
              return { tag: all[i]!, node: obj };
            }),
          ),
        };
      }
    }
    return this.buildMixed(types, brands, whole, depth);
  }

  /** a union of different kinds: its primitive types, then every other member */
  buildMixed(types: ts.Type[], brands: (Branded | undefined)[], whole: ts.Type, depth: number): SchemaNode {
    const candidates: SchemaNode[] = [];
    const names: string[] = [];
    const taken = new Set<number>();
    /** one candidate for the members of a primitive type, with the brand they share */
    const primitive = (flags: ts.TypeFlags, build: (members: ts.Type[]) => SchemaNode) => {
      const at = types.flatMap((u, i) => (u.flags & flags ? [i] : []));
      if (!at.length) return;
      for (const i of at) taken.add(i);
      const node = build(at.map((i) => types[i]!));
      candidates.push(at.every((i) => brands[i]) ? this.refined(node, brands[at[0]!]!.markers) : node);
      names.push(node.kind);
    };
    primitive(ts.TypeFlags.BooleanLike, () => ({ kind: "boolean" }));
    primitive(ts.TypeFlags.NumberLike, (nums) =>
      nums.every((u) => u.isNumberLiteral())
        ? { kind: "number", literals: nums.map((u) => (u as ts.NumberLiteralType).value) }
        : { kind: "number" },
    );
    primitive(ts.TypeFlags.StringLike, (strs) => {
      if (strs.every((u) => u.isStringLiteral())) return { kind: "string", literals: strs.map((u) => (u as ts.StringLiteralType).value) };
      if (!strs.every((u) => u.isStringLiteral() || u.flags & ts.TypeFlags.TemplateLiteral)) return { kind: "string" };
      const bodies = strs.map((u) => (u.isStringLiteral() ? escapeRegex(u.value) : this.templateBody(u as ts.TemplateLiteralType)));
      return { kind: "string", pattern: `^(?:${bodies.join("|")})$` };
    });
    types.forEach((u, i) => {
      if (taken.has(i)) return;
      candidates.push(this.build(u, depth));
      names.push(this.checker.typeToString(u));
    });
    return altsOf(candidates, names) ?? this.unsupported(whole);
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
    builder.nodes = 0;
    let node = builder.build(ptype);
    const rest = !!pdecl?.dotDotDotToken;
    const optional = !!pdecl?.questionToken || !!pdecl?.initializer;
    if (optional && node.kind !== "optional") node = { kind: "optional", inner: node, absent: "undefined" };
    return {
      name: p.name,
      varName: `arg${i}`,
      type: node.kind,
      node,
      tsType: checker.typeToString(ptype),
      optional: node.kind === "optional",
      ...(rest ? { rest } : {}),
    };
  });
  const line = decl.getSourceFile().getLineAndCharacterOfPosition(decl.getStart()).line + 1;
  const mocks: MockSchema[] = [];
  const taken = new Set<string>();
  for (const p of params) nameCallbacks(p.node, p.varName, mocks, taken);
  const validators = sig.declaration && !ts.isJSDocSignature(sig.declaration) ? findValidators(checker, sig.declaration) : [];
  return { file, exportName: target.exportName, params, line, ...(mocks.length ? { mocks } : {}), ...(validators.length ? { validators } : {}) };
}

/**
 * Names the callbacks in a parameter after where they are (cb_arg0_onSave) and
 * collects the mock each calls into: call k returns input mock.<name>#k.
 * Nodes are changed in place.
 */
function nameCallbacks(node: SchemaNode, at: string, out: MockSchema[], taken: Set<string>): void {
  if (node.wrap === "promise") {
    let pf = `pf_${at.replace(/[^\w$]+/g, "_").replace(/_+$/, "")}`;
    while (taken.has(pf)) pf += "_";
    taken.add(pf);
    node.pf = pf;
  }
  switch (node.kind) {
    case "callback": {
      let name = `cb_${at.replace(/[^\w$]+/g, "_").replace(/_+$/, "")}`;
      while (taken.has(name)) name += "_";
      taken.add(name);
      node.name = name;
      if (node.returns) {
        out.push({ module: "<callback>", exportName: name, returns: node.returns, async: node.async, builtin: "callback" });
        nameCallbacks(node.returns, `${name}.ret`, out, taken);
      }
      return;
    }
    case "object":
      for (const f of node.fields) nameCallbacks(f.node, `${at}.${f.name}`, out, taken);
      if (node.index) nameCallbacks(node.index, `${at}[]`, out, taken);
      return;
    case "array":
    case "set":
      return nameCallbacks(node.element, `${at}[]`, out, taken);
    case "tuple":
      return node.elements.forEach((e, i) => nameCallbacks(e, `${at}[${i}]`, out, taken));
    case "map":
      nameCallbacks(node.key, `${at}$key`, out, taken);
      return nameCallbacks(node.value, `${at}$val`, out, taken);
    case "union":
      return node.variants.forEach((v, i) => nameCallbacks(v.node, `${at}$${i}`, out, taken));
    case "alts":
      return node.alts.forEach((a, i) => nameCallbacks(a, `${at}$${i}`, out, taken));
    case "optional":
      return nameCallbacks(node.inner, at, out, taken);
  }
}

/** the schema without declared refinements: base types only */
export function stripRefinements(node: SchemaNode): SchemaNode {
  switch (node.kind) {
    case "number":
    case "string": {
      const { refine: _, skipped: __, example: ___, ...base } = node;
      if (base.kind === "string") delete base.pattern;
      return base;
    }
    case "object":
      return {
        ...node,
        fields: node.fields.map((f) => ({ ...f, node: stripRefinements(f.node) })),
        ...(node.index ? { index: stripRefinements(node.index) } : {}),
      };
    case "array":
      return { ...node, element: stripRefinements(node.element) };
    case "tuple":
      return { ...node, elements: node.elements.map(stripRefinements) };
    case "map":
      return { ...node, key: stripRefinements(node.key), value: stripRefinements(node.value) };
    case "set":
      return { ...node, element: stripRefinements(node.element) };
    case "union":
      return { ...node, variants: node.variants.map((v) => ({ tag: v.tag, node: stripRefinements(v.node) as ObjectSchema })) };
    case "alts":
      return { ...node, alts: node.alts.map(stripRefinements) };
    case "optional":
      return { ...node, inner: stripRefinements(node.inner) };
    default:
      return node;
  }
}

/** Initial concrete input for a schema. */
export function defaultArgs(schema: TargetSchema): unknown[] {
  return schema.params.map((p) => defaultValue(p.node));
}
