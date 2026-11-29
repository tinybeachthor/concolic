// Assumptions: constraints an operator or agent puts on inputs, written as
// TypeScript expressions over parameter names, e.g.
//   order.items.length > 2 && order.id.startsWith("ord_")
//   order.coupon !== undefined
//   mock.loadLimits[0].tier === "pro"        (value returned by call 0)
// They are parsed with the TypeScript parser and compiled to SMT-LIB; every
// solver query then includes them.
import ts from "typescript";
import type { TargetSchema } from "../../frontend/src/index.ts";
import { nodeForVar } from "./inputs.ts";
import { LRE_FLAG, regexTestTerm } from "./regex.ts";
import { smtVarName, strLit, type NumberSort } from "./sym.ts";

export type VarKind = "num" | "bool" | "str";

export interface AssumptionVar {
  name: string;
  kind: VarKind;
}

export interface CompiledAssumption {
  /** input variables the assumption mentions */
  vars: AssumptionVar[];
  /** SMT-LIB boolean, for queries whose numbers use `sort` */
  smt(sort: NumberSort): string;
}

export class AssumptionError extends Error {}

type ASort = "Num" | "Bool" | "Str";
interface ATerm {
  /** SMT text with numeric variable references as {{name}} placeholders */
  s: string;
  sort: ASort;
}

const TWO64 = "18446744073709551616";

const FLAG_BITS: Record<string, number> = {
  d: LRE_FLAG.INDICES, i: LRE_FLAG.IGNORECASE, m: LRE_FLAG.MULTILINE, s: LRE_FLAG.DOTALL, u: LRE_FLAG.UNICODE,
};

export function compileAssumption(expr: string, schema: TargetSchema): CompiledAssumption {
  const sf = ts.createSourceFile("assume.ts", `(${expr});`, ts.ScriptTarget.Latest, true);
  const stmt = sf.statements[0];
  if (sf.statements.length !== 1 || !stmt || !ts.isExpressionStatement(stmt)) {
    throw new AssumptionError("expected a single expression");
  }
  const diags = (sf as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diags.length) throw new AssumptionError(ts.flattenDiagnosticMessageText(diags[0]!.messageText, " "));

  const vars = new Map<string, VarKind>();
  const paramIndex = new Map(schema.params.map((p, i) => [p.name, i]));
  const mockNames = new Set((schema.mocks ?? []).map((m) => m.exportName));

  /** `order.items[1].qty` -> `arg0.items[1].qty` */
  function pathOf(n: ts.Expression): string | undefined {
    if (ts.isParenthesizedExpression(n)) return pathOf(n.expression);
    if (ts.isIdentifier(n)) {
      const i = paramIndex.get(n.text);
      return i === undefined ? undefined : `arg${i}`;
    }
    if (ts.isPropertyAccessExpression(n)) {
      if (ts.isIdentifier(n.expression) && n.expression.text === "mock" && !paramIndex.has("mock")) {
        return mockNames.has(n.name.text) ? `mock.${n.name.text}` : undefined;
      }
      const base = pathOf(n.expression);
      return base === undefined ? undefined : `${base}.${n.name.text}`;
    }
    if (ts.isElementAccessExpression(n) && ts.isNumericLiteral(n.argumentExpression)) {
      const base = pathOf(n.expression);
      if (base === undefined) return undefined;
      // mock.f[k] is call k
      return /^mock\.[\w$]+$/.test(base) ? `${base}#${n.argumentExpression.text}` : `${base}[${n.argumentExpression.text}]`;
    }
    return undefined;
  }

  function useVar(name: string, kind: VarKind): ATerm {
    vars.set(name, kind);
    if (kind === "num") return { s: `{{${name}}}`, sort: "Num" };
    return { s: smtVarName(name), sort: kind === "bool" ? "Bool" : "Str" };
  }

  function ref(n: ts.Expression): ATerm {
    const p = pathOf(n);
    if (p === undefined) throw new AssumptionError(`unknown input: ${n.getText(sf)}`);
    const r = nodeForVar(schema, p);
    if (r?.path.role === "length") return useVar(p, "num");
    // "<string>.length"
    if (p.endsWith(".length")) {
      const base = p.slice(0, -".length".length);
      if (nodeForVar(schema, base)?.node.kind === "string") {
        return { s: `(str.len ${useVar(base, "str").s})`, sort: "Num" };
      }
    }
    if (!r) throw new AssumptionError(`unknown input: ${n.getText(sf)}`);
    switch (r.node.kind) {
      case "number":
        return useVar(p, "num");
      case "boolean":
        return useVar(p, "bool");
      case "string":
        return useVar(p, "str");
      default:
        throw new AssumptionError(`${n.getText(sf)} is ${r.node.kind}; compare its fields instead`);
    }
  }

  function isNullish(n: ts.Expression): boolean {
    return (
      n.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(n) && n.text === "undefined") ||
      (ts.isVoidExpression(n) && ts.isNumericLiteral(n.expression))
    );
  }

  function presence(n: ts.Expression): string {
    const p = pathOf(n);
    const r = p && nodeForVar(schema, `${p}$present`);
    if (!r || r.node.kind !== "optional") throw new AssumptionError(`${n.getText(sf)} is not optional`);
    return useVar(`${p}$present`, "bool").s;
  }

  function num(t: ATerm): string {
    if (t.sort !== "Num") throw new AssumptionError("expected a number");
    return t.s;
  }

  function bool(t: ATerm): string {
    if (t.sort === "Bool") return t.s;
    if (t.sort === "Num") return `(not (= ${t.s} 0))`;
    return `(not (= ${t.s} ""))`;
  }

  function term(n: ts.Expression): ATerm {
    if (ts.isParenthesizedExpression(n)) return term(n.expression);
    if (ts.isNumericLiteral(n)) {
      const v = Number(n.text);
      if (!Number.isInteger(v)) throw new AssumptionError("only integer literals are supported");
      return { s: `${v}`, sort: "Num" };
    }
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return { s: strLit(n.text), sort: "Str" };
    if (n.kind === ts.SyntaxKind.TrueKeyword) return { s: "true", sort: "Bool" };
    if (n.kind === ts.SyntaxKind.FalseKeyword) return { s: "false", sort: "Bool" };
    if (ts.isPrefixUnaryExpression(n)) {
      if (n.operator === ts.SyntaxKind.ExclamationToken) return { s: `(not ${bool(term(n.operand))})`, sort: "Bool" };
      if (n.operator === ts.SyntaxKind.MinusToken) return { s: `(- ${num(term(n.operand))})`, sort: "Num" };
      throw new AssumptionError(`unsupported operator in ${n.getText(sf)}`);
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "test" && n.arguments.length === 1) {
      const re = n.expression.expression;
      if (ts.isRegularExpressionLiteral(re)) {
        const subject = term(n.arguments[0]!);
        if (subject.sort !== "Str") throw new AssumptionError(`${n.getText(sf)}: strings only`);
        const slash = re.text.lastIndexOf("/");
        const flags = [...re.text.slice(slash + 1)].reduce((a, c) => a | (FLAG_BITS[c] ?? LRE_FLAG.GLOBAL), 0);
        try {
          return { s: regexTestTerm(subject.s, re.text.slice(1, slash), flags), sort: "Bool" };
        } catch (e) {
          throw new AssumptionError(`${re.text}: ${(e as Error).message}`);
        }
      }
    }
    if (ts.isCallExpression(n)) {
      const methods = ["startsWith", "endsWith", "includes"];
      if (!ts.isPropertyAccessExpression(n.expression) || !methods.includes(n.expression.name.text) || n.arguments.length !== 1) {
        throw new AssumptionError(`unsupported call ${n.getText(sf)}; string methods only: ${methods.join(", ")} with one argument`);
      }
      const recv = term(n.expression.expression);
      const arg = term(n.arguments[0]!);
      if (recv.sort !== "Str" || arg.sort !== "Str") throw new AssumptionError(`${n.getText(sf)}: string methods only`);
      switch (n.expression.name.text) {
        case "startsWith":
          return { s: `(str.prefixof ${arg.s} ${recv.s})`, sort: "Bool" };
        case "endsWith":
          return { s: `(str.suffixof ${arg.s} ${recv.s})`, sort: "Bool" };
        case "includes":
          return { s: `(str.contains ${recv.s} ${arg.s})`, sort: "Bool" };
      }
      throw new AssumptionError(`unsupported call ${n.getText(sf)}`);
    }
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      const K = ts.SyntaxKind;
      if (op === K.AmpersandAmpersandToken || op === K.BarBarToken) {
        return { s: `(${op === K.AmpersandAmpersandToken ? "and" : "or"} ${bool(term(n.left))} ${bool(term(n.right))})`, sort: "Bool" };
      }
      const eqOps = [K.EqualsEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.ExclamationEqualsToken];
      if (eqOps.includes(op)) {
        const neg = op === K.ExclamationEqualsEqualsToken || op === K.ExclamationEqualsToken;
        let eq: string;
        if (isNullish(n.right) || isNullish(n.left)) {
          eq = `(not ${presence(isNullish(n.right) ? n.left : n.right)})`;
        } else {
          const a = term(n.left);
          const b = term(n.right);
          if (a.sort !== b.sort) throw new AssumptionError(`cannot compare ${a.sort} with ${b.sort}`);
          eq = `(= ${a.s} ${b.s})`;
        }
        return { s: neg ? `(not ${eq})` : eq, sort: "Bool" };
      }
      const rel: Partial<Record<ts.SyntaxKind, string>> = {
        [K.LessThanToken]: "<",
        [K.LessThanEqualsToken]: "<=",
        [K.GreaterThanToken]: ">",
        [K.GreaterThanEqualsToken]: ">=",
      };
      if (rel[op]) {
        const a = term(n.left);
        const b = term(n.right);
        if (a.sort === "Str" && b.sort === "Str") {
          const strict = op === K.LessThanToken || op === K.GreaterThanToken;
          const [l, r] = op === K.LessThanToken || op === K.LessThanEqualsToken ? [a.s, b.s] : [b.s, a.s];
          return { s: `(${strict ? "str.<" : "str.<="} ${l} ${r})`, sort: "Bool" };
        }
        return { s: `(${rel[op]} ${num(a)} ${num(b)})`, sort: "Bool" };
      }
      const arith: Partial<Record<ts.SyntaxKind, string>> = {
        [K.PlusToken]: "+",
        [K.MinusToken]: "-",
        [K.AsteriskToken]: "*",
        [K.PercentToken]: "mod",
      };
      if (arith[op]) {
        const a = term(n.left);
        const b = term(n.right);
        if (op === K.PlusToken && (a.sort === "Str" || b.sort === "Str")) {
          if (a.sort !== "Str" || b.sort !== "Str") throw new AssumptionError("+ mixes strings and numbers");
          return { s: `(str.++ ${a.s} ${b.s})`, sort: "Str" };
        }
        return { s: `(${arith[op]} ${num(a)} ${num(b)})`, sort: "Num" };
      }
      throw new AssumptionError(`unsupported operator ${n.operatorToken.getText(sf)}`);
    }
    return ref(n);
  }

  const root = term((stmt.expression as ts.ParenthesizedExpression).expression);
  const body = bool(root);
  return {
    vars: [...vars].map(([name, kind]) => ({ name, kind })),
    smt(sort: NumberSort): string {
      // numbers are integers in assumptions; bit-vector queries convert
      return body.replace(/\{\{([^}]+)\}\}/g, (_m, name: string) => {
        const v = smtVarName(name);
        if (sort === "BV") return `(ite (bvslt ${v} (_ bv0 64)) (- (bv2int ${v}) ${TWO64}) (bv2int ${v}))`;
        if (sort === "Real") return `(to_int ${v})`;
        return v;
      });
    },
  };
}
