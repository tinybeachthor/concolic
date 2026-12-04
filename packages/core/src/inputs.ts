// Symbolic variable names are paths into the run input, created by the
// harness symbolizer (packages/frontend/src/bundle.ts):
//   arg0                   the first argument
//   arg0.user.name         an object field
//   arg0.items[2]          an array element
//   arg0.items.length      an array's length
//   arg0.note$present      whether an optional value is present
//   arg0.mode$alt          which alternative of a primitive union (index)
//   arg0$1.size            a field that differs between union variants, or a
//                          field of one of two alternatives with parts,
//                          under variant or alternative 1
//   arg0$valid, arg0$time  a Date: whether it is valid, its milliseconds
//   arg0$size              the size of a Map or Set
//   arg0$key[2]            its third key (a Set's third element)
//   arg0$val[2].qty        a field of the value a Map has under that key
//   mock.loadUser#1.tier   field of the value returned by the 2nd call of
//                          the mocked function loadUser
//   mock.loadUser$fails#1  whether that call fails (mocks made with `fails`)
// This module resolves those paths against the schema and applies solver
// models to the concrete input.
import {
  altIndex,
  DEFAULT_TIME,
  defaultValue,
  isAbsent,
  isStepped,
  isStructured,
  isUndefinedMarker,
  markerOf,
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

export type Step = { field: string } | { index: number } | { alt: number } | { entry: "key" | "val"; index: number };

export type Root = { kind: "arg"; index: number } | { kind: "mock"; name: string; call: number };

export interface VarPath {
  root: Root;
  steps: Step[];
  role: "value" | "length" | "present" | "alt" | "time" | "valid" | "size";
}

export function parseVarName(name: string): VarPath | undefined {
  const suffix = /\$(present|alt|time|valid|size)$/.exec(name);
  const rest = suffix ? name.slice(0, suffix.index) : name;
  const role = (suffix?.[1] ?? "value") as VarPath["role"];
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
  const re = /\.([^.[\]$#]+)|\[(\d+)\]|\$(\d+)|\$(key|val)\[(\d+)\]/y;
  re.lastIndex = at;
  let t: RegExpExecArray | null;
  while (re.lastIndex < rest.length && (t = re.exec(rest))) {
    if (t[1] !== undefined) steps.push({ field: t[1] });
    else if (t[2] !== undefined) steps.push({ index: Number(t[2]) });
    else if (t[3] !== undefined) steps.push({ alt: Number(t[3]) });
    else steps.push({ entry: t[4] as "key" | "val", index: Number(t[5]) });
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

/**
 * The node a field, index or length step applies to: past optional wrappers
 * and, where a union has one alternative with parts, into that one. With a
 * `value`, only if the value is that alternative.
 */
function parts(node: SchemaNode, ...value: [unknown?]): SchemaNode | undefined {
  const n = unwrap(node);
  if (n.kind !== "alts") return n;
  const k = isStepped(n) ? -1 : n.alts.findIndex(isStructured);
  if (k < 0 || (value.length && altIndex(n, value[0]) !== k)) return undefined;
  return n.alts[k];
}

function fieldNode(node: SchemaNode, name: string): SchemaNode | undefined {
  const n = parts(node);
  if (n?.kind === "object") return n.fields.find((f) => f.name === name)?.node;
  if (n?.kind === "union") {
    for (const v of n.variants) {
      const f = v.node.fields.find((x) => x.name === name);
      // one that differs between variants is only reached through its variant
      if (f) return f.own === undefined ? f.node : undefined;
    }
  }
  return undefined;
}

function elementNode(node: SchemaNode, index: number): SchemaNode | undefined {
  const n = parts(node);
  return n?.kind === "array" ? n.element : n?.kind === "tuple" ? n.elements[index] : undefined;
}

/** the node of a Map's key or value, or of a Set's element */
function entryNode(node: SchemaNode, entry: "key" | "val"): SchemaNode | undefined {
  const n = parts(node);
  if (n?.kind === "set") return entry === "key" ? n.element : undefined;
  return n?.kind === "map" ? (entry === "key" ? n.key : n.value) : undefined;
}

/** the Date, past optional wrappers and unions */
function dateNode(node: SchemaNode): SchemaNode | undefined {
  const n = unwrap(node);
  return n.kind === "date" ? n : n.kind === "alts" ? n.alts.find((a) => a.kind === "date") : undefined;
}

/** the node a `$k` step leads to */
function altNode(node: SchemaNode, k: number): SchemaNode | undefined {
  const n = unwrap(node);
  return n.kind === "union" ? n.variants[k]?.node : n.kind === "alts" ? n.alts[k] : undefined;
}

/** whether `value` is the alternative a `$k` step names */
function isAlt(node: SchemaNode, k: number, value: unknown): boolean {
  const n = unwrap(node);
  if (n.kind === "alts") return altIndex(n, value) === k;
  if (n.kind !== "union" || value === null || typeof value !== "object") return false;
  return (value as Record<string, unknown>)[n.discriminant] === n.variants[k]?.tag;
}

function walk(node: SchemaNode | undefined, steps: Step[]): SchemaNode | undefined {
  for (const s of steps) {
    if (!node) return undefined;
    node =
      "field" in s ? fieldNode(node, s.field)
      : "entry" in s ? entryNode(node, s.entry)
      : "index" in s ? elementNode(node, s.index)
      : altNode(node, s.alt);
  }
  return node;
}

/** the variable of a path goes through a union whose alternatives name it differently */
export function isAmbiguousPath(schema: TargetSchema, name: string): boolean {
  const path = parseVarName(name);
  if (!path) return false;
  let node = rootNode(schema, path.root);
  for (const s of path.steps) {
    if (!node) return false;
    const n = unwrap(node);
    if ("field" in s && n.kind === "union" && n.variants.some((v) => v.node.fields.some((f) => f.name === s.field && f.own !== undefined))) return true;
    if (!("alt" in s) && n.kind === "alts" && isStepped(n)) return true;
    node = walk(node, [s]);
  }
  return false;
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
      const base = walk(root, steps.slice(0, -1));
      const n = base && parts(base);
      if (n?.kind === "array") {
        path.role = "length";
        path.steps = steps.slice(0, -1);
        return { node: n, path };
      }
    }
  }
  const node = walk(root, steps);
  if (!node) return undefined;
  if (path.role === "time" || path.role === "valid") {
    const date = dateNode(node);
    return date && { node: date, path };
  }
  if (path.role === "size") {
    const collection = parts(node);
    return collection?.kind === "map" || collection?.kind === "set" ? { node: collection, path } : undefined;
  }
  return { node: path.role === "present" ? node : unwrap(node), path };
}

// ---- applying models --------------------------------------------------------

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
      if (isAbsent(node, cur)) {
        if (!create) return undefined;
        cur = defaultValue(node.inner);
        holder[key] = cur;
      }
      node = node.inner;
    }
    if ("alt" in s) {
      // the same value, seen as one of its alternatives
      if (!isAlt(node, s.alt, cur)) return undefined;
      node = altNode(node, s.alt);
    } else if ("entry" in s) {
      const set = markerOf(cur) === "$set";
      const items = (cur as { $map?: unknown[][]; $set?: unknown[] } | undefined)?.[set ? "$set" : "$map"];
      if (!items || s.index >= items.length || !parts(node, cur) || (set && s.entry === "val")) return undefined;
      node = entryNode(node, s.entry);
      holder = (set ? items : items[s.index]!) as unknown as Record<number, unknown>;
      key = set ? s.index : s.entry === "key" ? 0 : 1;
    } else if ("field" in s) {
      if (cur === null || typeof cur !== "object" || !parts(node, cur)) return undefined;
      node = fieldNode(node, s.field);
      holder = cur as Record<string, unknown>;
      key = s.field;
    } else {
      if (!Array.isArray(cur) || s.index >= cur.length || !parts(node, cur)) return undefined;
      node = elementNode(node, s.index);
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

/** a key that differs from those in `taken`, or undefined if the type has none */
export function freshKey(node: SchemaNode, taken: Set<unknown>): unknown {
  if (node.kind === "alts") {
    for (const a of node.alts) {
      const key = freshKey(a, taken);
      if (key !== undefined) return key;
    }
    return undefined;
  }
  if (node.kind === "boolean") return [false, true].find((b) => !taken.has(b));
  if (node.kind !== "number" && node.kind !== "string") return defaultValue(node);
  if (node.literals) return (node.literals as unknown[]).find((l) => !taken.has(l));
  const first = node.example ?? (node.kind === "number" ? 0 : "");
  if (!taken.has(first)) return first;
  for (let i = 1; i <= taken.size + 1; i++) {
    const next = node.kind === "number" ? i : "a".repeat(i);
    if (!taken.has(next)) return next;
  }
  return undefined;
}

/** the entries of a Map or elements of a Set, without those that repeat a key */
function distinctItems(items: unknown[], entries: boolean): unknown[] {
  const seen = new Set<unknown>();
  return items.filter((item) => {
    const key = entries ? (item as unknown[])[0] : item;
    // objects are distinct values, whatever they hold
    if (key !== null && typeof key === "object") return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** applies distinctItems to every Map and Set inside `v`, in place */
function dropRepeatedKeys(v: unknown): void {
  if (v === null || typeof v !== "object") return;
  const o = v as { $map?: unknown[]; $set?: unknown[] };
  const marker = markerOf(v);
  if (marker === "$map") o.$map = distinctItems(o.$map!, true);
  if (marker === "$set") o.$set = distinctItems(o.$set!, false);
  for (const x of Object.values(v)) dropRepeatedKeys(x);
}

function setUnionTag(obj: unknown, node: SchemaNode, field: string, value: ModelValue): unknown {
  const u = parts(node, obj);
  if (u?.kind !== "union" || u.discriminant !== field) return undefined;
  const variant = u.variants.find((v) => v.tag === value);
  if (!variant) return undefined;
  const fresh = defaultValue(variant.node) as Record<string, unknown>;
  const old = obj !== null && typeof obj === "object" ? (obj as Record<string, unknown>) : {};
  // fields typed differently per variant start from the new variant's default
  for (const f of variant.node.fields) if (f.name in old && f.name !== field && f.own === undefined) fresh[f.name] = old[f.name];
  fresh[field] = value;
  return fresh;
}

/** 0: structure (presence, length, size, union tag), 1: leaf value, 2: unknown */
function applyOrder(schema: TargetSchema, name: string): number {
  const r = nodeForVar(schema, name);
  if (!r) return 2;
  if (r.path.role !== "value" && r.path.role !== "time") return 0;
  const last = r.path.steps[r.path.steps.length - 1];
  if (last && "field" in last) {
    const parent = walk(rootNode(schema, r.path.root), r.path.steps.slice(0, -1));
    const u = parent && parts(parent);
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
      if (e.value === true && isAbsent(loc.node, cur)) loc.holder[loc.key] = presentValue(loc.node.inner);
      if (e.value === false) loc.holder[loc.key] = loc.node.absent === "null" ? null : UNDEFINED;
      continue;
    }
    if (path.role === "alt") {
      // switch the value to another alternative (a truthy value of that type)
      const loc = locate(out, schema, path, path.steps, true);
      if (!loc) continue;
      const u = unwrap(loc.node);
      const cur = loc.holder[loc.key];
      if (u.kind !== "alts" || (loc.node.kind === "optional" && isAbsent(loc.node, cur))) continue;
      const k = Number(e.value);
      if (u.alts[k] && altIndex(u, cur) !== k) loc.holder[loc.key] = presentValue(u.alts[k]);
      continue;
    }
    if (path.role === "length") {
      const loc = locate(out, schema, path, path.steps, true);
      if (!loc) continue;
      const arrNode = parts(loc.node, loc.holder[loc.key]);
      if (arrNode?.kind !== "array") continue;
      const arr = Array.isArray(loc.holder[loc.key]) ? (loc.holder[loc.key] as unknown[]) : [];
      const n = Math.max(arrNode.minLength ?? 0, Math.min(Number(e.value), arrNode.maxLength));
      while (arr.length < n) arr.push(defaultValue(arrNode.element));
      arr.length = n;
      loc.holder[loc.key] = arr;
      continue;
    }
    if (path.role === "valid" || path.role === "time") {
      const loc = locate(out, schema, path, path.steps, path.role === "valid");
      const cur = loc && loc.holder[loc.key];
      if (!loc || markerOf(cur) !== "$date") continue;
      const time = (cur as { $date: number | null }).$date;
      if (path.role === "valid") loc.holder[loc.key] = { $date: e.value === true ? (time ?? DEFAULT_TIME) : null };
      else if (time !== null) loc.holder[loc.key] = { $date: Math.max(-8.64e15, Math.min(8.64e15, Math.trunc(Number(e.value)))) };
      continue;
    }
    if (path.role === "size") {
      const loc = locate(out, schema, path, path.steps, true);
      if (!loc) continue;
      const cur = loc.holder[loc.key];
      const node = parts(loc.node, cur);
      if (node?.kind !== "map" && node?.kind !== "set") continue;
      const marker = node.kind === "map" ? "$map" : "$set";
      const items = markerOf(cur) === marker ? [...(cur as Record<string, unknown[]>)[marker]!] : [];
      const n = Math.max(0, Math.min(Number(e.value), node.maxLength));
      const keys = new Set(items.map((x) => (node.kind === "map" ? (x as unknown[])[0] : x)));
      while (items.length < n) {
        const key = freshKey(node.kind === "map" ? node.key : node.element, keys);
        if (key === undefined) break;
        keys.add(key);
        items.push(node.kind === "map" ? [key, defaultValue(node.value)] : key);
      }
      items.length = Math.min(items.length, n);
      loc.holder[loc.key] = { [marker]: items };
      continue;
    }
    // values: never create structure here
    const last = path.steps[path.steps.length - 1];
    if (last && "field" in last) {
      const loc = locate(out, schema, path, path.steps.slice(0, -1), false);
      if (!loc) continue;
      const obj = loc.holder[loc.key];
      if (loc.node.kind === "optional" && isAbsent(loc.node, obj)) continue;
      const retagged = setUnionTag(obj, loc.node, last.field, e.value);
      if (retagged !== undefined) {
        loc.holder[loc.key] = retagged;
        continue;
      }
      if (obj === null || typeof obj !== "object") continue;
      const fnode = fieldNode(loc.node, last.field);
      if (!fnode) continue;
      // fields of a different union variant than the current one are dropped
      const u = parts(loc.node, obj);
      if (!u) continue;
      if (u.kind === "union") {
        const tag = (obj as Record<string, unknown>)[u.discriminant];
        const variant = u.variants.find((v) => v.tag === tag);
        if (!variant?.node.fields.some((f) => f.name === last.field)) continue;
      }
      const target = obj as Record<string, unknown>;
      if (fnode.kind === "optional" && isAbsent(fnode, target[last.field])) continue;
      if (!sameAlt(fnode, target[last.field], e.value)) continue;
      target[last.field] = e.value;
      continue;
    }
    const loc = locate(out, schema, path, path.steps, false);
    if (!loc) continue;
    if (loc.node.kind === "optional" && isAbsent(loc.node, loc.holder[loc.key])) continue;
    if (!sameAlt(loc.node, loc.holder[loc.key], e.value)) continue;
    loc.holder[loc.key] = e.value;
  }
  // a model that made two keys equal would lose an entry: lose it here
  dropRepeatedKeys(out.args);
  dropRepeatedKeys(out.mocks);
  return out;
}

/** for a primitive union: a model value only applies to the alternative the value has */
function sameAlt(node: SchemaNode, cur: unknown, value: ModelValue): boolean {
  const u = unwrap(node);
  if (u.kind !== "alts") return true;
  return u.alts[altIndex(u, cur)]?.kind === typeof value;
}

/** whether a variable decides if a mocked call fails or which waiting thing goes first */
export function isScheduleVar(name: string): boolean {
  return /^mock\.(\$order|[\w$]+\$fails)#\d+$/.test(name);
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
  // `$k` steps say which alternative a path goes through: not part of the source
  name = name
    .replace(/\$\d+/g, "")
    .replace(/\$size$/, ".size")
    .replace(/\$time$/, ".getTime()")
    .replace(/\$valid$/, ".isValid")
    .replace(/\$key\[(\d+)\]/g, ".key[$1]")
    .replace(/\$val\[(\d+)\]/g, ".value[$1]");
  if (p.root.kind === "mock") {
    return name.replace(/^mock\.([\w$]+)#(\d+)/, (_m, n: string, k: string) => {
      if (n === "env") {
        const key = envKeys?.[Number(k)];
        return typeof key === "string" ? `process.env.${key}` : `process.env[#${k}]`;
      }
      if (n === "$order") return `completion order, choice #${k}`;
      if (n.endsWith("$fails")) return `${n.slice(0, -"$fails".length)}() fails #${k}`;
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
  if (r.path.role === "present") return !isAbsent(r.node, v);
  if (r.path.role === "valid" || r.path.role === "time") {
    const time = markerOf(v) === "$date" ? (v as { $date: number | null }).$date : undefined;
    return time === undefined ? undefined : r.path.role === "valid" ? time !== null : (time ?? undefined);
  }
  if (r.path.role === "size") {
    const marker = markerOf(v);
    return marker === "$map" || marker === "$set" ? (v as Record<string, unknown[]>)[marker]!.length : undefined;
  }
  if (r.path.role === "length") return Array.isArray(v) ? v.length : 0;
  if (r.path.role === "alt") {
    const k = r.node.kind === "alts" ? altIndex(r.node, v) : -1;
    return k < 0 ? undefined : k;
  }
  return typeof v === "number" || typeof v === "string" || typeof v === "boolean" ? v : undefined;
}

/** Variables that shape the input (array lengths, presence, union tags). */
export function isStructuralVar(schema: TargetSchema, name: string): boolean {
  return applyOrder(schema, name) === 0;
}
