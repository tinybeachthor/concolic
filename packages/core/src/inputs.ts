// Symbolic variable names are paths into the run input, created by the
// harness symbolizer (packages/frontend/src/bundle.ts):
//   arg0                   the first argument
//   arg0.user.name         an object field
//   arg0.items[2]          an array element
//   arg0.items.length      an array's length
//   arg0.note$present      whether an optional value is present
//   arg0.mode$alt          which alternative of a primitive union (index)
//   mock.loadUser#1.tier   field of the value returned by the 2nd call of
//                          the mocked function loadUser
// This module resolves those paths against the schema and applies solver
// models to the concrete input.
import {
  altIndex,
  defaultValue,
  isUndefinedMarker,
  UNDEFINED,
  type SchemaNode,
  type TargetSchema,
} from "../../frontend/src/index.ts";
import type { ModelValue } from "./solver.ts";

/** Concrete input of one run: arguments plus return values of mocked calls. */
export interface RunInput {
  args: unknown[];
  /** per mocked function name, the value returned by call k */
  mocks: Record<string, unknown[]>;
}

export type Step = { field: string } | { index: number };

export type Root = { kind: "arg"; index: number } | { kind: "mock"; name: string; call: number };

export interface VarPath {
  root: Root;
  steps: Step[];
  role: "value" | "length" | "present" | "alt";
}

export function parseVarName(name: string): VarPath | undefined {
  let rest = name;
  let role: VarPath["role"] = "value";
  if (rest.endsWith("$present")) {
    role = "present";
    rest = rest.slice(0, -"$present".length);
  } else if (rest.endsWith("$alt")) {
    role = "alt";
    rest = rest.slice(0, -"$alt".length);
  }
  let root: Root;
  let at: number;
  const a = /^arg(\d+)/.exec(rest);
  const m = /^mock\.([A-Za-z_$][\w$]*)#(\d+)/.exec(rest);
  if (a) {
    root = { kind: "arg", index: Number(a[1]) };
    at = a[0].length;
  } else if (m) {
    root = { kind: "mock", name: m[1]!, call: Number(m[2]) };
    at = m[0].length;
  } else return undefined;
  const steps: Step[] = [];
  const re = /\.([^.[\]$#]+)|\[(\d+)\]/y;
  re.lastIndex = at;
  let t: RegExpExecArray | null;
  while (re.lastIndex < rest.length && (t = re.exec(rest))) {
    steps.push(t[1] !== undefined ? { field: t[1] } : { index: Number(t[2]) });
  }
  if (re.lastIndex !== rest.length && rest.length !== at) return undefined;
  return { root, steps, role };
}

function rootNode(schema: TargetSchema, root: Root): SchemaNode | undefined {
  if (root.kind === "arg") return schema.params[root.index]?.node;
  return schema.mocks?.find((m) => m.exportName === root.name)?.returns;
}

/** strips optional wrappers */
function unwrap(node: SchemaNode): SchemaNode {
  return node.kind === "optional" ? unwrap(node.inner) : node;
}

function fieldNode(node: SchemaNode, name: string): SchemaNode | undefined {
  const n = unwrap(node);
  if (n.kind === "object") return n.fields.find((f) => f.name === name)?.node;
  if (n.kind === "union") {
    for (const v of n.variants) {
      const f = v.node.fields.find((x) => x.name === name);
      if (f) return f.node;
    }
  }
  return undefined;
}

function elementNode(node: SchemaNode): SchemaNode | undefined {
  const n = unwrap(node);
  return n.kind === "array" ? n.element : undefined;
}

function walk(node: SchemaNode | undefined, steps: Step[]): SchemaNode | undefined {
  for (const s of steps) {
    if (!node) return undefined;
    node = "field" in s ? fieldNode(node, s.field) : elementNode(node);
  }
  return node;
}

/**
 * Schema node a variable refers to: the leaf for values, the array for
 * lengths, the optional for presence.
 */
export function nodeForVar(schema: TargetSchema, name: string): { node: SchemaNode; path: VarPath } | undefined {
  const path = parseVarName(name);
  if (!path) return undefined;
  const root = rootNode(schema, path.root);
  const steps = [...path.steps];
  // ".length" on an array is the length variable, not a field
  if (path.role === "value" && steps.length) {
    const last = steps[steps.length - 1]!;
    if ("field" in last && last.field === "length") {
      const n = walk(root, steps.slice(0, -1));
      if (n && unwrap(n).kind === "array") {
        path.role = "length";
        path.steps = steps.slice(0, -1);
        return { node: unwrap(n), path };
      }
    }
  }
  const node = walk(root, steps);
  if (!node) return undefined;
  return { node: path.role === "present" ? node : unwrap(node), path };
}

// ---- applying models --------------------------------------------------------

function isAbsent(v: unknown): boolean {
  return v === null || v === undefined || isUndefinedMarker(v);
}

type Slot = { holder: Record<string | number, unknown>; key: string | number; node: SchemaNode };

/** holder/key of a path's root; mock call lists are padded with defaults */
function rootSlot(input: RunInput, schema: TargetSchema, root: Root): Slot | undefined {
  const node = rootNode(schema, root);
  if (!node) return undefined;
  if (root.kind === "arg") return { holder: input.args as unknown as Record<number, unknown>, key: root.index, node };
  const calls = (input.mocks[root.name] ??= []);
  while (calls.length <= root.call) calls.push(defaultValue(node));
  return { holder: calls as unknown as Record<number, unknown>, key: root.call, node };
}

/**
 * Walks to the container of the last step. With `create`, absent optionals
 * on the way are filled with defaults; otherwise a missing container aborts.
 */
function locate(input: RunInput, schema: TargetSchema, path: VarPath, steps: Step[], create: boolean): Slot | undefined {
  const r = rootSlot(input, schema, path.root);
  if (!r) return undefined;
  let { holder, key } = r;
  let node: SchemaNode | undefined = r.node;
  for (const s of steps) {
    if (!node) return undefined;
    let cur = holder[key];
    if (node.kind === "optional") {
      if (isAbsent(cur)) {
        if (!create) return undefined;
        cur = defaultValue(node.inner);
        holder[key] = cur;
      }
      node = node.inner;
    }
    if ("field" in s) {
      if (cur === null || typeof cur !== "object") return undefined;
      node = fieldNode(node, s.field);
      holder = cur as Record<string, unknown>;
      key = s.field;
    } else {
      if (!Array.isArray(cur) || s.index >= cur.length) return undefined;
      node = elementNode(node);
      holder = cur as unknown as Record<number, unknown>;
      key = s.index;
    }
  }
  return node ? { holder, key, node } : undefined;
}

/**
 * Value for an optional that the model just made present. A branch on an
 * absent value is modeled as "is present", which is also what `if (x)`
 * records, so the new value is truthy where the type allows it.
 */
export function presentValue(node: SchemaNode): unknown {
  switch (node.kind) {
    case "boolean":
      return true;
    case "number":
      return node.example ?? node.literals?.find((l) => l !== 0) ?? node.literals?.[0] ?? 1;
    case "string":
      return node.example ?? node.literals?.find((l) => l !== "") ?? node.literals?.[0] ?? "a";
    case "alts":
      return presentValue(node.alts[0]!);
    default:
      return defaultValue(node);
  }
}

function setUnionTag(obj: unknown, node: SchemaNode, field: string, value: ModelValue): unknown {
  const u = unwrap(node);
  if (u.kind !== "union" || u.discriminant !== field) return undefined;
  const variant = u.variants.find((v) => v.tag === value);
  if (!variant) return undefined;
  const fresh = defaultValue(variant.node) as Record<string, unknown>;
  const old = obj !== null && typeof obj === "object" ? (obj as Record<string, unknown>) : {};
  for (const f of variant.node.fields) if (f.name in old && f.name !== field) fresh[f.name] = old[f.name];
  fresh[field] = value;
  return fresh;
}

/** 0: structure (presence, length, union tag), 1: leaf value, 2: unknown */
function applyOrder(schema: TargetSchema, name: string): number {
  const r = nodeForVar(schema, name);
  if (!r) return 2;
  if (r.path.role !== "value") return 0;
  const last = r.path.steps[r.path.steps.length - 1];
  if (last && "field" in last) {
    const parent = walk(rootNode(schema, r.path.root), r.path.steps.slice(0, -1));
    const u = parent && unwrap(parent);
    if (u?.kind === "union" && u.discriminant === last.field) return 0;
  }
  return 1;
}

/**
 * Returns a copy of `input` with the model applied. Structure (presence,
 * lengths, union variants) is applied before leaf values so a leaf never
 * recreates structure the model removed.
 */
export function applyModel(input: RunInput, schema: TargetSchema, model: Map<string, ModelValue>): RunInput {
  const out = structuredClone(input);
  const entries = [...model].map(([name, value]) => ({ name, value, order: applyOrder(schema, name) }));
  const depth = (n: string) => n.split(/[.[]/).length;
  entries.sort((a, b) => a.order - b.order || depth(a.name) - depth(b.name));

  for (const e of entries) {
    const r = nodeForVar(schema, e.name);
    if (!r) continue;
    const { path } = r;
    if (path.role === "present") {
      const loc = locate(out, schema, path, path.steps, true);
      if (!loc || loc.node.kind !== "optional") continue;
      const cur = loc.holder[loc.key];
      if (e.value === true && isAbsent(cur)) loc.holder[loc.key] = presentValue(loc.node.inner);
      if (e.value === false) loc.holder[loc.key] = loc.node.absent === "null" ? null : UNDEFINED;
      continue;
    }
    if (path.role === "alt") {
      // switch the value to another alternative (a truthy value of that type)
      const loc = locate(out, schema, path, path.steps, true);
      if (!loc) continue;
      const u = unwrap(loc.node);
      const cur = loc.holder[loc.key];
      if (u.kind !== "alts" || (loc.node.kind === "optional" && isAbsent(cur))) continue;
      const k = Number(e.value);
      if (u.alts[k] && altIndex(u, cur) !== k) loc.holder[loc.key] = presentValue(u.alts[k]);
      continue;
    }
    if (path.role === "length") {
      const loc = locate(out, schema, path, path.steps, true);
      if (!loc) continue;
      const arrNode = unwrap(loc.node);
      if (arrNode.kind !== "array") continue;
      const arr = Array.isArray(loc.holder[loc.key]) ? (loc.holder[loc.key] as unknown[]) : [];
      const n = Math.max(0, Math.min(Number(e.value), arrNode.maxLength));
      while (arr.length < n) arr.push(defaultValue(arrNode.element));
      arr.length = n;
      loc.holder[loc.key] = arr;
      continue;
    }
    // values: never create structure here
    const last = path.steps[path.steps.length - 1];
    if (last && "field" in last) {
      const loc = locate(out, schema, path, path.steps.slice(0, -1), false);
      if (!loc) continue;
      const obj = loc.holder[loc.key];
      if (loc.node.kind === "optional" && isAbsent(obj)) continue;
      const retagged = setUnionTag(obj, loc.node, last.field, e.value);
      if (retagged !== undefined) {
        loc.holder[loc.key] = retagged;
        continue;
      }
      if (obj === null || typeof obj !== "object") continue;
      const fnode = fieldNode(loc.node, last.field);
      if (!fnode) continue;
      // fields of a different union variant than the current one are dropped
      const u = unwrap(loc.node);
      if (u.kind === "union") {
        const tag = (obj as Record<string, unknown>)[u.discriminant];
        const variant = u.variants.find((v) => v.tag === tag);
        if (!variant?.node.fields.some((f) => f.name === last.field)) continue;
      }
      const target = obj as Record<string, unknown>;
      if (fnode.kind === "optional" && isAbsent(target[last.field])) continue;
      if (!sameAlt(fnode, target[last.field], e.value)) continue;
      target[last.field] = e.value;
      continue;
    }
    const loc = locate(out, schema, path, path.steps, false);
    if (!loc) continue;
    if (loc.node.kind === "optional" && isAbsent(loc.holder[loc.key])) continue;
    if (!sameAlt(loc.node, loc.holder[loc.key], e.value)) continue;
    loc.holder[loc.key] = e.value;
  }
  return out;
}

/** for a primitive union: a model value only applies to the alternative the value has */
function sameAlt(node: SchemaNode, cur: unknown, value: ModelValue): boolean {
  const u = unwrap(node);
  if (u.kind !== "alts") return true;
  return u.alts[altIndex(u, cur)]?.kind === typeof value;
}

/** how the Node shims' symbolic sources read in reports */
const BUILTIN_DISPLAY: Record<string, string> = { fs_read: "fs.readFile", fs_exists: "fs.existsSync", env: "process.env" };

/**
 * Display name of a variable: argN replaced by the parameter name. With
 * `envKeys` (from the run's notes), env reads show their key.
 */
export function displayName(schema: TargetSchema, name: string, envKeys?: unknown[]): string {
  const p = parseVarName(name);
  if (!p) return name;
  if (p.root.kind === "mock") {
    return name.replace(/^mock\.([\w$]+)#(\d+)/, (_m, n: string, k: string) => {
      if (n === "env") {
        const key = envKeys?.[Number(k)];
        return typeof key === "string" ? `process.env.${key}` : `process.env[#${k}]`;
      }
      return `${BUILTIN_DISPLAY[n] ?? n}()#${k}`;
    });
  }
  const param = schema.params[p.root.index];
  return param ? name.replace(/^arg\d+/, param.name) : name;
}

/**
 * The value variable `name` has in `input` (what the harness would give it),
 * or undefined if the input has no such slot.
 */
export function valueOfVar(input: RunInput, schema: TargetSchema, name: string): ModelValue | undefined {
  const r = nodeForVar(schema, name);
  if (!r) return undefined;
  const probe = structuredClone(input);
  const loc = locate(probe, schema, r.path, r.path.steps, false);
  if (!loc) return undefined;
  const v = loc.holder[loc.key];
  if (r.path.role === "present") return !isAbsent(v);
  if (r.path.role === "length") return Array.isArray(v) ? v.length : 0;
  if (r.path.role === "alt") return r.node.kind === "alts" && !isAbsent(v) ? altIndex(r.node, v) : undefined;
  return typeof v === "number" || typeof v === "string" || typeof v === "boolean" ? v : undefined;
}

/** Variables that shape the input (array lengths, presence, union tags). */
export function isStructuralVar(schema: TargetSchema, name: string): boolean {
  return applyOrder(schema, name) === 0;
}
