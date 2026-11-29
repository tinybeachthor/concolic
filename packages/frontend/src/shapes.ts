// Shapes of inputs from sources other than the declared parameter types: a
// validation schema, argument types at test call sites, or values seen in
// tests. They only fill in what the declared type leaves open (any, unknown,
// object, index signatures); a declared type is never narrowed.
import { altIndex, isUndefinedMarker, type FieldSchema, type SchemaNode, type TargetSchema } from "./schema.ts";

/** arrays longer than the default bound raise it this far for seeds */
export const MAX_SEED_ARRAY = 16;
/** keys an open object makes symbolic */
const MAX_OPEN_FIELDS = 32;
const MAX_DEPTH = 5;

export const OPAQUE: SchemaNode = { kind: "unsupported", tsType: "unknown", opaque: true };

/** field names variable paths and SMT symbols can carry (see core's inputs.ts) */
export function isPathName(name: string): boolean {
  return /^[^.[\]$#|\\]+$/.test(name) && name !== "__proto__" && name !== "length";
}

function isAbsent(v: unknown): boolean {
  return v === null || v === undefined || isUndefinedMarker(v);
}

export function isPlainValueObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !isUndefinedMarker(v);
}

/**
 * Why the harness would not hand `value` to the target as it is (it replaces
 * values that do not match the schema with defaults), or undefined if it fits.
 */
export function misfit(node: SchemaNode, value: unknown, path: string): string | undefined {
  switch (node.kind) {
    case "number":
    case "string":
    case "boolean": {
      if (typeof value !== node.kind) return `${path}: not a ${node.kind}`;
      if (node.kind !== "boolean" && node.literals && !(node.literals as unknown[]).includes(value)) return `${path}: not one of the literals`;
      return undefined;
    }
    case "object": {
      if (!isPlainValueObject(value)) return `${path}: not an object`;
      for (const f of node.fields) {
        if (!(f.name in value)) {
          if (node.open || f.node.kind === "optional") continue;
          return `${path}.${f.name}: missing`;
        }
        const why = misfit(f.node, value[f.name], `${path}.${f.name}`);
        if (why) return why;
      }
      return undefined;
    }
    case "array": {
      if (!Array.isArray(value)) return `${path}: not an array`;
      if (value.length > node.maxLength) return `${path}: longer than ${node.maxLength}`;
      for (let i = 0; i < value.length; i++) {
        const why = misfit(node.element, value[i], `${path}[${i}]`);
        if (why) return why;
      }
      return undefined;
    }
    case "union": {
      if (!isPlainValueObject(value)) return `${path}: not an object`;
      const variant = node.variants.find((v) => v.tag === value[node.discriminant]);
      return variant ? misfit(variant.node, value, path) : `${path}.${node.discriminant}: no such variant`;
    }
    case "alts": {
      const k = altIndex(node, value);
      return k < 0 ? `${path}: matches no alternative` : misfit(node.alts[k]!, value, path);
    }
    case "optional":
      if (isAbsent(value)) {
        const absent = value === null ? "null" : "undefined";
        return absent === node.absent ? undefined : `${path}: ${absent} where only ${node.absent} is modeled`;
      }
      return misfit(node.inner, value, path);
    case "unsupported":
      return undefined;
  }
}

/** why the call's arguments cannot be run as they are */
export function misfitArgs(schema: TargetSchema, args: unknown[]): string | undefined {
  for (let i = 0; i < schema.params.length; i++) {
    const p = schema.params[i]!;
    const why = misfit(p.node, i < args.length ? args[i] : { $undefined: true }, p.name);
    if (why) return why;
  }
  return undefined;
}

/** The shape of values seen for one slot; opaque where they disagree. */
export function inferNode(values: unknown[], depth = 0): SchemaNode {
  if (!values.length || depth > MAX_DEPTH) return OPAQUE;
  const present = values.filter((v) => !isAbsent(v));
  if (present.length < values.length) {
    const nulls = values.some((v) => v === null);
    const undefs = values.some((v) => v !== null && isAbsent(v));
    if (!present.length || (nulls && undefs)) return OPAQUE;
    return { kind: "optional", inner: inferNode(present, depth), absent: nulls ? "null" : "undefined" };
  }
  const types = new Set(present.map((v) => (Array.isArray(v) ? "array" : typeof v)));
  if ([...types].every((t) => t === "boolean" || t === "number" || t === "string")) {
    const alts = (["boolean", "number", "string"] as const).filter((t) => types.has(t)).map((kind) => ({ kind }));
    return alts.length === 1 ? alts[0]! : { kind: "alts", alts };
  }
  if (types.size !== 1) return OPAQUE;
  if (types.has("array")) {
    const arrays = present as unknown[][];
    const longest = Math.max(...arrays.map((a) => a.length));
    return { kind: "array", element: inferNode(arrays.flat(), depth + 1), maxLength: Math.min(MAX_SEED_ARRAY, Math.max(6, longest)) };
  }
  if (!present.every(isPlainValueObject)) return OPAQUE;
  const objects = present as Record<string, unknown>[];
  const names = [...new Set(objects.flatMap((o) => Object.keys(o)))].filter(isPathName).slice(0, MAX_OPEN_FIELDS);
  const fields: FieldSchema[] = names.map((name) => ({
    name,
    node: inferNode(objects.filter((o) => name in o).map((o) => o[name]), depth + 1),
  }));
  return { kind: "object", fields, open: true };
}

const unwrap = (n: SchemaNode): SchemaNode => (n.kind === "optional" ? unwrap(n.inner) : n);

/** whether other sources could add to `node`: it has an opaque or open part */
export function hasOpenParts(node: SchemaNode): boolean {
  switch (node.kind) {
    case "unsupported":
      return !!node.opaque;
    case "object":
      return !!node.open || node.fields.some((f) => hasOpenParts(f.node));
    case "array":
      return hasOpenParts(node.element);
    case "optional":
      return hasOpenParts(node.inner);
    case "union":
      return node.variants.some((v) => hasOpenParts(v.node));
    default:
      return false;
  }
}

/** `node` with its opaque and open parts filled in from `shape` */
export function refineNode(node: SchemaNode, shape: SchemaNode | undefined): SchemaNode {
  if (!shape) return node;
  switch (node.kind) {
    case "unsupported":
      return node.opaque && shape.kind !== "unsupported" ? shape : node;
    case "optional": {
      const inner = refineNode(node.inner, unwrap(shape));
      return inner === node.inner ? node : { ...node, inner: unwrap(inner) };
    }
    case "array": {
      const s = unwrap(shape);
      if (s.kind !== "array") return node;
      const element = refineNode(node.element, s.element);
      return element === node.element ? node : { ...node, element };
    }
    case "object": {
      const s = unwrap(shape);
      if (s.kind !== "object") return node;
      let changed = false;
      const fields = node.fields.map((f) => {
        const refined = refineNode(f.node, s.fields.find((x) => x.name === f.name)?.node);
        if (refined === f.node) return f;
        changed = true;
        return { name: f.name, node: refined };
      });
      if (node.open) {
        for (const f of s.fields) {
          if (fields.length >= MAX_OPEN_FIELDS || fields.some((x) => x.name === f.name) || !isPathName(f.name)) continue;
          const added = refineNode(node.index ?? OPAQUE, f.node);
          if (added.kind === "unsupported") continue;
          fields.push({ name: f.name, node: added });
          changed = true;
        }
      }
      return changed ? { ...node, fields } : node;
    }
    default:
      return node;
  }
}

/** array bounds raised to hold the arrays in `values` (up to MAX_SEED_ARRAY) */
export function raiseLengths(node: SchemaNode, values: unknown[]): SchemaNode {
  const present = values.filter((v) => !isAbsent(v));
  if (!present.length) return node;
  switch (node.kind) {
    case "array": {
      const arrays = present.filter(Array.isArray) as unknown[][];
      const longest = Math.max(0, ...arrays.map((a) => a.length));
      const maxLength = Math.max(node.maxLength, Math.min(MAX_SEED_ARRAY, longest));
      const element = raiseLengths(node.element, arrays.flat());
      return maxLength === node.maxLength && element === node.element ? node : { ...node, maxLength, element };
    }
    case "optional": {
      const inner = raiseLengths(node.inner, present);
      return inner === node.inner ? node : { ...node, inner };
    }
    case "object": {
      const objects = present.filter(isPlainValueObject);
      let changed = false;
      const fields = node.fields.map((f) => {
        const raised = raiseLengths(f.node, objects.filter((o) => f.name in o).map((o) => o[f.name]));
        if (raised === f.node) return f;
        changed = true;
        return { name: f.name, node: raised };
      });
      return changed ? { ...node, fields } : node;
    }
    case "union": {
      let changed = false;
      const variants = node.variants.map((v) => {
        const raised = raiseLengths(v.node, present.filter((o) => isPlainValueObject(o) && o[node.discriminant] === v.tag));
        if (raised === v.node) return v;
        changed = true;
        return { tag: v.tag, node: raised as typeof v.node };
      });
      return changed ? { ...node, variants } : node;
    }
    default:
      return node;
  }
}

/**
 * The schema with each parameter refined by `shapes[i]` (highest precedence
 * first) and array bounds raised for `values[i]`; the same object if
 * nothing changed.
 */
export function refineSchema(schema: TargetSchema, shapes: (SchemaNode | undefined)[][], values: unknown[][] = []): TargetSchema {
  let changed = false;
  const params = schema.params.map((p, i) => {
    let node = p.node;
    for (const s of shapes[i] ?? []) node = refineNode(node, s);
    node = raiseLengths(node, values[i] ?? []);
    if (node === p.node) return p;
    changed = true;
    return { ...p, node, type: node.kind, optional: node.kind === "optional" };
  });
  return changed ? { ...schema, params } : schema;
}
