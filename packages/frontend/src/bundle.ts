// Bundles a TypeScript target function plus a harness into one script that
// ccrun can load. The harness installs __cc.entry, which receives the run
// input ({ args: [...] }), wraps schema-typed arguments as symbolic values,
// and calls the target.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { TargetSchema } from "./schema.ts";

export interface Target {
  /** path to the .ts/.js file containing the function */
  file: string;
  /** exported function name ("default" for a default export) */
  exportName: string;
}

export interface BundleResult {
  bundlePath: string;
  mapPath: string;
}

export interface BundleOptions {
  /** directory for build output; defaults to <cwd>/.concolic/build */
  outDir?: string;
  /** when given, arguments of supported types become symbolic inputs */
  schema?: TargetSchema;
}

function argExpr(schema: TargetSchema | undefined, i: number): string {
  const p = schema?.params[i];
  const raw = `input.args[${i}]`;
  if (!p) return raw;
  if (p.type === "number") return `__cc.symNumber(${JSON.stringify(p.varName)}, ${raw})`;
  if (p.type === "boolean") return `__cc.symBool(${JSON.stringify(p.varName)}, ${raw})`;
  return raw;
}

function harnessSource(absFile: string, exportName: string, schema?: TargetSchema): string {
  const call = schema
    ? `f(${schema.params.map((_, i) => argExpr(schema, i)).join(", ")})`
    : `f(...input.args)`;
  return [
    `import * as m from ${JSON.stringify(absFile)};`,
    `const f = m[${JSON.stringify(exportName)}];`,
    `if (typeof f !== "function") throw new Error(${JSON.stringify(
      `export ${exportName} of ${absFile} is not a function`,
    )});`,
    `__cc.entry = (input) => ${call};`,
  ].join("\n");
}

export async function bundleTarget(target: Target, opts: BundleOptions = {}): Promise<BundleResult> {
  const absFile = path.resolve(target.file);
  const outDir = path.resolve(opts.outDir ?? path.join(process.cwd(), ".concolic", "build"));
  await mkdir(outDir, { recursive: true });
  const harness = harnessSource(absFile, target.exportName, opts.schema);
  const key = createHash("sha256").update(absFile + "#" + target.exportName + "#" + harness).digest("hex").slice(0, 12);
  const bundlePath = path.join(outDir, `${path.basename(absFile).replace(/\.[^.]+$/, "")}.${key}.js`);

  await build({
    stdin: {
      contents: harness,
      resolveDir: path.dirname(absFile),
      sourcefile: "<harness>",
      loader: "js",
    },
    bundle: true,
    format: "iife",
    platform: "neutral",
    mainFields: ["module", "main"],
    target: "es2023",
    sourcemap: true,
    outfile: bundlePath,
    logLevel: "silent",
  });
  return { bundlePath, mapPath: bundlePath + ".map" };
}
