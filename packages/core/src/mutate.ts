// Random changes to an input that stay inside its schema: strings gain and
// lose the program's own constants, numbers move to boundaries, structure
// (lengths, presence, union variants) changes. Runs of mutated inputs reach
// code that no branch condition leads to: behind lost symbolic data, or behind
// branches on values the program derived from the input. Seeded, so the same
// calls give the same inputs.
import { altIndex, defaultValue, isUndefinedMarker, UNDEFINED, type SchemaNode, type TargetSchema } from "../../frontend/src/index.ts";
import { parseVarName, presentValue, type RunInput } from "./inputs.ts";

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

const isAbsent = (v: unknown) => v === undefined || v === null || isUndefinedMarker(v);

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
      const other = ctx.others.length ? stringAt(pick(rng, ctx.others), name, ctx.schema) : undefined;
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

/** the string at the place named `name` in `input`, if it has one */
function stringAt(input: RunInput, name: string, schema: TargetSchema): string | undefined {
  const p = parseVarName(name);
  if (!p) return undefined;
  let v: unknown =
    p.root.kind === "arg" ? input.args[p.root.index] : input.mocks[p.root.name]?.[p.root.call];
  if (p.root.kind === "arg" && !schema.params[p.root.index]) return undefined;
  for (const s of p.steps) {
    if (v === null || typeof v !== "object") return undefined;
    v = (v as Holder)["field" in s ? s.field : s.index];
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
  const leaf = (change: () => void) => {
    if (!ctx.frozen.has(name)) out.push({ name, change });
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
    case "object": {
      if (v === null || typeof v !== "object") return;
      for (const f of node.fields) slots(f.node, v as Holder, f.name, `${name}.${f.name}`, ctx, out);
      return;
    }
    case "array": {
      if (!Array.isArray(v)) return;
      if (!held(name)) {
        out.push({
          name: `${name}.length`,
          change: () => {
            const xs = [...(holder[key] as unknown[])];
            const grow = xs.length < node.maxLength && (!xs.length || rng() < 0.6);
            if (grow) {
              const copy = xs.length && rng() < 0.5 ? structuredClone(pick(rng, xs)) : defaultValue(node.element);
              xs.splice(int(rng, xs.length + 1), 0, copy);
            } else if (xs.length) xs.splice(int(rng, xs.length), 1);
            holder[key] = xs;
          },
        });
      }
      v.forEach((_, i) => slots(node.element, v as unknown as Holder, i, `${name}[${i}]`, ctx, out));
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
          for (const f of next.node.fields) if (f.name in obj) fresh[f.name] = obj[f.name];
          fresh[node.discriminant] = next.tag;
          holder[key] = fresh;
        });
      }
      for (const f of variant.node.fields) {
        if (f.name !== node.discriminant) slots(f.node, obj, f.name, `${name}.${f.name}`, ctx, out);
      }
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
      if (k >= 0) slots(node.alts[k]!, holder, key, name, ctx, out);
      return;
    }
    case "optional": {
      if (isAbsent(v)) {
        structural("$present", () => void (holder[key] = presentValue(node.inner)));
        return;
      }
      structural("$present", () => void (holder[key] = node.absent === "null" ? null : UNDEFINED));
      slots(node.inner, holder, key, name, ctx, out);
      return;
    }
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
