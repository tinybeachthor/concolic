// Stand-ins for libraries that are not installed, shaped like their schemas.
const json = { type: "object", properties: { n: { type: "integer", minimum: 4 } }, required: ["n"] };
const valid = (v: unknown) => typeof (v as { n?: unknown } | null)?.n === "number" && (v as { n: number }).n >= 4;

/** ArkType: the schema is called, and describes itself with toJsonSchema() */
const Ark = Object.assign((v: unknown) => v, {
  "~standard": { vendor: "arktype", validate: (v: unknown) => (valid(v) ? { value: v } : { issues: [] }) },
  toJsonSchema: () => json,
});

/** TypeBox: a plain JSON Schema checked through Value */
const Box = json;
const Value = { Check: (_s: object, v: unknown): boolean => valid(v) };

/** Valibot without its JSON Schema package */
const Vali = { "~standard": { vendor: "valibot", validate: () => ({ issues: [] }) } };
const v = { parse: (_s: object, value: unknown) => value };

export function stubs(a: unknown, b: unknown, c: unknown): unknown[] {
  return [Ark(a), Value.Check(Box, b), v.parse(Vali, c)];
}
