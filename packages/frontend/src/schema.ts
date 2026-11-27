// Reads a target function's parameter types with the TypeScript compiler API
// and turns them into an input schema the harness and controller share.
import path from "node:path";
import ts from "typescript";
import type { Target } from "./bundle.ts";

export type ParamType = "number" | "boolean" | "unsupported";

export interface ParamSchema {
  /** parameter name in the source */
  name: string;
  /** symbolic variable name used by the harness: arg<index> */
  varName: string;
  type: ParamType;
  /** type as written by the checker, for reports */
  tsType: string;
  optional: boolean;
}

export interface TargetSchema {
  file: string;
  exportName: string;
  params: ParamSchema[];
  /** 1-based declaration line, for reports */
  line: number;
}

function loadCompilerOptions(file: string, tsconfig?: string): ts.CompilerOptions {
  const configPath = tsconfig ?? ts.findConfigFile(path.dirname(file), ts.sys.fileExists);
  if (!configPath) return { strict: true, target: ts.ScriptTarget.ES2022, allowImportingTsExtensions: true, noEmit: true };
  const cfg = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(cfg.config ?? {}, ts.sys, path.dirname(configPath));
  return parsed.options;
}

function classify(type: ts.Type, checker: ts.TypeChecker): { type: ParamType; optional: boolean } {
  let optional = false;
  let t = type;
  if (t.isUnion()) {
    const rest = t.types.filter((u) => !(u.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)));
    optional = rest.length !== t.types.length;
    // `boolean` is itself the union true | false
    if (rest.length > 0 && rest.every((u) => u.flags & ts.TypeFlags.BooleanLike)) return { type: "boolean", optional };
    if (rest.length === 1) t = rest[0]!;
    else if (rest.every((u) => u.flags & ts.TypeFlags.NumberLike)) return { type: "number", optional };
    else return { type: "unsupported", optional };
  }
  if (t.flags & ts.TypeFlags.NumberLike) return { type: "number", optional };
  if (t.flags & ts.TypeFlags.BooleanLike) return { type: "boolean", optional };
  void checker;
  return { type: "unsupported", optional };
}

export function extractSchema(target: Target, opts: { tsconfig?: string } = {}): TargetSchema {
  const file = path.resolve(target.file);
  const program = ts.createProgram([file], loadCompilerOptions(file, opts.tsconfig));
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(file);
  if (!sf) throw new Error(`cannot load ${file}`);
  const moduleSym = checker.getSymbolAtLocation(sf);
  if (!moduleSym) throw new Error(`${file} is not a module`);
  const exp = checker.getExportsOfModule(moduleSym).find((s) => s.name === target.exportName);
  if (!exp) throw new Error(`${file} has no export named ${target.exportName}`);
  const sym = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp;
  const decl = sym.valueDeclaration ?? sym.declarations?.[0];
  if (!decl) throw new Error(`no declaration for ${target.exportName}`);
  const sig = checker.getSignaturesOfType(checker.getTypeOfSymbolAtLocation(sym, decl), ts.SignatureKind.Call)[0];
  if (!sig) throw new Error(`export ${target.exportName} is not callable`);

  const params = sig.getParameters().map((p, i): ParamSchema => {
    const pdecl = p.valueDeclaration as ts.ParameterDeclaration | undefined;
    const ptype = checker.getTypeOfSymbolAtLocation(p, pdecl ?? decl);
    const c = classify(ptype, checker);
    return {
      name: p.name,
      varName: `arg${i}`,
      type: c.type,
      tsType: checker.typeToString(ptype),
      optional: c.optional || !!pdecl?.questionToken || !!pdecl?.initializer,
    };
  });
  const line = decl.getSourceFile().getLineAndCharacterOfPosition(decl.getStart()).line + 1;
  return { file, exportName: target.exportName, params, line };
}

/** Initial concrete input for a schema: zeros and falses. */
export function defaultArgs(schema: TargetSchema): unknown[] {
  return schema.params.map((p) => (p.type === "number" ? 0 : p.type === "boolean" ? false : null));
}
