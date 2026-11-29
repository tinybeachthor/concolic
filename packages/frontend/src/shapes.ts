// Shapes of inputs from sources other than the declared parameter types: a
// validation schema, argument types at test call sites, or values seen in
// tests. They only fill in what the declared type leaves open (any, unknown,
// object, index signatures); a declared type is never narrowed.
import {
  altIndex,
  altsOf,
  isAbsent as isMissing,
  isPlainObject,
  isStructured,
  isUndefinedMarker,
  markerOf,
  markOwn,
  sortOf,
  type FieldSchema,
  type SchemaNode,
  type TargetSchema,
} from "./schema.ts";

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

export const isPlainValueObject: (v: unknown) => v is Record<string, unknown> = isPlainObject;

/** the contents of the $map or $set values among `values` */
function contents(kind: "map" | "set", values: unknown[]): unknown[] {
  return values.flatMap((v) => (markerOf(v) === `$${kind}` ? (v as Record<string, unknown[]>)[`$${kind}`]! : []));
}
const keysOf = (entries: unknown[]) => entries.map((e) => (e as unknown[])[0]);
const valuesOf = (entries: unknown[]) => entries.map((e) => (e as unknown[])[1]);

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
      if (value.length < (node.minLength ?? 0)) return `${path}: shorter than ${node.minLength}`;
      for (let i = 0; i < value.length; i++) {
        const why = misfit(node.element, value[i], `${path}[${i}]`);
        if (why) return why;
      }
      return undefined;
    }
    case "tuple": {
      if (!Array.isArray(value)) return `${path}: not an array`;
      if (value.length > node.elements.length) return `${path}: longer than ${node.elements.length}`;
      for (let i = 0; i < node.elements.length; i++) {
        const element = node.elements[i]!;
        if (i >= value.length && element.kind !== "optional") return `${path}: shorter than ${node.elements.length}`;
        const why = i < value.length ? misfit(element, value[i], `${path}[${i}]`) : undefined;
        if (why) return why;
      }
      return undefined;
    }
    case "null":
      return value === null ? undefined : `${path}: not null`;
    case "date": {
      if (markerOf(value) !== "$date") return `${path}: not a Date`;
      const time = (value as { $date: number | null }).$date;
      return time === null || (Number.isInteger(time) && Math.abs(time) <= 8.64e15) ? undefined : `${path}: not a time`;
    }
    case "map":
    case "set": {
      if (markerOf(value) !== `$${node.kind}`) return `${path}: not a ${node.kind === "map" ? "Map" : "Set"}`;
      const items = contents(node.kind, [value]);
      if (items.length > node.maxLength) return `${path}: larger than ${node.maxLength}`;
      for (let i = 0; i < items.length; i++) {
        const entry = items[i] as unknown[];
        if (node.kind === "map" && (!Array.isArray(entry) || entry.length !== 2)) return `${path}: not entries`;
        const why =
          node.kind === "set"
            ? misfit(node.element, items[i], `${path}[${i}]`)
            : (misfit(node.key, entry[0], `${path} key ${i}`) ?? misfit(node.value, entry[1], `${path} value ${i}`));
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
      if (isMissing(node, value)) {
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

/** The shape of values seen for one slot; opaque where nothing can be said. */
export function inferNode(values: unknown[], depth = 0): SchemaNode {
  if (!values.length || depth > MAX_DEPTH) return OPAQUE;
  const present = values.filter((v) => !isAbsent(v));
  const nulls = values.some((v) => v === null);
  if (present.length < values.length) {
    const undefs = values.some((v) => v !== null && isAbsent(v));
    if (!present.length) return OPAQUE;
    const inner = inferNode(present, depth);
    if (inner.kind === "unsupported") return OPAQUE;
    if (!undefs) return { kind: "optional", inner, absent: "null" };
    return { kind: "optional", inner: (nulls && altsOf([inner, { kind: "null" }])) || inner, absent: "undefined" };
  }
  const classes = new Map<string, unknown[]>();
  for (const v of present) {
    const of = Array.isArray(v) ? "array" : (markerOf(v)?.slice(1) ?? (isPlainValueObject(v) ? "object" : typeof v));
    classes.set(of, [...(classes.get(of) ?? []), v]);
  }
  const shapes = [...classes].map(([of, vs]): SchemaNode => {
    if (of === "boolean" || of === "number" || of === "string") return { kind: of };
    if (of === "array") {
      const arrays = vs as unknown[][];
      const longest = Math.max(...arrays.map((a) => a.length));
      return { kind: "array", element: inferNode(arrays.flat(), depth + 1), maxLength: Math.min(MAX_SEED_ARRAY, Math.max(6, longest)) };
    }
    if (of === "date") return { kind: "date" };
    if (of === "map" || of === "set") {
      const items = contents(of, vs);
      const longest = Math.max(...vs.map((v) => contents(of, [v]).length));
      const maxLength = Math.min(MAX_SEED_ARRAY, Math.max(6, longest));
      if (of === "set") return { kind: "set", element: inferNode(items, depth + 1), maxLength };
      const key = inferNode(keysOf(items), depth + 1);
      const primitive = key.kind === "boolean" || key.kind === "number" || key.kind === "string" || (key.kind === "alts" && !key.alts.some(isStructured));
      return primitive ? { kind: "map", key, value: inferNode(valuesOf(items), depth + 1), maxLength } : OPAQUE;
    }
    if (of !== "object") return OPAQUE;
    const objects = vs as Record<string, unknown>[];
    const names = [...new Set(objects.flatMap((o) => Object.keys(o)))].filter(isPathName).slice(0, MAX_OPEN_FIELDS);
    const fields: FieldSchema[] = names.map((name) => ({
      name,
      node: inferNode(objects.filter((o) => name in o).map((o) => o[name]), depth + 1),
    }));
    return { kind: "object", fields, open: true };
  });
  return shapes.length === 1 ? shapes[0]! : (altsOf(shapes) ?? OPAQUE);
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
    case "tuple":
      return node.elements.some(hasOpenParts);
    case "map":
      return hasOpenParts(node.value);
    case "set":
      return hasOpenParts(node.element);
    case "optional":
      return hasOpenParts(node.inner);
    case "union":
      return node.variants.some((v) => hasOpenParts(v.node));
    case "alts":
      return node.alts.some(hasOpenParts);
    default:
      return false;
  }
}

/** whether a shape describes the same sort of value as a node */
function sameSort(node: SchemaNode, shape: SchemaNode): boolean {
  return sortOf(node) === sortOf(shape);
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
    case "map": {
      const s = unwrap(shape);
      if (s.kind !== "map") return node;
      const value = refineNode(node.value, s.value);
      return value === node.value ? node : { ...node, value };
    }
    case "set": {
      const s = unwrap(shape);
      if (s.kind !== "set") return node;
      const element = refineNode(node.element, s.element);
      return element === node.element ? node : { ...node, element };
    }
    case "tuple": {
      const s = unwrap(shape);
      if (s.kind !== "tuple" && s.kind !== "array") return node;
      const elements = node.elements.map((e, i) => refineNode(e, s.kind === "tuple" ? s.elements[i] : s.element));
      return elements.every((e, i) => e === node.elements[i]) ? node : { ...node, elements };
    }
    case "alts": {
      const s = unwrap(shape);
      const shapes = s.kind === "alts" ? s.alts : [s];
      const alts = node.alts.map((a) => refineNode(a, shapes.find((x) => sameSort(a, x))));
      return alts.every((a, i) => a === node.alts[i]) ? node : { ...node, alts };
    }
    case "object": {
      const s = unwrap(shape);
      const object = s.kind === "alts" ? s.alts.find((x) => x.kind === "object") : s;
      if (object?.kind !== "object") return node;
      let changed = false;
      const fields = node.fields.map((f) => {
        const refined = refineNode(f.node, object.fields.find((x) => x.name === f.name)?.node);
        if (refined === f.node) return f;
        changed = true;
        return { ...f, node: refined };
      });
      if (node.open) {
        for (const f of object.fields) {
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

/** a node split into what it holds and which missing values it admits */
function missing(node: SchemaNode): { inner?: SchemaNode; nul: boolean; undef: boolean } {
  if (node.kind === "unsupported" && node.tsType === "undefined") return { nul: false, undef: true };
  if (node.kind === "null") return { nul: true, undef: false };
  if (node.kind === "optional") {
    const m = missing(node.inner);
    return { inner: m.inner, nul: m.nul || node.absent === "null", undef: m.undef || node.absent === "undefined" };
  }
  if (node.kind !== "alts" || !node.alts.some((a) => a.kind === "null")) return { inner: node, nul: false, undef: false };
  const rest = node.alts.filter((a) => a.kind !== "null");
  return { inner: rest.length === 1 ? rest[0] : { ...node, alts: rest }, nul: true, undef: false };
}

/** one shape for two sorts of present value */
function mergeParts(a: SchemaNode, b: SchemaNode): SchemaNode | undefined {
  if (JSON.stringify(a) === JSON.stringify(b)) return a;
  if (a.kind === "alts" || b.kind === "alts") {
    let list = a.kind === "alts" ? a.alts : [a];
    for (const x of b.kind === "alts" ? b.alts : [b]) {
      const i = list.findIndex((y) => sameSort(y, x));
      list = i < 0 ? [...list, x] : list.map((y, j) => (j === i ? (mergeParts(y, x) ?? y) : y));
    }
    return altsOf(list);
  }
  if (a.kind === "object" && b.kind === "object") {
    const fields = [...a.fields];
    for (const f of b.fields) {
      const i = fields.findIndex((x) => x.name === f.name);
      if (i < 0) fields.push(f);
      else {
        const node = mergeShapes(fields[i]!.node, f.node);
        if (node) fields[i] = { name: f.name, node };
        else fields.splice(i, 1);
      }
    }
    return { kind: "object", fields, open: true };
  }
  if (a.kind === "tuple" && b.kind === "tuple" && a.elements.length === b.elements.length) {
    const elements = a.elements.map((e, i) => mergeShapes(e, b.elements[i]!));
    return elements.every((e) => e !== undefined) ? { kind: "tuple", elements } : undefined;
  }
  if (a.kind === "map" && b.kind === "map") {
    const [key, value] = [mergeShapes(a.key, b.key), mergeShapes(a.value, b.value)];
    return key && value && { kind: "map", key, value, maxLength: Math.max(a.maxLength, b.maxLength) };
  }
  if (a.kind === "set" && b.kind === "set") {
    const element = mergeShapes(a.element, b.element);
    return element && { kind: "set", element, maxLength: Math.max(a.maxLength, b.maxLength) };
  }
  if (sameSort(a, b) && (a.kind === "array" || a.kind === "tuple")) {
    const elements = [a, b].flatMap((n) => (n.kind === "tuple" ? n.elements : n.kind === "array" ? [n.element] : []));
    const element = elements.slice(1).reduce<SchemaNode | undefined>((m, e) => m && mergeShapes(m, e), elements[0]);
    const maxLength = Math.max(6, ...[a, b].map((n) => (n.kind === "array" ? n.maxLength : n.kind === "tuple" ? n.elements.length : 0)));
    return element && { kind: "array", element, maxLength };
  }
  if (a.kind === b.kind) return a.kind === "number" || a.kind === "string" || a.kind === "boolean" ? { kind: a.kind } : undefined;
  // different sorts of value: either of them
  return sameSort(a, b) ? undefined : altsOf([a, b]);
}

/** both shapes at once; undefined where they disagree */
export function mergeShapes(a: SchemaNode, b: SchemaNode): SchemaNode | undefined {
  const [x, y] = [missing(a), missing(b)];
  const inner = x.inner && y.inner ? mergeParts(x.inner, y.inner) : (x.inner ?? y.inner);
  if (!inner && x.inner) return undefined;
  const [nul, undef] = [x.nul || y.nul, x.undef || y.undef];
  if (!inner) return nul ? { kind: "null" } : { kind: "unsupported", tsType: "undefined" };
  if (undef) return { kind: "optional", inner: (nul && altsOf([inner, { kind: "null" }])) || inner, absent: "undefined" };
  return nul ? { kind: "optional", inner, absent: "null" } : inner;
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
    case "map": {
      const sizes = present.map((v) => contents("map", [v]).length);
      const maxLength = Math.max(node.maxLength, Math.min(MAX_SEED_ARRAY, Math.max(0, ...sizes)));
      const value = raiseLengths(node.value, valuesOf(contents("map", present)));
      return maxLength === node.maxLength && value === node.value ? node : { ...node, maxLength, value };
    }
    case "set": {
      const sizes = present.map((v) => contents("set", [v]).length);
      const maxLength = Math.max(node.maxLength, Math.min(MAX_SEED_ARRAY, Math.max(0, ...sizes)));
      const element = raiseLengths(node.element, contents("set", present));
      return maxLength === node.maxLength && element === node.element ? node : { ...node, maxLength, element };
    }
    case "tuple": {
      const arrays = present.filter(Array.isArray) as unknown[][];
      const elements = node.elements.map((e, i) => raiseLengths(e, arrays.filter((a) => i < a.length).map((a) => a[i])));
      return elements.every((e, i) => e === node.elements[i]) ? node : { ...node, elements };
    }
    case "alts": {
      const alts = node.alts.map((a, i) => raiseLengths(a, present.filter((v) => altIndex(node, v) === i)));
      return alts.every((a, i) => a === node.alts[i]) ? node : { ...node, alts };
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
        return { ...f, node: raised };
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
      return changed ? { ...node, variants: markOwn(variants) } : node;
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
