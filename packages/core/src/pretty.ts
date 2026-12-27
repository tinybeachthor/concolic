// Renders symbolic expressions as JS-like source text for reports, using
// parameter names instead of internal variable names.
import type { TargetSchema } from "../../frontend/src/index.ts";
import { displayName } from "./inputs.ts";
import { regexFlagString } from "./regex.ts";
import { SymKind, SymOp, toNumber, type SymNumber, type SymTrace } from "./sym.ts";

const BIN: Partial<Record<number, string>> = {
  [SymOp.ADD]: "+", [SymOp.SUB]: "-", [SymOp.MUL]: "*", [SymOp.DIV]: "/", [SymOp.MOD]: "%", [SymOp.POW]: "**",
  [SymOp.SHL]: "<<", [SymOp.SAR]: ">>", [SymOp.SHR]: ">>>", [SymOp.BAND]: "&", [SymOp.BOR]: "|", [SymOp.BXOR]: "^",
  [SymOp.LT]: "<", [SymOp.LE]: "<=", [SymOp.GT]: ">", [SymOp.GE]: ">=",
  [SymOp.EQ]: "==", [SymOp.NE]: "!=", [SymOp.SEQ]: "===", [SymOp.SNE]: "!==",
};

const MAX_LEN = 400;

export function prettyExpr(trace: SymTrace, id: number, schema: TargetSchema, envKeys?: unknown[]): string {
  const memo = new Map<number, string>();
  const p = (i: number, top = false): string => {
    const hit = memo.get(i);
    if (hit !== undefined) return hit;
    const s = render(i, top);
    memo.set(i, s);
    return s;
  };
  const render = (i: number, top: boolean): string => {
    const n = trace.nodes[i];
    if (!n) return "?";
    const [op, kind, a, b, c] = n;
    const bin = BIN[op];
    if (bin) {
      const s = `${p(a)} ${bin} ${p(b)}`;
      return top ? s : `(${s})`;
    }
    switch (op) {
      case SymOp.VAR: {
        const v = trace.vars[a];
        if (!v) return "?";
        const name = displayName(schema, v.name, envKeys);
        return name.endsWith("$present") ? `(${name.slice(0, -8)} !== undefined)` : name;
      }
      case SymOp.NUM:
        return String(toNumber(c as SymNumber));
      case SymOp.BOOL:
        return toNumber(c as SymNumber) ? "true" : "false";
      case SymOp.STR:
        return JSON.stringify(trace.strs?.[toNumber(c as SymNumber)] ?? "?");
      case SymOp.NEG:
        return `-${p(a)}`;
      case SymOp.TONUM: {
        const inner = trace.nodes[a];
        return inner && inner[1] === SymKind.NUM ? p(a, top) : `Number(${p(a, true)})`;
      }
      case SymOp.BNOT:
        return `~${p(a)}`;
      case SymOp.LNOT:
        return `!${p(a)}`;
      case SymOp.STRLEN:
        return `${p(a)}.length`;
      case SymOp.STRAT:
        return `${p(a)}.charAt(${p(b, true)})`;
      case SymOp.STRIDX:
        return `${p(a)}[${p(b, true)}]`;
      case SymOp.ISDIGITS:
        return `/^\\d+$/.test(${p(a, true)})`;
      case SymOp.AT:
        return `${p(a)}.at(${p(b, true)})`;
      case SymOp.CHARCODE:
        return `${p(a)}.charCodeAt(${p(b, true)})`;
      case SymOp.INDEXOF:
      case SymOp.LASTINDEXOF:
      case SymOp.SLICE:
      case SymOp.SUBSTRING: {
        const pair = trace.nodes[b];
        const args = pair ? [p(pair[2], true), p(pair[3], true)] : ["?"];
        const name =
          op === SymOp.INDEXOF ? "indexOf" : op === SymOp.LASTINDEXOF ? "lastIndexOf" : op === SymOp.SLICE ? "slice" : "substring";
        if (op === SymOp.INDEXOF && args[1] === "0") args.pop();
        if (op === SymOp.LASTINDEXOF && args[1] === `${p(a)}.length`) args.pop();
        return `${p(a)}.${name}(${args.join(", ")})`;
      }
      case SymOp.LOWER:
        return `${p(a)}.toLowerCase()`;
      case SymOp.UPPER:
        return `${p(a)}.toUpperCase()`;
      case SymOp.RETEST: {
        const pair = trace.nodes[b];
        const cOf = (i: number) => {
          const x = trace.nodes[i];
          return x ? toNumber(x[4] as SymNumber) : NaN;
        };
        const src = pair ? trace.strs?.[cOf(pair[2])] : undefined;
        const flags = pair ? regexFlagString(cOf(pair[3])) : "";
        return `/${src ?? "?"}/${flags}.test(${p(a, true)})`;
      }
      case SymOp.INCLUDES:
        return `${p(a)}.includes(${p(b, true)})`;
      case SymOp.STARTS:
        return `${p(a)}.startsWith(${p(b, true)})`;
      case SymOp.ENDS:
        return `${p(a)}.endsWith(${p(b, true)})`;
      case SymOp.TOSTR:
        return `String(${p(a, true)})`;
      case SymOp.FROMCHARCODE:
        return `String.fromCharCode(${p(a, true)})`;
      case SymOp.STRTOINT:
        return `Number(${p(a, true)})`;
      case SymOp.PARSEINT:
        return `parseInt(${p(a, true)})`;
      case SymOp.FLOOR:
        return `Math.floor(${p(a, true)})`;
      case SymOp.CEIL:
        return `Math.ceil(${p(a, true)})`;
      case SymOp.TRUNC:
        return `Math.trunc(${p(a, true)})`;
      case SymOp.ABS:
        return `Math.abs(${p(a, true)})`;
      case SymOp.MIN:
        return `Math.min(${p(a, true)}, ${p(b, true)})`;
      case SymOp.MAX:
        return `Math.max(${p(a, true)}, ${p(b, true)})`;
      default:
        return `op${op}(${p(a, true)}, ${p(b, true)})`;
    }
  };
  const out = p(id, true);
  return out.length > MAX_LEN ? out.slice(0, MAX_LEN) + "…" : out;
}

/** Condition as it held on a path: `cond` or `!(cond)`. */
export function prettyBranch(trace: SymTrace, node: number, taken: boolean, schema: TargetSchema, envKeys?: unknown[]): string {
  const e = prettyExpr(trace, node, schema, envKeys);
  return taken ? e : `!(${e})`;
}
