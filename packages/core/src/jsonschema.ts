// JSON Schema (as validation libraries produce it) to input shapes and to
// values the schema accepts.
//
// Value constraints (bounds, patterns, enums) do not become input domains:
// the target receives what its callers send, so inputs the schema rejects
// must stay reachable. They are used to make accepted inputs.
import { altsOf, DEFAULT_TIME, isPathName, MAX_SEED_ARRAY, OPAQUE, UNDEFINED, type Literal, type ObjectSchema, type SchemaNode, markOwn } from "../../frontend/src/index.ts";

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: JsonSchema | boolean;
  patternProperties?: Record<string, JsonSchema>;
  propertyNames?: JsonSchema;
  items?: JsonSchema | JsonSchema[] | boolean;
  additionalItems?: JsonSchema | boolean;
  prefixItems?: JsonSchema[];
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  pattern?: string;
  format?: string;
  const?: unknown;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  $ref?: string;
  /** a value JSON Schema has no type for (see schema-runner.mjs); items: values */
  "x-type"?: "date" | "map" | "set";
  "x-key"?: JsonSchema;
  $defs?: Record<string, JsonSchema>;
  definitions?: Record<string, JsonSchema>;
}

const MAX_DEPTH = 6;

/** follows local $refs and merges allOf */
export function resolveSchema(js: JsonSchema, root: JsonSchema, depth = 0): JsonSchema {
  if (js.$ref && depth < 8) {
    if (js.$ref === "#") return resolveSchema({ ...root, $ref: undefined }, root, depth + 1);
    let target: unknown = root;
    for (const part of js.$ref.replace(/^#\//, "").split("/")) target = (target as Record<string, unknown> | undefined)?.[part];
    return target ? resolveSchema(target as JsonSchema, root, depth + 1) : {};
  }
  if (js.allOf?.length && depth < 8) {
    const { allOf, ...own } = js;
    let out: JsonSchema = own;
    for (const part of allOf) {
      const p = resolveSchema(part, root, depth + 1);
      out = {
        ...p,
        ...out,
        properties: p.properties || out.properties ? { ...p.properties, ...out.properties } : undefined,
        required: p.required || out.required ? [...new Set([...(p.required ?? []), ...(out.required ?? [])])] : undefined,
      };
    }
    return out;
  }
  return js;
}

const isNull = (js: JsonSchema) => js.type === "null" || js.const === null;

/** the schema's alternatives, with `type: [..]` and nullable forms spelled out */
function alternatives(js: JsonSchema): JsonSchema[] | undefined {
  const many = js.anyOf ?? js.oneOf;
  if (many) return many;
  if (Array.isArray(js.type)) return js.type.map((type) => ({ ...js, type }));
  return undefined;
}

function literalNode(values: unknown[]): SchemaNode {
  const present = values.filter((v) => v !== null);
  const kinds = new Set(present.map((v) => typeof v));
  const kinded = (["boolean", "number", "string"] as const).filter((k) => kinds.has(k)).map((kind) => ({ kind }));
  const inner: SchemaNode = !present.length || kinded.length !== kinds.size ? OPAQUE : (altsOf(kinded) ?? OPAQUE);
  return present.length < values.length ? { kind: "optional", inner, absent: "null" } : inner;
}

export function nodeFromJsonSchema(schema: JsonSchema, root: JsonSchema = schema, depth = 0): SchemaNode {
  if (typeof schema !== "object" || depth > MAX_DEPTH) return OPAQUE;
  const js = resolveSchema(schema, root);
  const inner = () => (typeof js.items === "object" && !Array.isArray(js.items) ? nodeFromJsonSchema(js.items, root, depth + 1) : OPAQUE);
  if (js["x-type"] === "date") return { kind: "date" };
  if (js["x-type"] === "set") return { kind: "set", element: inner(), maxLength: 6 };
  if (js["x-type"] === "map") {
    const key = js["x-key"] ? nodeFromJsonSchema(js["x-key"], root, depth + 1) : OPAQUE;
    const primitive = key.kind === "boolean" || key.kind === "number" || key.kind === "string";
    return primitive ? { kind: "map", key, value: inner(), maxLength: 6 } : OPAQUE;
  }
  if (js.const !== undefined) return literalNode([js.const]);
  if (js.enum) return literalNode(js.enum);
  const alts = alternatives(js);
  if (alts) return unionNode(alts, root, depth);
  const type = js.type ?? (js.properties ? "object" : js.items || js.prefixItems ? "array" : undefined);
  switch (type) {
    case "number":
    case "integer":
      return { kind: "number" };
    case "string":
      return { kind: "string" };
    case "boolean":
      return { kind: "boolean" };
    case "array": {
      const prefix = js.prefixItems ?? (Array.isArray(js.items) ? js.items : undefined);
      const rest = js.prefixItems ? js.items : js.additionalItems;
      const maxLength = Math.max(6, Math.min(MAX_SEED_ARRAY, js.minItems ?? 0));
      const item = typeof (prefix ? rest : js.items) === "object" ? nodeFromJsonSchema((prefix ? rest : js.items) as JsonSchema, root, depth + 1) : undefined;
      if (!prefix) return { kind: "array", element: item ?? OPAQUE, maxLength };
      const elements = prefix.map((p) => nodeFromJsonSchema(p, root, depth + 1));
      // a tuple whose rest is the same type as its elements is an array
      if (item && elements.every((x) => JSON.stringify(x) === JSON.stringify(item))) {
        return { kind: "array", element: item, maxLength: Math.max(maxLength, prefix.length) };
      }
      return { kind: "tuple", elements };
    }
    case "object":
      return objectNode(js, root, depth);
    default:
      return OPAQUE;
  }
}

function objectNode(js: JsonSchema, root: JsonSchema, depth: number): ObjectSchema {
  const required = new Set(js.required ?? []);
  const fields: ObjectSchema["fields"] = [];
  let skipped = false;
  for (const [name, p] of Object.entries(js.properties ?? {})) {
    if (!isPathName(name)) {
      skipped = true;
      continue;
    }
    let node = nodeFromJsonSchema(p, root, depth + 1);
    if (!required.has(name) && node.kind !== "optional") node = { kind: "optional", inner: node, absent: "undefined" };
    fields.push({ name, node });
  }
  const other = typeof js.additionalProperties === "object" ? js.additionalProperties : Object.values(js.patternProperties ?? {})[0];
  const open = skipped || !!other || js.additionalProperties === true || !js.properties;
  if (!open) return { kind: "object", fields };
  return { kind: "object", fields, open: true, index: other ? nodeFromJsonSchema(other, root, depth + 1) : OPAQUE };
}

function unionNode(alts: JsonSchema[], root: JsonSchema, depth: number): SchemaNode {
  const resolved = alts.map((a) => resolveSchema(a, root));
  const rest = resolved.filter((a) => !isNull(a));
  if (rest.length < resolved.length) {
    const inner = rest.length ? unionNode(rest, root, depth) : OPAQUE;
    return { kind: "optional", inner: inner.kind === "optional" ? inner.inner : inner, absent: "null" };
  }
  if (rest.length === 1) return nodeFromJsonSchema(rest[0]!, root, depth);
  const nodes = rest.map((a) => nodeFromJsonSchema(a, root, depth));
  // one unknown alternative leaves the whole type to other sources
  if (nodes.some((n) => n.kind === "unsupported")) return OPAQUE;
  const mixed = () => altsOf(nodes) ?? OPAQUE;
  if (!nodes.every((n) => n.kind === "object")) return mixed();
  // told apart by a property with a distinct constant in every alternative
  for (const name of Object.keys(rest[0]!.properties ?? {})) {
    if (!isPathName(name)) continue;
    const tags = rest.map((a) => {
      const p = a.properties?.[name];
      const tag = p && (p.const ?? (p.enum?.length === 1 ? p.enum[0] : undefined));
      return typeof tag === "string" || typeof tag === "number" || typeof tag === "boolean" ? tag : undefined;
    });
    if (tags.some((t) => t === undefined) || new Set(tags).size !== tags.length) continue;
    const all = tags as Literal[];
    const domain: SchemaNode =
      typeof all[0] === "string"
        ? { kind: "string", literals: all as string[] }
        : typeof all[0] === "number"
          ? { kind: "number", literals: all as number[] }
          : { kind: "boolean" };
    return {
      kind: "union",
      discriminant: name,
      variants: markOwn(
        (nodes as ObjectSchema[]).map((node, i) => ({
          tag: all[i]!,
          node: { ...node, fields: node.fields.map((f) => (f.name === name ? { name, node: domain } : f)) },
        })),
      ),
    };
  }
  return mixed();
}

// ---- accepted values ---------------------------------------------------------

const FORMATS: Record<string, string> = {
  email: "user@example.com",
  uuid: "123e4567-e89b-42d3-a456-426614174000",
  guid: "123e4567-e89b-42d3-a456-426614174000",
  uri: "https://example.com/",
  url: "https://example.com/",
  "date-time": "2026-01-01T00:00:00Z",
  date: "2026-01-01",
  time: "00:00:00",
  duration: "P1D",
  ipv4: "127.0.0.1",
  ipv6: "::1",
  hostname: "example.com",
};

/** a string matching `pattern` with a length in [min, max], or undefined */
export type PatternSolver = (pattern: string, min: number, max: number) => Promise<string | undefined>;

export const MAX_VALID_VALUES = 8;
const MAX_GENERATED_LENGTH = 64;

class Generator {
  readonly root: JsonSchema;
  readonly solve: PatternSolver;
  /** alternatives per choice point met, by position */
  readonly choices = new Map<string, number>();

  constructor(root: JsonSchema, solve: PatternSolver) {
    this.root = root;
    this.solve = solve;
  }

  choose(at: string, n: number, picked: ReadonlyMap<string, number>): number {
    this.choices.set(at, n);
    return picked.get(at) ?? 0;
  }

  async value(schema: JsonSchema, at: string, full: boolean, picked: ReadonlyMap<string, number>, depth: number): Promise<unknown> {
    const js = resolveSchema(typeof schema === "object" ? schema : {}, this.root);
    const item = typeof js.items === "object" && !Array.isArray(js.items) ? js.items : {};
    if (js["x-type"] === "date") return { $date: DEFAULT_TIME };
    if (js["x-type"] === "set") return { $set: full && depth <= MAX_DEPTH ? [await this.value(item, `${at}<>`, full, picked, depth + 1)] : [] };
    if (js["x-type"] === "map") {
      if (!full || depth > MAX_DEPTH) return { $map: [] };
      const key = await this.value(js["x-key"] ?? {}, `${at}<key>`, full, picked, depth + 1);
      return { $map: [[key, await this.value(item, `${at}<value>`, full, picked, depth + 1)]] };
    }
    if (js.const !== undefined) return js.const;
    if (js.enum?.length) return js.enum[this.choose(at, js.enum.length, picked)];
    const alts = alternatives(js);
    if (alts?.length) {
      // null last: the first choice should have something inside
      const ordered = [...alts.filter((a) => !isNull(a)), ...alts.filter(isNull)];
      const k = depth > MAX_DEPTH ? ordered.length - 1 : this.choose(at, ordered.length, picked);
      return this.value(ordered[k]!, `${at}|${k}`, full, picked, depth + 1);
    }
    const type = js.type ?? (js.properties ? "object" : js.items || js.prefixItems ? "array" : undefined);
    switch (type) {
      case "null":
        return null;
      case "boolean":
        return this.choose(at, 2, picked) === 1;
      case "number":
      case "integer":
        return numberFor(js, type === "integer");
      case "string":
        return this.string(js);
      case "array": {
        const prefix = js.prefixItems ?? (Array.isArray(js.items) ? js.items : undefined);
        if (prefix) return Promise.all(prefix.map((p, i) => this.value(p, `${at}[${i}]`, full, picked, depth + 1)));
        let n = Math.max(js.minItems ?? 0, full && depth <= MAX_DEPTH ? 1 : 0);
        n = Math.min(n, js.maxItems ?? n, MAX_SEED_ARRAY);
        const item = typeof js.items === "object" && !Array.isArray(js.items) ? js.items : {};
        const out: unknown[] = [];
        for (let i = 0; i < n; i++) out.push(await this.value(item, `${at}[]`, full, picked, depth + 1));
        return out;
      }
      case "object": {
        const out: Record<string, unknown> = {};
        const required = new Set(js.required ?? []);
        for (const [name, p] of Object.entries(js.properties ?? {})) {
          if (name === "__proto__" || (!required.has(name) && (!full || depth > MAX_DEPTH))) continue;
          out[name] = await this.value(p, `${at}.${name}`, full, picked, depth + 1);
        }
        const other = typeof js.additionalProperties === "object" ? js.additionalProperties : undefined;
        if (other && full && !js.properties && depth <= MAX_DEPTH) out.key = await this.value(other, `${at}.*`, full, picked, depth + 1);
        return out;
      }
      default:
        return "a";
    }
  }

  async string(js: JsonSchema): Promise<string> {
    const min = js.minLength ?? 0;
    const max = Math.min(js.maxLength ?? MAX_GENERATED_LENGTH, MAX_GENERATED_LENGTH);
    const known = js.format ? FORMATS[js.format] : undefined;
    if (known !== undefined) return known;
    if (js.pattern) {
      const solved = await this.solve(js.pattern, min, Math.max(min, max));
      if (solved !== undefined) return solved;
    }
    return "a".repeat(Math.min(Math.max(min, Math.min(1, max)), MAX_GENERATED_LENGTH));
  }
}

function numberFor(js: JsonSchema, integer: boolean): number {
  const step = integer ? 1 : 0.5;
  const lo = Math.max(js.minimum ?? -Infinity, js.exclusiveMinimum !== undefined ? js.exclusiveMinimum + step : -Infinity);
  const hi = Math.min(js.maximum ?? Infinity, js.exclusiveMaximum !== undefined ? js.exclusiveMaximum - step : Infinity);
  let v = Math.min(Math.max(1, lo), hi);
  if (js.multipleOf) {
    const m = js.multipleOf;
    v = Math.ceil(v / m) * m;
    if (v > hi) v = Math.floor(hi / m) * m;
  }
  return integer ? Math.ceil(v) : v;
}

/**
 * Up to MAX_VALID_VALUES values `schema` should accept: with every optional
 * part, with none, and one per other alternative of each union or enum.
 */
export async function validValues(schema: JsonSchema, solve: PatternSolver): Promise<unknown[]> {
  const g = new Generator(schema, solve);
  const out: unknown[] = [];
  const seen = new Set<string>();
  const add = async (full: boolean, picked = new Map<string, number>()) => {
    if (out.length >= MAX_VALID_VALUES) return;
    const v = await g.value(schema, "", full, picked, 0);
    const key = JSON.stringify(v) ?? "";
    if (!seen.has(key)) {
      seen.add(key);
      out.push(v === undefined ? UNDEFINED : v);
    }
  };
  await add(true);
  await add(false);
  const tried = new Set<string>();
  // choice points found inside an alternative are expanded in turn
  for (let again = true; again && out.length < MAX_VALID_VALUES; ) {
    again = false;
    for (const [at, n] of [...g.choices]) {
      if (tried.has(at)) continue;
      tried.add(at);
      again = true;
      // reach this point through the alternatives its position names
      const path = new Map<string, number>();
      for (const m of at.matchAll(/\|(\d+)/g)) path.set(at.slice(0, m.index), Number(m[1]));
      for (let k = 1; k < n; k++) await add(true, new Map([...path, [at, k]]));
    }
  }
  return out;
}
