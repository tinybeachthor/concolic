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

// Walks a schema at run time and wraps every leaf as a symbolic input named
// by its path: arg0, arg0.user.name, arg0.items[1], arg0.items.length,
// arg0.note$present. Kept in sync with packages/core/src/inputs.ts.
const SYMBOLIZER = `
const __isU = (v) => v !== null && typeof v === "object" && v.$undefined === true;
function __sym(node, path, v) {
  switch (node.kind) {
    case "number": return __cc.symNumber(path, typeof v === "number" ? v : 0);
    case "boolean": return __cc.symBool(path, !!v);
    case "string": return __cc.symString(path, typeof v === "string" ? v : "");
    case "object": {
      const src = v !== null && typeof v === "object" ? v : {};
      const o = {};
      for (const f of node.fields) o[f.name] = __sym(f.node, path + "." + f.name, src[f.name]);
      return o;
    }
    case "array": {
      const xs = Array.isArray(v) ? v : [];
      return __cc.symArray(path + ".length", xs.map((e, i) => __sym(node.element, path + "[" + i + "]", e)));
    }
    case "union": {
      const src = v !== null && typeof v === "object" ? v : {};
      const variant = node.variants.find((x) => x.tag === src[node.discriminant]) ?? node.variants[0];
      return __sym(variant.node, path, { ...src, [node.discriminant]: variant.tag });
    }
    case "optional":
      if (v === null || v === undefined || __isU(v)) return __cc.symAbsent(path + "$present", node.absent === "null");
      return __cc.symPresent(path + "$present", __sym(node.inner, path, v));
    default:
      return __isU(v) ? undefined : v;
  }
}
`;

function harnessSource(absFile: string, exportName: string, schema?: TargetSchema): string {
  const lines = [
    `import * as m from ${JSON.stringify(absFile)};`,
    `const f = m[${JSON.stringify(exportName)}];`,
    `if (typeof f !== "function") throw new Error(${JSON.stringify(
      `export ${exportName} of ${absFile} is not a function`,
    )});`,
  ];
  if (schema) {
    const params = schema.params.map((p) => ({ varName: p.varName, node: p.node }));
    lines.push(SYMBOLIZER);
    lines.push(`const __params = ${JSON.stringify(params)};`);
    lines.push(`__cc.entry = (input) => f(...__params.map((p, i) => __sym(p.node, p.varName, input.args[i])));`);
  } else {
    lines.push(`__cc.entry = (input) => f(...input.args.map((v) => (v !== null && typeof v === "object" && v.$undefined === true ? undefined : v)));`);
  }
  return lines.join("\n");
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
