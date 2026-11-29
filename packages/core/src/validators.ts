// Validation schemas of a target's parameters (see the frontend's
// validators.ts): loaded on Node, turned into parameter shapes and accepted
// seed inputs, and asked whether they accept a value.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bundleSchemas, OPAQUE, type SchemaNode, type TargetSchema, type ValidatorRef } from "../../frontend/src/index.ts";
import { nodeFromJsonSchema, type JsonSchema } from "./jsonschema.ts";

const RUNNER = fileURLToPath(new URL("./schema-runner.mjs", import.meta.url));
const MARKER = "\u0001concolic ";

/** names of the errors validation libraries throw */
export const VALIDATION_ERRORS = new Set(["ZodError", "$ZodError", "ValiError", "TraversalError", "AssertError", "TransformDecodeCheckError"]);

export interface LoadedValidator {
  ref: ValidatorRef;
  jsonSchema: JsonSchema;
}

export interface Validators {
  loaded: LoadedValidator[];
  /** schemas that could not be read, with why */
  errors: string[];
  /** whether loaded[schema] accepts each value; undefined if it cannot be asked */
  check(values: { schema: number; value: unknown }[]): Promise<(boolean | undefined)[]>;
}

interface Reply {
  schemas: ({ jsonSchema: JsonSchema; error?: undefined } | { error: string })[];
  results: (boolean | null)[];
}

function run(bundle: string, request: unknown, timeoutMs: number): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [RUNNER, bundle], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    proc.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    proc.stderr.setEncoding("utf8").on("data", (d: string) => (err = (err + d).slice(-4000)));
    proc.stdin.on("error", () => {});
    proc.on("close", (code) => {
      clearTimeout(timer);
      const line = out.split("\n").find((l) => l.startsWith(MARKER));
      if (line) return resolve(JSON.parse(line.slice(MARKER.length)) as Reply);
      const why = err.split("\n").find((l) => /Error/.test(l)) ?? err.trim().split("\n")[0];
      reject(new Error(code === null ? `timed out after ${timeoutMs} ms` : why || `exit code ${code}`));
    });
    proc.stdin.end(JSON.stringify(request));
  });
}

export async function loadValidators(refs: ValidatorRef[], o: { outDir?: string; timeoutMs?: number } = {}): Promise<Validators> {
  const errors: string[] = [];
  const timeoutMs = o.timeoutMs ?? 10_000;
  let loaded: LoadedValidator[] = [];
  let bundle = "";
  try {
    bundle = await bundleSchemas(refs, { outDir: o.outDir });
    const reply = await run(bundle, { modules: refs.map((r) => r.module) }, timeoutMs);
    reply.schemas.forEach((s, i) => {
      if (s.error !== undefined) errors.push(`schema ${refs[i]!.name}: ${s.error}`);
    });
    // keep the bundle's numbering: a schema that failed stays unused
    loaded = refs.flatMap((ref, i) => {
      const s = reply.schemas[i];
      return s && s.error === undefined ? [{ ref, jsonSchema: s.jsonSchema }] : [];
    });
  } catch (e) {
    errors.push(`validation schemas: ${(e as Error).message.split("\n").slice(0, 3).join(" ")}`);
  }
  return {
    loaded,
    errors,
    async check(values) {
      if (!values.length) return [];
      const modules = refs.map((r) => r.module);
      const checks = values.map((v) => ({ schema: refs.indexOf(loaded[v.schema]!.ref), value: v.value }));
      try {
        const reply = await run(bundle, { modules, checks }, timeoutMs);
        return reply.results.map((r) => r ?? undefined);
      } catch {
        return values.map(() => undefined);
      }
    },
  };
}

/**
 * Shapes for the parameters the validators describe. A parameter validated
 * as a whole may also be missing, so that rejection stays reachable.
 */
export function validatorShapes(schema: TargetSchema, loaded: LoadedValidator[]): (SchemaNode | undefined)[][] {
  return schema.params.map((_p, i) =>
    loaded
      .filter((v) => v.ref.param === i)
      .map((v) => {
        let node = nodeFromJsonSchema(v.jsonSchema);
        if (node.kind === "unsupported") return undefined;
        if (!v.ref.path.length) return node.kind === "optional" ? node : ({ kind: "optional", inner: node, absent: "undefined" } as SchemaNode);
        for (const name of [...v.ref.path].reverse()) node = { kind: "object", fields: [{ name, node }], open: true, index: OPAQUE };
        return node;
      }),
  );
}

/** `value` placed at `path` inside `base`, creating objects on the way */
export function placeAt(base: unknown, path: string[], value: unknown): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  const object: Record<string, unknown> = base !== null && typeof base === "object" && !Array.isArray(base) ? { ...(base as Record<string, unknown>) } : {};
  delete object.$undefined;
  object[head] = placeAt(object[head], rest, value);
  return object;
}

export function valueAt(base: unknown, path: string[]): unknown {
  for (const name of path) base = base !== null && typeof base === "object" ? (base as Record<string, unknown>)[name] : undefined;
  return base === undefined ? { $undefined: true } : base;
}
