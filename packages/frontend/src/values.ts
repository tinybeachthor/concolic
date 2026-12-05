// How concrete input values relate to schema nodes. The controller and the two
// harnesses (engine and V8 replay) bundle this same file, so they agree on
// what a value is; it must stay free of dependencies.
import type { ObjectSchema, SchemaNode } from "./schema.ts";

/** JSON stand-in for `undefined` inside run inputs */
export const UNDEFINED = { $undefined: true } as const;

export function isUndefinedMarker(v: unknown): boolean {
  return v !== null && typeof v === "object" && (v as { $undefined?: unknown }).$undefined === true;
}

/**
 * JSON forms of the values JSON lacks, inside run inputs:
 * { $date: milliseconds, or null for an Invalid Date },
 * { $map: [[key, value], ...] } and { $set: [element, ...] }.
 */
export type Marker = "$date" | "$map" | "$set";

/** which marker `v` is, if any */
export function markerOf(v: unknown): Marker | undefined {
  if (v === null || typeof v !== "object") return undefined;
  const keys = Object.keys(v);
  const key = keys[0];
  const x = (v as Record<string, unknown>)[key ?? ""];
  if (keys.length !== 1) return undefined;
  if (key === "$date") return x === null || typeof x === "number" ? key : undefined;
  return (key === "$map" || key === "$set") && Array.isArray(x) ? key : undefined;
}

/** the time inputs start from: the engine's virtual clock */
export const DEFAULT_TIME = Date.UTC(2026, 0, 1);

type Alternatives = { alts: SchemaNode[] };

/** a value with parts of its own, which variable paths go into */
export function isStructured(node: SchemaNode): boolean {
  const kind = node.kind;
  return kind === "object" || kind === "array" || kind === "tuple" || kind === "union" || kind === "map" || kind === "set";
}

/**
 * Whether the variables inside an alternative carry its index (arg0$1.id):
 * only when two alternatives have parts, since their names could then clash.
 */
export function isStepped(node: Alternatives): boolean {
  return node.alts.filter(isStructured).length > 1;
}

/** whether `null` is one of the node's values */
export function admitsNull(node: SchemaNode): boolean {
  return node.kind === "null" || (node.kind === "alts" && node.alts.some(admitsNull));
}

/** whether `v` is the missing value of an optional node */
export function isAbsent(node: SchemaNode, v: unknown): boolean {
  if (v === undefined || isUndefinedMarker(v)) return true;
  return v === null && !(node.kind === "optional" && admitsNull(node.inner));
}

/** an object in the input that stands for a plain object */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !isUndefinedMarker(v) && !markerOf(v);
}

/** whether `v` looks like a value of `node` (parts are not looked into) */
function looksLike(node: SchemaNode, v: unknown): boolean {
  switch (node.kind) {
    case "number":
    case "string":
      return typeof v === node.kind && (!node.literals || (node.literals as unknown[]).includes(v));
    case "boolean":
      return typeof v === "boolean";
    case "null":
      return v === null;
    case "object":
    case "union":
      return isPlainObject(v);
    case "array":
    case "tuple":
      return Array.isArray(v);
    case "date":
    case "map":
    case "set":
      return markerOf(v) === `$${node.kind}`;
    case "alts":
      return node.alts.some((a) => looksLike(a, v));
    default:
      return true;
  }
}

/** the fields a value must have to be this object: those its default value has */
export function requiredFields(node: ObjectSchema): ObjectSchema["fields"] {
  return node.open ? [] : node.fields.filter((f) => f.node.kind !== "optional" && f.node.kind !== "unsupported");
}

/** how specifically `v` is this object or union (-1: it is not) */
function objectScore(node: SchemaNode, v: Record<string, unknown>): number {
  if (node.kind === "union") return node.variants.some((x) => x.tag === v[node.discriminant]) ? 1 : -1;
  if (node.kind !== "object") return -1;
  const required = requiredFields(node);
  const fits = required.every((f) => f.name in v && v[f.name] !== undefined && !isUndefinedMarker(v[f.name]) && looksLike(f.node, v[f.name]));
  return fits ? required.length : -1;
}

/**
 * The index of the alternative `v` belongs to, or -1. Among objects it is the
 * one that requires most of the fields `v` has.
 */
export function altIndex(node: Alternatives, v: unknown): number {
  if (!isPlainObject(v)) return node.alts.findIndex((a) => looksLike(a, v));
  let best = -1;
  let score = -1;
  node.alts.forEach((a, i) => {
    const s = objectScore(a, v);
    if (s > score) [best, score] = [i, s];
  });
  return best;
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
    case "null":
      return null;
    case "object":
      return node.open ? {} : Object.fromEntries(node.fields.map((f) => [f.name, defaultValue(f.node)]));
    case "array":
      return Array.from({ length: node.minLength ?? 0 }, () => defaultValue(node.element));
    case "tuple":
      return node.elements.map(defaultValue);
    case "date":
      return { $date: DEFAULT_TIME };
    case "map":
      return { $map: [] };
    case "set":
      return { $set: [] };
    case "union":
      return defaultValue(node.variants[0]!.node);
    case "alts":
      return defaultValue(node.alts[0]!);
    case "optional":
      return node.absent === "null" ? null : UNDEFINED;
    case "unsupported":
      return UNDEFINED;
    default:
      // a callback: calls are answered by its mock
      return UNDEFINED;
  }
}
