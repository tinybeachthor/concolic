// Reads validation schemas on Node. Usage: node schema-runner.mjs <bundle.mjs>
// with { modules: [path of schema k], checks: [{ schema, value }] } on stdin.
// Prints one line: a marker, then { schemas: [{ jsonSchema } | { error }],
// results: [true | false | null] } (null: this schema cannot be asked).
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

let data = "";
process.stdin.setEncoding("utf8");
for await (const c of process.stdin) data += c;
const request = JSON.parse(data);
const mod = await import(pathToFileURL(process.argv[2]).href);

/** a package as the schema's own module would import it */
async function load(from, name) {
  try {
    return await import(pathToFileURL(createRequire(from).resolve(name)).href);
  } catch {
    return import(name);
  }
}

const isJsonSchema = (s) =>
  s !== null && typeof s === "object" && ["type", "properties", "anyOf", "oneOf", "allOf", "$ref", "const", "enum", "items"].some((k) => k in s);

async function jsonSchema(s, from) {
  const standard = s?.["~standard"];
  if (standard?.jsonSchema?.input) return standard.jsonSchema.input({ target: "draft-2020-12", libraryOptions: { unrepresentable: "any" } });
  if (typeof s?.toJsonSchema === "function") return s.toJsonSchema(); // ArkType
  if (standard?.vendor === "valibot") return (await load(from, "@valibot/to-json-schema")).toJsonSchema(s, { errorMode: "ignore" });
  if (s?._def?.typeName) {
    // zod 3
    const m = await load(from, "zod-to-json-schema");
    return (m.zodToJsonSchema ?? m.default.zodToJsonSchema ?? m.default)(s);
  }
  if (typeof s === "function" && s.schema) s = s.schema; // a compiled Ajv validator
  if (isJsonSchema(s)) return s; // TypeBox and plain JSON Schema
  throw new Error("no JSON Schema form (supported: Standard JSON Schema, ArkType, Valibot, zod 3, TypeBox, JSON Schema)");
}

async function accepts(s, value, from) {
  if (typeof s === "function" && s.schema) return !!s(value);
  if (s?.["~standard"]?.validate) return !(await s["~standard"].validate(value)).issues;
  if (typeof s?.safeParseAsync === "function") return (await s.safeParseAsync(value)).success;
  if (typeof s?.safeParse === "function") return s.safeParse(value).success;
  if (!isJsonSchema(s)) return null;
  try {
    const Ajv = (await load(from, "ajv")).default;
    return !!new Ajv({ strict: false, logger: false }).compile(JSON.parse(JSON.stringify(s)))(value);
  } catch {
    // not a schema Ajv takes, or no Ajv
  }
  for (const name of ["@sinclair/typebox/value", "typebox/value"]) {
    try {
      return !!(await load(from, name)).Value.Check(s, value);
    } catch {
      // not installed
    }
  }
  return null;
}

/** input JSON to the value it stands for */
function decode(v) {
  if (Array.isArray(v)) return v.map(decode);
  if (v === null || typeof v !== "object") return v;
  if (v.$undefined === true) return undefined;
  const o = {};
  for (const k of Object.keys(v)) if (k !== "__proto__") o[k] = decode(v[k]);
  return o;
}

const schemaOf = (k) => {
  const s = mod[`s${k}`];
  if (s === undefined || s?.__ccError) throw new Error(s?.__ccError ?? "the schema expression is undefined");
  return s;
};

const out = { schemas: [], results: [] };
for (let k = 0; k < request.modules.length; k++) {
  try {
    const js = await jsonSchema(schemaOf(k), request.modules[k]);
    out.schemas.push({ jsonSchema: JSON.parse(JSON.stringify(js)) });
  } catch (e) {
    out.schemas.push({ error: String(e?.message ?? e) });
  }
}
for (const { schema, value } of request.checks ?? []) {
  try {
    out.results.push(await accepts(schemaOf(schema), decode(value), request.modules[schema]));
  } catch {
    out.results.push(null);
  }
}
process.stdout.write("\n\u0001concolic " + JSON.stringify(out) + "\n", () => process.exit(0));
