// Static list of branch points in a TypeScript file, so coverage can show
// conditions that no run has reached yet (the engine only reports branches
// it executes).
import { readFileSync } from "node:fs";
import ts from "typescript";

export type BranchKind = "if" | "ternary" | "and" | "or" | "nullish" | "loop" | "case";

export interface StaticBranch {
  file: string;
  /** 1-based */
  line: number;
  column: number;
  endLine: number;
  kind: BranchKind;
  /** condition text, shortened */
  text: string;
  /** enclosing function name, if any */
  fn?: string;
}

export function staticBranches(file: string): StaticBranch[] {
  const src = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const out: StaticBranch[] = [];
  const short = (n: ts.Node) => {
    const t = n.getText(sf).replace(/\s+/g, " ");
    return t.length > 80 ? t.slice(0, 79) + "…" : t;
  };
  const add = (cond: ts.Node, kind: BranchKind, fn?: string) => {
    const s = sf.getLineAndCharacterOfPosition(cond.getStart(sf));
    const e = sf.getLineAndCharacterOfPosition(cond.getEnd());
    out.push({ file, line: s.line + 1, column: s.character + 1, endLine: e.line + 1, kind, text: short(cond), fn });
  };
  const visit = (n: ts.Node, fn?: string): void => {
    let name = fn;
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) name = n.name.getText(sf);
    else if (ts.isVariableDeclaration(n) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
      name = n.name.getText(sf);
    }
    if (ts.isIfStatement(n)) add(n.expression, "if", name);
    else if (ts.isConditionalExpression(n)) add(n.condition, "ternary", name);
    else if (ts.isWhileStatement(n) || ts.isDoStatement(n)) add(n.expression, "loop", name);
    else if (ts.isForStatement(n) && n.condition) add(n.condition, "loop", name);
    else if (ts.isCaseClause(n)) add(n.expression, "case", name);
    else if (ts.isBinaryExpression(n)) {
      const k = n.operatorToken.kind;
      if (k === ts.SyntaxKind.AmpersandAmpersandToken) add(n.left, "and", name);
      else if (k === ts.SyntaxKind.BarBarToken) add(n.left, "or", name);
      else if (k === ts.SyntaxKind.QuestionQuestionToken) add(n.left, "nullish", name);
    }
    ts.forEachChild(n, (c) => visit(c, name));
  };
  visit(sf);
  return out;
}

/** The source line `line` (1-based) of `file`, trimmed. */
export function sourceLine(file: string, line: number): string {
  try {
    return (readFileSync(file, "utf8").split("\n")[line - 1] ?? "").trim();
  } catch {
    return "";
  }
}
