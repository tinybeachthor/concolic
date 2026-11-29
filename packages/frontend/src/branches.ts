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
  /**
   * lines only the false [0] / true [1] side leads into (then/else blocks,
   * ternary arms, loop body, right operand of && / ||, case body)
   */
  guards: [LineRange | undefined, LineRange | undefined];
}

export type LineRange = [first: number, last: number];

export function staticBranches(file: string): StaticBranch[] {
  const src = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const out: StaticBranch[] = [];
  const short = (n: ts.Node) => {
    const t = n.getText(sf).replace(/\s+/g, " ");
    return t.length > 80 ? t.slice(0, 79) + "…" : t;
  };
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const range = (n: ts.Node | LineRange | undefined): LineRange | undefined => {
    if (!n || Array.isArray(n)) return n;
    return [lineOf(n.getStart(sf)), lineOf(n.getEnd())];
  };
  type Guard = ts.Node | LineRange | undefined;
  const add = (cond: ts.Node, kind: BranchKind, fn: string | undefined, onFalse?: Guard, onTrue?: Guard) => {
    const s = sf.getLineAndCharacterOfPosition(cond.getStart(sf));
    const e = sf.getLineAndCharacterOfPosition(cond.getEnd());
    out.push({
      file,
      line: s.line + 1,
      column: s.character + 1,
      endLine: e.line + 1,
      kind,
      text: short(cond),
      fn,
      guards: [range(onFalse), range(onTrue)],
    });
  };
  const visit = (n: ts.Node, fn?: string): void => {
    let name = fn;
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) name = n.name.getText(sf);
    else if (ts.isVariableDeclaration(n) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
      name = n.name.getText(sf);
    }
    if (ts.isIfStatement(n)) add(n.expression, "if", name, n.elseStatement, n.thenStatement);
    else if (ts.isConditionalExpression(n)) add(n.condition, "ternary", name, n.whenFalse, n.whenTrue);
    else if (ts.isWhileStatement(n) || ts.isDoStatement(n)) add(n.expression, "loop", name, undefined, n.statement);
    else if (ts.isForStatement(n) && n.condition) add(n.condition, "loop", name, undefined, n.statement);
    else if (ts.isCaseClause(n)) {
      const body = n.statements;
      const block: LineRange | undefined = body.length ? [lineOf(body[0]!.getStart(sf)), lineOf(body[body.length - 1]!.getEnd())] : undefined;
      add(n.expression, "case", name, undefined, block);
    } else if (ts.isBinaryExpression(n)) {
      const k = n.operatorToken.kind;
      if (k === ts.SyntaxKind.AmpersandAmpersandToken) add(n.left, "and", name, undefined, n.right);
      else if (k === ts.SyntaxKind.BarBarToken) add(n.left, "or", name, n.right, undefined);
      else if (k === ts.SyntaxKind.QuestionQuestionToken) add(n.left, "nullish", name);
    }
    ts.forEachChild(n, (c) => visit(c, name));
  };
  visit(sf);
  return out;
}

/** a stretch of source (1-based lines and columns; the end is exclusive) */
export interface SourceRange {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

/** a loop statement */
export interface StaticLoop extends SourceRange {
  /** its condition (`for`, `while` and `do`) */
  condition?: SourceRange;
}

/** Every loop statement of a file, outer loops before the ones they contain. */
export function staticLoops(file: string): StaticLoop[] {
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const range = (n: ts.Node): SourceRange => {
    const s = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    const e = sf.getLineAndCharacterOfPosition(n.getEnd());
    return { line: s.line + 1, column: s.character + 1, endLine: e.line + 1, endColumn: e.character + 1 };
  };
  const out: StaticLoop[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isIterationStatement(n, false)) {
      const cond = ts.isForStatement(n) ? n.condition : ts.isWhileStatement(n) || ts.isDoStatement(n) ? n.expression : undefined;
      out.push({ ...range(n), ...(cond ? { condition: range(cond) } : {}) });
    }
    ts.forEachChild(n, visit);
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
