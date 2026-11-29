// Random changes to an input that stay inside its schema: strings gain and
// lose the program's own constants, numbers and dates move to boundaries,
// structure (lengths, sizes, presence, union variants) changes. Runs of mutated inputs reach
// code that no branch condition leads to: behind lost symbolic data, or behind
// branches on values the program derived from the input. Seeded, so the same
// calls give the same inputs.
import {
  altIndex,
  DEFAULT_TIME,
  defaultValue,
  isAbsent,
  isStepped,
  markerOf,
  UNDEFINED,
  type SchemaNode,
  type TargetSchema,
} from "../../frontend/src/index.ts";
import { freshKey, parseVarName, presentValue, type RunInput } from "./inputs.ts";

export interface Dictionary {
  strings: string[];
  numbers: number[];
}

export interface MutateContext {
  schema: TargetSchema;
  /** constants close to what the seed ran into, preferred */
  near: Dictionary;
  /** every constant of the program */
  all: Dictionary;
  /** inputs to splice strings from */
  others: readonly RunInput[];
  /**
   * variables that keep their value (those assumptions speak about), and with
   * them the structure holding them
   */
  frozen: ReadonlySet<string>;
  rng: Rng;
}

export type Rng = () => number;

/** mulberry32: small, fast, and the same everywhere */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** strings grow no longer than this by mutation */
const MAX_STRING = 256;
/** the range the solver keeps numbers in */
const MAX_NUMBER = 2 ** 31;
const BOUNDARIES = [0, 1, -1, 2, 10, 100, 127, 128, 255, 256, 65535, 65536, MAX_NUMBER - 1, -MAX_NUMBER];
/** the farthest a Date can be from 1970, in milliseconds */
const MAX_TIME = 8.64e15;
/** a millisecond to a leap year, for moving a date */
const TIME_STEPS = [1, 1000, 60_000, 3_600_000, 86_400_000, 31 * 86_400_000, 366 * 86_400_000];
/** dates where code tends to differ: the epoch, the 32-bit overflow, the ends */
const TIMES = [0, -1, DEFAULT_TIME, Date.UTC(2000, 1, 29), Date.UTC(1999, 11, 31, 23, 59, 59, 999), 2 ** 31 * 1000, MAX_TIME, -MAX_TIME];

const int = (rng: Rng, n: number) => Math.floor(rng() * n);
const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[int(rng, xs.length)]!;
/** mostly a constant from nearby */
function token<T>(rng: Rng, near: readonly T[], all: readonly T[]): T | undefined {
  const from = near.length && (!all.length || rng() < 0.75) ? near : all;
  return from.length ? pick(rng, from) : undefined;
}

type Holder = Record<string | number, unknown>;

/** one place of an input that can change */
interface Slot {
  /** the variable that would carry it (see inputs.ts) */
  name: string;
  change: () => void;
}


function mutateString(s: string, name: string, ctx: MutateContext): string {
  const { rng } = ctx;
  const word = () => token(rng, ctx.near.strings, ctx.all.strings) ?? String.fromCharCode(32 + int(rng, 95));
  const at = int(rng, s.length + 1);
  const span = 1 + int(rng, Math.max(1, Math.min(8, s.length)));
  let out: string;
  switch (int(rng, 14)) {
    case 0:
    case 1:
    case 2:
    case 3:
      out = s.slice(0, at) + word() + s.slice(at);
      break;
    case 4:
    case 5:
    case 6: {
      const w = word();
      out = s.slice(0, at) + w + s.slice(at + w.length);
      break;
    }
    case 7:
    case 8:
      out = s.slice(0, at) + s.slice(at + span);
      break;
    case 9:
      out = s.slice(0, at) + s.slice(at, at + span) + s.slice(at);
      break;
    case 10:
      out = s.slice(0, at) + String.fromCharCode(rng() < 0.9 ? 32 + int(rng, 95) : int(rng, 256)) + s.slice(at);
      break;
    case 11:
    case 12: {
      // the head of this one, the tail of the same place in another input
      const other = ctx.others.length ? stringAt(pick(rng, ctx.others), name) : undefined;
      out = other === undefined ? s + word() : s.slice(0, at) + other.slice(int(rng, other.length + 1));
      break;
    }
    default:
      out = word();
  }
  return out.slice(0, Math.max(MAX_STRING, s.length));
}

function mutateNumber(n: number, ctx: MutateContext): number {
  const { rng } = ctx;
  let out: number;
  switch (int(rng, 8)) {
    case 0:
      out = n + 1;
      break;
    case 1:
      out = n - 1;
      break;
    case 2:
      out = n + int(rng, 33) - 16;
      break;
    case 3:
      out = pick(rng, BOUNDARIES);
      break;
    case 4:
      out = rng() < 0.5 ? -n : n * 2;
      break;
    default: {
      const c = token(rng, ctx.near.numbers, ctx.all.numbers) ?? pick(rng, BOUNDARIES);
      out = c + (rng() < 0.3 ? pick(rng, [-1, 1]) : 0);
    }
  }
  // fractions only where the input already had one
  if (Number.isInteger(n)) out = Math.round(out);
  return Math.max(-MAX_NUMBER, Math.min(MAX_NUMBER, out));
}

function mutateTime(ms: number, ctx: MutateContext): number {
  const { rng } = ctx;
  let out: number;
  switch (int(rng, 4)) {
    case 0:
      out = pick(rng, TIMES);
      break;
    case 1:
      // the program's numbers, read as milliseconds
      out = token(rng, ctx.near.numbers, ctx.all.numbers) ?? pick(rng, TIMES);
      break;
    default:
      out = ms + pick(rng, TIME_STEPS) * (rng() < 0.5 ? 1 : -1);
  }
  return Math.max(-MAX_TIME, Math.min(MAX_TIME, Math.trunc(out)));
}

/** the string at the place named `name` in `input`, if it has one */
function stringAt(input: RunInput, name: string): string | undefined {
  const p = parseVarName(name);
  if (!p) return undefined;
  let v: unknown = p.root.kind === "arg" ? input.args[p.root.index] : input.mocks[p.root.name]?.[p.root.call];
  for (const s of p.steps) {
    // which alternative a path goes through: the value is the same
    if ("alt" in s) continue;
    if (v === null || typeof v !== "object") return undefined;
    if ("entry" in s) {
      // a Map's entries are pairs, a Set's elements are the items themselves
      const map = (v as { $map?: unknown[][] }).$map;
      v = map ? map[s.index]?.[s.entry === "key" ? 0 : 1] : (v as { $set?: unknown[] }).$set?.[s.index];
    } else v = (v as Holder)["field" in s ? s.field : s.index];
  }
  return typeof v === "string" ? v : undefined;
}

/** every place of the value at `holder[key]` that may change, appended to `out` */
function slots(node: SchemaNode, holder: Holder, key: string | number, name: string, ctx: MutateContext, out: Slot[]): void {
  const { rng } = ctx;
  const v = holder[key];
  // a variable frozen at this place or inside it keeps the structure around it
  const held = (n: string) => [...ctx.frozen].some((f) => f === n || (f.startsWith(n) && ".[$".includes(f[n.length]!)));
  const structural = (suffix: string, change: () => void) => {
    if (!held(name)) out.push({ name: name + suffix, change });
  };
  const leaf = (change: () => void, suffix = "") => {
    if (!ctx.frozen.has(name + suffix)) out.push({ name: name + suffix, change });
  };
  const inside = (n: SchemaNode, h: object, k: string | number, at: string) => slots(n, h as Holder, k, at, ctx, out);
  // a field that differs between union variants is named under its variant
  const fields = (list: Extract<SchemaNode, { kind: "object" }>["fields"], obj: object, skip?: string) => {
    for (const f of list) {
      if (f.name !== skip) inside(f.node, obj, f.name, `${f.own === undefined ? name : `${name}$${f.own}`}.${f.name}`);
    }
  };
  switch (node.kind) {
    case "boolean":
      leaf(() => void (holder[key] = !holder[key]));
      return;
    case "number":
    case "string": {
      // a declared refinement or template holds for every input: left alone
      if (node.refine?.length || (node.kind === "string" && node.pattern !== undefined)) return;
      if (node.literals) {
        const others = (node.literals as unknown[]).filter((l) => l !== v);
        if (others.length) leaf(() => void (holder[key] = pick(rng, others)));
      } else if (typeof v === "string") leaf(() => void (holder[key] = mutateString(holder[key] as string, name, ctx)));
      else if (typeof v === "number") leaf(() => void (holder[key] = mutateNumber(holder[key] as number, ctx)));
      return;
    }
    case "object":
      if (v !== null && typeof v === "object") fields(node.fields, v);
      return;
    case "array": {
      if (!Array.isArray(v)) return;
      if (!held(name)) {
        const least = node.minLength ?? 0;
        const resize = () => {
          const xs = [...(holder[key] as unknown[])];
          const grow = xs.length < node.maxLength && (xs.length <= least || rng() < 0.6);
          if (grow) {
            const copy = xs.length && rng() < 0.5 ? structuredClone(pick(rng, xs)) : defaultValue(node.element);
            xs.splice(int(rng, xs.length + 1), 0, copy);
          } else if (xs.length > least) xs.splice(int(rng, xs.length), 1);
          holder[key] = xs;
        };
        if (v.length < node.maxLength || v.length > least) out.push({ name: `${name}.length`, change: resize });
      }
      v.forEach((_, i) => inside(node.element, v, i, `${name}[${i}]`));
      return;
    }
    case "tuple": {
      if (!Array.isArray(v)) return;
      // an element left off may be added at the end, without leaving a hole
      node.elements.forEach((element, i) => {
        if (i <= v.length) inside(element, v, i, `${name}[${i}]`);
      });
      return;
    }
    case "date": {
      if (markerOf(v) !== "$date") return;
      const time = (v as { $date: number | null }).$date;
      leaf(() => void (holder[key] = { $date: time === null ? DEFAULT_TIME : null }), "$valid");
      if (time !== null) leaf(() => void (holder[key] = { $date: mutateTime(time, ctx) }), "$time");
      return;
    }
    case "map":
    case "set": {
      const marker = node.kind === "map" ? "$map" : "$set";
      if (markerOf(v) !== marker) return;
      const items = (v as Record<string, unknown[]>)[marker]!;
      const keyNode = node.kind === "map" ? node.key : node.element;
      const keyOf = (item: unknown) => (node.kind === "map" ? (item as unknown[])[0] : item);
      if (!held(name) && (items.length < node.maxLength || items.length > 0)) {
        out.push({
          name: `${name}$size`,
          change: () => {
            const next = [...(holder[key] as Record<string, unknown[]>)[marker]!];
            const grow = next.length < node.maxLength && (!next.length || rng() < 0.6);
            if (grow) {
              const taken = new Set(next.map(keyOf));
              // a key the program names, if the type takes any string
              const word = keyNode.kind === "string" && !keyNode.literals && !keyNode.refine?.length && keyNode.pattern === undefined
                ? token(rng, ctx.near.strings, ctx.all.strings)
                : undefined;
              const added = word !== undefined && !taken.has(word) && rng() < 0.75 ? word : freshKey(keyNode, taken);
              if (added === undefined) return;
              next.splice(int(rng, next.length + 1), 0, node.kind === "map" ? [added, defaultValue(node.value)] : added);
            } else next.splice(int(rng, next.length), 1);
            holder[key] = { [marker]: next };
          },
        });
      }
      items.forEach((item, i) => {
        const at = out.length;
        // a Map's entry holds its key, a Set's items are its keys
        const [keys, k]: [object, number] = node.kind === "map" ? [item as object, 0] : [items, i];
        inside(keyNode, keys, k, `${name}$key[${i}]`);
        // a change that repeats another key would lose an entry
        for (const slot of out.slice(at)) {
          const change = slot.change;
          slot.change = () => {
            const before = (keys as Holder)[k];
            change();
            const now = (keys as Holder)[k];
            if (items.some((other, j) => j !== i && keyOf(other) === now)) (keys as Holder)[k] = before;
          };
        }
        if (node.kind === "map") inside(node.value, item as object, 1, `${name}$val[${i}]`);
      });
      return;
    }
    case "union": {
      if (v === null || typeof v !== "object") return;
      const obj = v as Holder;
      const variant = node.variants.find((x) => x.tag === obj[node.discriminant]) ?? node.variants[0]!;
      if (node.variants.length > 1) {
        structural("", () => {
          const next = pick(rng, node.variants.filter((x) => x !== variant));
          const fresh = defaultValue(next.node) as Holder;
          // fields typed differently per variant start from the new one's default
          for (const f of next.node.fields) if (f.name in obj && f.own === undefined) fresh[f.name] = obj[f.name];
          fresh[node.discriminant] = next.tag;
          holder[key] = fresh;
        });
      }
      fields(variant.node.fields, obj, node.discriminant);
      return;
    }
    case "alts": {
      const k = altIndex(node, v);
      if (node.alts.length > 1) {
        structural("$alt", () => {
          const others = node.alts.filter((_, i) => i !== k);
          holder[key] = presentValue(pick(rng, others));
        });
      }
      if (k >= 0) inside(node.alts[k]!, holder, key, isStepped(node) ? `${name}$${k}` : name);
      return;
    }
    case "optional": {
      if (isAbsent(node, v)) {
        structural("$present", () => void (holder[key] = presentValue(node.inner)));
        return;
      }
      structural("$present", () => void (holder[key] = node.absent === "null" ? null : UNDEFINED));
      inside(node.inner, holder, key, name);
      return;
    }
    // null has one value; what is not modeled is left as it is
    default:
      return;
  }
}

function allSlots(input: RunInput, ctx: MutateContext): Slot[] {
  const out: Slot[] = [];
  ctx.schema.params.forEach((p, i) => slots(p.node, input.args as unknown as Holder, i, p.varName, ctx, out));
  for (const m of ctx.schema.mocks ?? []) {
    input.mocks[m.exportName]?.forEach((_, k) => {
      slots(m.returns, input.mocks[m.exportName] as unknown as Holder, k, `mock.${m.exportName}#${k}`, ctx, out);
    });
  }
  return out;
}

/**
 * A changed copy of `input` (a few stacked changes), or undefined if nothing
 * about it may change.
 */
export function mutate(input: RunInput, ctx: MutateContext): RunInput | undefined {
  const before = JSON.stringify(input);
  for (let attempt = 0; attempt < 8; attempt++) {
    const out = structuredClone(input);
    let changes = 1;
    while (changes < 6 && ctx.rng() < 0.5) changes++;
    for (let i = 0; i < changes; i++) {
      // the places differ after a structural change
      const free = allSlots(out, ctx);
      if (!free.length) return undefined;
      pick(ctx.rng, free).change();
    }
    if (JSON.stringify(out) !== before) return out;
  }
  return undefined;
}
