// Assumptions: constraints an operator or agent puts on inputs, written as
// TypeScript expressions over parameter names, e.g.
//   order.items.length > 2 && order.id.startsWith("ord_")
//   order.coupon !== undefined
//   mock.loadLimits[0].tier === "pro"        (value returned by call 0)
// They are parsed with the TypeScript parser and compiled to SMT-LIB; every
// solver query then includes them.
import ts from "typescript";
import type { TargetSchema } from "../../frontend/src/index.ts";
import { isAmbiguousPath, nodeForVar } from "./inputs.ts";
import type { Atom, NumOp } from "./refine.ts";
import { LRE_FLAG, RegexUnsupported, regexFlagString, regexTestTerm } from "./regex.ts";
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
  /**
   * The expression as facts about single variables whose conjunction is
   * exactly it, so the refinement pass can read it; undefined if it is more
   * than that.
   */
  atoms(sort: NumberSort): Atom[] | undefined;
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
    // "<map or set>.size" names the size variable
    const size = p.endsWith(".size") ? `${p.slice(0, -".size".length)}$size` : undefined;
    if (!r && size && nodeForVar(schema, size)) return useVar(size, "num");
    // "<string>.length"
    if (p.endsWith(".length")) {
      const base = p.slice(0, -".length".length);
      if (nodeForVar(schema, base)?.node.kind === "string") {
        return { s: `(str.len ${useVar(base, "str").s})`, sort: "Num" };
      }
    }
    if (!r && isAmbiguousPath(schema, p)) {
      throw new AssumptionError(`${n.getText(sf)} is typed differently by the alternatives of a union: it cannot be assumed on`);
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

  /** an integer literal, possibly negated */
  function intOf(n: ts.Expression): number | undefined {
    if (ts.isParenthesizedExpression(n)) return intOf(n.expression);
    if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken) {
      const x = intOf(n.operand);
      return x === undefined ? undefined : x === 0 ? 0 : -x;
    }
    if (!ts.isNumericLiteral(n)) return undefined;
    const x = Number(n.text);
    return Number.isSafeInteger(x) ? x : undefined;
  }

  /** what `n` stands for: a variable's value, or a string's length */
  function subjectOf(n: ts.Expression): { v: string; kind: "num" | "len" | "str" | "bool" } | undefined {
    if (ts.isParenthesizedExpression(n)) return subjectOf(n.expression);
    const p = pathOf(n);
    if (p === undefined) return undefined;
    const r = nodeForVar(schema, p);
    if (r?.path.role === "length") return { v: p, kind: "num" };
    if (p.endsWith(".length")) {
      const base = p.slice(0, -".length".length);
      if (nodeForVar(schema, base)?.node.kind === "string") return { v: base, kind: "len" };
    }
    const kind = r?.node.kind;
    return kind === "number" ? { v: p, kind: "num" } : kind === "string" ? { v: p, kind: "str" } : kind === "boolean" ? { v: p, kind: "bool" } : undefined;
  }

  /** the atoms equivalent to `n` being truthy (`want`) */
  function atomsOf(n: ts.Expression, want: boolean, real: boolean): Atom[] | undefined {
    const K = ts.SyntaxKind;
    if (ts.isParenthesizedExpression(n)) return atomsOf(n.expression, want, real);
    if (n.kind === K.TrueKeyword) return want ? [] : undefined;
    if (ts.isPrefixUnaryExpression(n) && n.operator === K.ExclamationToken) return atomsOf(n.operand, !want, real);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.arguments.length === 1) {
      const method = n.expression.name.text;
      const callee = n.expression.expression;
      // whole numbers are what an integer variable holds
      if (ts.isIdentifier(callee) && callee.text === "Number") return want && !real ? [] : undefined;
      const s = subjectOf(callee);
      const arg = n.arguments[0]!;
      if (s?.kind !== "str" || !ts.isStringLiteralLike(arg)) return undefined;
      const op =
        method === "startsWith" ? (want ? "prefix" : "notPrefix")
        : method === "endsWith" ? (want ? "suffix" : "notSuffix")
        : method === "includes" ? (want ? "contains" : "notContains")
        : undefined;
      return op && [{ kind: "str", v: s.v, op, s: arg.text }];
    }
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      if (op === (want ? K.AmpersandAmpersandToken : K.BarBarToken)) {
        const a = atomsOf(n.left, want, real);
        const b = a && atomsOf(n.right, want, real);
        return b && [...a, ...b];
      }
      const equality = [K.EqualsEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.ExclamationEqualsToken];
      if (equality.includes(op)) {
        const eq = want === (op === K.EqualsEqualsEqualsToken || op === K.EqualsEqualsToken);
        if (isNullish(n.right) || isNullish(n.left)) {
          const p = pathOf(isNullish(n.right) ? n.left : n.right);
          return p === undefined ? undefined : [{ kind: "bool", v: `${p}$present`, val: !eq }];
        }
        for (const [x, y] of [[n.left, n.right], [n.right, n.left]] as const) {
          const s = subjectOf(x);
          if (!s) continue;
          const c = intOf(y);
          if ((s.kind === "num" || s.kind === "len") && c !== undefined) return [{ kind: s.kind, v: s.v, op: eq ? "=" : "!=", c }];
          if (s.kind === "str" && ts.isStringLiteralLike(y)) return [{ kind: "str", v: s.v, op: eq ? "eq" : "ne", s: y.text }];
          if (s.kind === "bool" && (y.kind === K.TrueKeyword || y.kind === K.FalseKeyword)) {
            return [{ kind: "bool", v: s.v, val: eq === (y.kind === K.TrueKeyword) }];
          }
        }
        return undefined;
      }
      const compare: Partial<Record<ts.SyntaxKind, [NumOp, NumOp, NumOp]>> = {
        // operator, its negation, its mirror image
        [K.LessThanToken]: ["<", ">=", ">"],
        [K.LessThanEqualsToken]: ["<=", ">", ">="],
        [K.GreaterThanToken]: [">", "<=", "<"],
        [K.GreaterThanEqualsToken]: [">=", "<", "<="],
      };
      const ops = compare[op];
      if (!ops) return undefined;
      const negated: Record<string, NumOp> = { "<": ">=", "<=": ">", ">": "<=", ">=": "<" };
      for (const [x, y, o] of [[n.left, n.right, ops[0]], [n.right, n.left, ops[2]]] as const) {
        const s = subjectOf(x);
        const c = intOf(y);
        if ((s?.kind === "num" || s?.kind === "len") && c !== undefined) {
          return [{ kind: s.kind, v: s.v, op: want ? o : negated[o]!, c }];
        }
      }
      return undefined;
    }
    const s = subjectOf(n);
    if (s?.kind === "bool") return [{ kind: "bool", v: s.v, val: want }];
    if (s?.kind === "num" || s?.kind === "len") return [{ kind: s.kind, v: s.v, op: want ? "!=" : "=", c: 0 }];
    if (s?.kind === "str") return [{ kind: "str", v: s.v, op: want ? "ne" : "eq", s: "" }];
    return undefined;
  }

  /** Number.isInteger(x), Number.isFinite(x) and /re/.test(s) */
  function builtin(n: ts.CallExpression): ATerm | undefined {
    const callee = n.expression;
    if (!ts.isPropertyAccessExpression(callee) || n.arguments.length !== 1) return undefined;
    const name = callee.name.text;
    const on = callee.expression;
    if (ts.isIdentifier(on) && on.text === "Number" && !paramIndex.has("Number") && (name === "isInteger" || name === "isFinite")) {
      const s = subjectOf(n.arguments[0]!);
      if (s?.kind !== "num") throw new AssumptionError(`${n.getText(sf)}: an input number only`);
      useVar(s.v, "num");
      return { s: name === "isInteger" ? `{{int:${s.v}}}` : "true", sort: "Bool" };
    }
    if (name === "test" && ts.isRegularExpressionLiteral(on)) {
      const subject = term(n.arguments[0]!);
      if (subject.sort !== "Str") throw new AssumptionError(`${n.getText(sf)}: strings only`);
      const slash = on.text.lastIndexOf("/");
      const flags = Object.values(LRE_FLAG)
        .filter((bit) => on.text.slice(slash + 1).includes(regexFlagString(bit)))
        .reduce((a: number, b) => a | b, 0);
      try {
        return { s: regexTestTerm(subject.s, on.text.slice(1, slash), flags), sort: "Bool" };
      } catch (e) {
        if (e instanceof RegexUnsupported) throw new AssumptionError(`${n.getText(sf)}: ${e.message}`);
        throw e;
      }
    }
    return undefined;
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
      const known = builtin(n);
      if (known) return known;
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
        [K.PercentToken]: "%",
      };
      if (arith[op]) {
        const a = term(n.left);
        const b = term(n.right);
        if (op === K.PercentToken) {
          // JS %: the result has the sign of the dividend
          const [x, y] = [num(a), num(b)];
          return { s: `(ite (>= ${x} 0) (mod ${x} (abs ${y})) (- (mod (- ${x}) (abs ${y}))))`, sort: "Num" };
        }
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

  const parsed = (stmt.expression as ts.ParenthesizedExpression).expression;
  const root = term(parsed);
  const body = bool(root);
  return {
    vars: [...vars].map(([name, kind]) => ({ name, kind })),
    atoms(sort: NumberSort): Atom[] | undefined {
      return sort === "BV" ? undefined : atomsOf(parsed, true, sort === "Real");
    },
    smt(sort: NumberSort): string {
      // numbers are integers in assumptions; bit-vector queries convert
      return body.replace(/\{\{([^}]+)\}\}/g, (_m, name: string) => {
        if (name.startsWith("int:")) return sort === "Real" ? `(is_int ${smtVarName(name.slice(4))})` : "true";
        const v = smtVarName(name);
        if (sort === "BV") return `(ite (bvslt ${v} (_ bv0 64)) (- (bv2int ${v}) ${TWO64}) (bv2int ${v}))`;
        if (sort === "Real") return `(to_int ${v})`;
        return v;
      });
    },
  };
}
