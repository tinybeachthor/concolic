// The constants written in a source file, for mutating inputs: what a program
// compares its input with is usually spelled out in it.
import { readFileSync } from "node:fs";
import ts from "typescript";

export interface Constant {
  value: string | number;
  /** 1-based */
  line: number;
}

/** longer literals are messages and data, not tokens */
const MAX_TOKEN = 64;

/** the literal stretches of a regex body; characters of a class come singly */
export function regexTokens(source: string): string[] {
  const out: string[] = [];
  const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", f: "\f", v: "\v", 0: "\0" };
  let run = "";
  let inClass = false;
  const end = () => {
    if (run) out.push(run);
    run = "";
  };
  for (let i = 0; i < source.length; i++) {
    let c = source[i]!;
    if (c === "\\") {
      const e = source[++i] ?? "";
      const hex = /^(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4}))/.exec(source.slice(i));
      if (hex) {
        c = String.fromCharCode(parseInt((hex[1] ?? hex[2])!, 16));
        i += hex[0].length - 1;
      } else if (e in escapes) c = escapes[e]!;
      // \d, \w, \b and the like stand for no one character
      else if (/[A-Za-z0-9]/.test(e)) {
        end();
        continue;
      } else c = e;
    } else if (inClass) {
      if (c === "]") {
        inClass = false;
        continue;
      }
      if (c === "-" || (c === "^" && source[i - 1] === "[")) continue;
    } else if (c === "[") {
      end();
      inClass = true;
      continue;
    } else if (c === "{") {
      // a repetition count
      const rep = /^\{\d+(?:,\d*)?\}/.exec(source.slice(i));
      if (rep) {
        end();
        i += rep[0].length - 1;
        continue;
      }
    } else if (c === "(") {
      end();
      const group = /^\(\?(?::|=|!|<=|<!|<[^>]*>)/.exec(source.slice(i));
      if (group) i += group[0].length - 1;
      continue;
    } else if ("^$.*+?)|".includes(c)) {
      end();
      continue;
    }
    run += c;
    if (inClass) end();
  }
  end();
  return out;
}

export function constants(file: string): Constant[] {
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const out: Constant[] = [];
  const seen = new Set<string>();
  const add = (value: string | number, n: ts.Node) => {
    if (typeof value === "string" ? !value || value.length > MAX_TOKEN : !Number.isFinite(value)) return;
    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const key = `${typeof value} ${line} ${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ value, line });
  };
  const visit = (n: ts.Node): void => {
    // module paths and types are not what the code compares data with
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isTypeNode(n)) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require") return;
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) add(n.text, n);
    else if (ts.isNumericLiteral(n)) {
      const v = Number(n.text);
      add(v, n);
      // character codes are compared as often as characters
      if (Number.isInteger(v) && v >= 32 && v <= 126) add(String.fromCharCode(v), n);
    } else if (ts.isRegularExpressionLiteral(n)) {
      for (const t of regexTokens(n.text.slice(1, n.text.lastIndexOf("/")))) add(t, n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
