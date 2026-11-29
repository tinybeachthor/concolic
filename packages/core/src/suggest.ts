// Conditions on inputs that tests and schemas suggest. They are never applied
// on their own: an operator or agent may turn one into an assumption.
import type { SchemaNode, TargetSchema } from "../../frontend/src/index.ts";
import { resolveSchema, type JsonSchema } from "./jsonschema.ts";
import type { LoadedValidator } from "./validators.ts";

export type SuggestionKind =
  /** inputs failing it end in a throw that tests assert */
  | "precondition"
  /** what the arguments of passing calls have in common */
  | "range"
  /** how fast-check generates the arguments */
  | "generator"
  /** what the parameter's validation schema requires */
  | "schema";

export interface Suggestion {
  /** a TypeScript expression over parameter names, as assume() takes */
  expr: string;
  kind: SuggestionKind;
  /** the tests, places or schema behind it */
  evidence: string[];
  /** assume() accepts it */
  usable: boolean;
}

/** distinct values a range needs behind it */
const MIN_VALUES = 3;
const MAX_SET = 4;
const MAX_DEPTH = 4;

const identifier = (name: string) => /^[A-Za-z_$][\w$]*$/.test(name);
const between = (subject: string, min: number, max: number) => (min === max ? `${subject} === ${min}` : `${subject} >= ${min} && ${subject} <= ${max}`);
const oneOf = (subject: string, values: unknown[]) => values.map((v) => `${subject} === ${JSON.stringify(v)}`).join(" || ");

function commonPrefix(values: string[]): string {
  let prefix = values[0] ?? "";
  for (const v of values) while (!v.startsWith(prefix)) prefix = prefix.slice(0, -1);
  return prefix;
}

/** what the values at one position of the passing calls have in common */
function ranges(node: SchemaNode, at: string, values: unknown[], depth: number): string[] {
  const out: string[] = [];
  switch (node.kind) {
    case "number": {
      const ns = values.filter((v): v is number => typeof v === "number");
      if (new Set(ns).size >= MIN_VALUES && ns.every(Number.isInteger)) out.push(between(at, Math.min(...ns), Math.max(...ns)));
      break;
    }
    case "string": {
      const ss = values.filter((v): v is string => typeof v === "string");
      const distinct = [...new Set(ss)];
      if (distinct.length >= 2 && distinct.length <= MAX_SET && ss.length >= 2 * distinct.length) {
        out.push(oneOf(at, distinct.sort()));
        break;
      }
      if (distinct.length < MIN_VALUES) break;
      const lengths = ss.map((s) => s.length);
      out.push(between(`${at}.length`, Math.min(...lengths), Math.max(...lengths)));
      const prefix = commonPrefix(distinct);
      if (prefix.length >= 2) out.push(`${at}.startsWith(${JSON.stringify(prefix)})`);
      break;
    }
    case "array": {
      const lengths = values.filter(Array.isArray).map((a) => a.length);
      if (new Set(values.map((v) => JSON.stringify(v))).size >= MIN_VALUES && lengths.length) {
        out.push(between(`${at}.length`, Math.min(...lengths), Math.max(...lengths)));
      }
      break;
    }
    case "object": {
      if (depth >= MAX_DEPTH) break;
      const objects = values.filter((v): v is Record<string, unknown> => v !== null && typeof v === "object");
      for (const f of node.fields) {
        if (identifier(f.name)) out.push(...ranges(f.node, `${at}.${f.name}`, objects.filter((o) => f.name in o).map((o) => o[f.name]), depth + 1));
      }
      break;
    }
    case "optional":
      return ranges(node.inner, at, values, depth);
    default:
      break;
  }
  return out;
}

export function rangeSuggestions(schema: TargetSchema, calls: { args: unknown[]; source: string }[]): Omit<Suggestion, "usable">[] {
  const evidence = [...new Set(calls.map((c) => c.source))];
  const shown = evidence.length > 5 ? [...evidence.slice(0, 5), `and ${evidence.length - 5} more`] : evidence;
  return schema.params.flatMap((p, i) =>
    ranges(p.node, p.name, calls.map((c) => c.args[i]), 0).map((expr) => ({ expr, kind: "range" as const, evidence: shown })),
  );
}

function schemaConditions(js: JsonSchema, root: JsonSchema, at: string, depth: number): string[] {
  const s = resolveSchema(js, root);
  const bounds = (subject: string, min: number | undefined, max: number | undefined) =>
    [min !== undefined ? `${subject} >= ${min}` : "", max !== undefined ? `${subject} <= ${max}` : ""].filter(Boolean);
  const join = (parts: string[]) => (parts.length ? [parts.join(" && ")] : []);
  if (s.enum?.length) return [oneOf(at, s.enum)];
  switch (s.type) {
    case "integer":
    case "number": {
      // the safe integer range is how libraries say "an integer"
      const real = (n: number | undefined) => (n !== undefined && Math.abs(n) < Number.MAX_SAFE_INTEGER ? n : undefined);
      const open = [
        real(s.exclusiveMinimum) !== undefined ? `${at} > ${s.exclusiveMinimum}` : "",
        real(s.exclusiveMaximum) !== undefined ? `${at} < ${s.exclusiveMaximum}` : "",
      ].filter(Boolean);
      return join([...bounds(at, real(s.minimum), real(s.maximum)), ...open]);
    }
    case "string": {
      const out = join(bounds(`${at}.length`, s.minLength, s.maxLength));
      if (s.pattern) out.push(`/${s.pattern.replace(/(?<!\\)\//g, "\\/")}/.test(${at})`);
      return out;
    }
    case "array":
      return join(bounds(`${at}.length`, s.minItems, s.maxItems));
    case "object":
      if (depth >= MAX_DEPTH) return [];
      return Object.entries(s.properties ?? {}).flatMap(([name, p]) =>
        // a condition on a part that may be absent would require it
        identifier(name) && s.required?.includes(name) ? schemaConditions(p, root, `${at}.${name}`, depth + 1) : [],
      );
    default:
      return [];
  }
}

/** for parameters typed from a schema, whose callers are trusted to validate */
export function schemaSuggestions(schema: TargetSchema, loaded: LoadedValidator[]): Omit<Suggestion, "usable">[] {
  return loaded
    .filter((v) => v.ref.how === "type")
    .flatMap((v) => {
      const param = schema.params[v.ref.param];
      if (!param) return [];
      return schemaConditions(v.jsonSchema, v.jsonSchema, param.name, 0).map((expr) => ({
        expr,
        kind: "schema" as const,
        evidence: [`schema ${v.ref.name}`],
      }));
    });
}
