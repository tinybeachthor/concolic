// Name-based static call graph, for steering exploration toward a source
// range: how many calls away is each function from code in the range.
// Callees are matched by name across files (no type checking), which
// over-approximates edges; that only makes some distances too small.
import { readFileSync } from "node:fs";
import ts from "typescript";

export interface FunctionInfo {
  file: string;
  name: string;
  /** 1-based, inclusive */
  startLine: number;
  endLine: number;
  /** names called inside (identifiers and property names) */
  calls: Set<string>;
}

export function functionsIn(file: string): FunctionInfo[] {
  let src: string;
  try {
    src = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const out: FunctionInfo[] = [];
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const visit = (n: ts.Node, current?: FunctionInfo): void => {
    let fn = current;
    let name: string | undefined;
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) name = n.name.getText(sf);
    else if (ts.isVariableDeclaration(n) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
      name = n.name.getText(sf);
    } else if (ts.isPropertyAssignment(n) && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
      name = n.name.getText(sf);
    }
    if (name) {
      fn = { file, name, startLine: lineOf(n.getStart(sf)), endLine: lineOf(n.getEnd()), calls: new Set() };
      out.push(fn);
    }
    if (fn && ts.isCallExpression(n)) {
      const c = n.expression;
      if (ts.isIdentifier(c)) fn.calls.add(c.text);
      else if (ts.isPropertyAccessExpression(c)) fn.calls.add(c.name.text);
    }
    ts.forEachChild(n, (c) => visit(c, fn));
  };
  visit(sf);
  return out;
}

/**
 * Call distance from each function to the range: 0 for functions that
 * overlap it, 1 for their callers, and so on. Keyed by function object.
 */
export function callDistances(
  files: string[],
  target: { file: string; startLine: number; endLine: number },
): Map<FunctionInfo, number> {
  const fns = files.flatMap((f) => functionsIn(f));
  const dist = new Map<FunctionInfo, number>();
  let frontier = fns.filter((f) => f.file === target.file && f.startLine <= target.endLine && f.endLine >= target.startLine);
  for (const f of frontier) dist.set(f, 0);
  for (let d = 1; frontier.length; d++) {
    const names = new Set(frontier.map((f) => f.name));
    frontier = fns.filter((f) => !dist.has(f) && [...f.calls].some((c) => names.has(c)));
    for (const f of frontier) dist.set(f, d);
  }
  return dist;
}

/** the innermost function containing `line` of `file` */
export function functionAt(fns: Iterable<FunctionInfo>, file: string, line: number): FunctionInfo | undefined {
  let best: FunctionInfo | undefined;
  for (const f of fns) {
    if (f.file !== file || line < f.startLine || line > f.endLine) continue;
    if (!best || f.endLine - f.startLine < best.endLine - best.startLine) best = f;
  }
  return best;
}
