import { Ajv } from "ajv";
import { z } from "zod";
import { z as z3 } from "zod/v3";
import { Account } from "./schemas.ts";

/** an unknown input validated by an imported schema */
export function account(raw: unknown): string {
  const a = Account.parse(raw);
  if (a.tier === "pro" && a.seats === 77) throw new Error("planted: seats");
  return a.id;
}

// not exported, nested, with a union, a record, a refinement and a transform
const Event = z.object({
  meta: z.object({ source: z.string().min(2), labels: z.record(z.string(), z.number()) }),
  body: z.discriminatedUnion("type", [
    z.object({ type: z.literal("click"), x: z.number().int() }),
    z.object({ type: z.literal("key"), code: z.string().transform((s) => s.length) }),
  ]),
  total: z.number().refine((n) => n % 7 === 0, "not a multiple of seven"),
});

export function event(raw: unknown): number {
  const r = Event.safeParse(raw);
  if (!r.success) return -1;
  const e = r.data;
  if (e.body.type === "key" && e.body.code === 3 && e.total === 49) throw new Error("planted: event");
  return e.total;
}

/** an inline schema on a property of a declared parameter */
export function inline(request: { body: unknown; id: number }): number {
  const body = z.object({ amount: z.number().int().min(10) }).parse(request.body);
  if (body.amount === 4321) throw new Error("planted: inline");
  return body.amount;
}

const Old = z3.object({ name: z3.string().min(5), n: z3.number().int() });

export function zod3(raw: any): number {
  const v = Old.parse(raw);
  if (v.n === 99 && v.name.startsWith("adm")) throw new Error("planted: zod3");
  return v.n;
}

const ajv = new Ajv({ strict: false });
const check = ajv.compile({
  type: "object",
  properties: { code: { type: "string", minLength: 6 }, level: { type: "integer", minimum: 2 } },
  required: ["code", "level"],
});

export function viaAjv(input: unknown): number {
  if (!check(input)) return -1;
  const v = input as { code: string; level: number };
  if (v.level === 8 && v.code.endsWith("!")) throw new Error("planted: ajv");
  return v.level;
}

/** a typed parameter: callers are trusted to validate */
export function typed(a: z.infer<typeof Account>): number {
  if (a.seats === 123 && a.id.endsWith("7")) throw new Error("planted: typed");
  return a.seats;
}

/** parsing other data: its ZodError is not the input's rejection */
export function other(raw: unknown): number {
  const a = Account.parse(raw);
  const doubled = z.object({ n: z.number().max(10) }).parse({ n: a.seats * 2 });
  return doubled.n;
}

/** looks like a schema, but nothing can describe it */
const Custom = { parse: (v: unknown) => v as number, safeParse: (v: unknown) => ({ success: typeof v === "number" }) };

export function custom(raw: unknown): number {
  return Custom.safeParse(raw).success ? 1 : 0;
}

const Input = z.union([z.string(), z.object({ count: z.number().int() })]);

export function either(raw: unknown): string {
  const v = Input.parse(raw);
  if (typeof v === "string") {
    if (v === "all") throw new Error("planted: all");
    return v;
  }
  if (v.count === 4096) throw new Error("planted: count");
  return String(v.count);
}

const Booking = z.object({ at: z.date(), seats: z.map(z.string(), z.number().int()), tags: z.set(z.string()) });

export function booking(raw: unknown): number {
  const b = Booking.parse(raw);
  if (b.seats.get("window") === 31 && b.tags.has("vip")) throw new Error("planted: booking");
  return b.at.getTime();
}
