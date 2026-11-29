// Finds validation schemas (zod and libraries like it) that describe a
// target's parameters: calls in the target that validate a parameter or one
// of its properties, and parameter types inferred from a schema.
import path from "node:path";
import ts from "typescript";

export interface ValidatorRef {
  /** parameter index, and the properties from it to the validated value */
  param: number;
  path: string[];
  /** module in which `expr` evaluates to the schema, at module level */
  module: string;
  expr: string;
  /** how reports name it */
  name: string;
  /** "call": the target validates; "type": the parameter type says callers do */
  how: "call" | "type";
  /** the validating call in the target's source (1-based lines) */
  at?: { file: string; startLine: number; endLine: number };
}

const PARSE_METHODS = new Set(["parse", "safeParse", "parseAsync", "safeParseAsync"]);
/** `v.parse(Schema, value)` style functions */
const PARSE_FUNCTIONS = new Set([...PARSE_METHODS, "is", "assert"]);
const INFER_TYPES = new Set(["infer", "input", "output", "Infer", "InferInput", "InferOutput", "Static", "StaticDecode", "TypeOf"]);

type Slot = { param: number; path: string[] };

/** `e` without wrappers that keep its value */
function unwrap(e: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isSatisfiesExpression(e) ||
    ts.isTypeAssertionExpression(e) ||
    ts.isAwaitExpression(e)
  ) {
    e = e.expression;
  }
  return e;
}

class Finder {
  readonly checker: ts.TypeChecker;
  readonly fn: ts.SignatureDeclaration;
  readonly refs: ValidatorRef[] = [];
  /** symbols of parameters and of names destructured from them */
  readonly slots = new Map<ts.Symbol, Slot>();

  constructor(checker: ts.TypeChecker, fn: ts.SignatureDeclaration) {
    this.checker = checker;
    this.fn = fn;
    fn.parameters.forEach((p, i) => this.bind(p.name, { param: i, path: [] }));
  }

  bind(name: ts.BindingName, slot: Slot): void {
    if (ts.isIdentifier(name)) {
      const sym = this.checker.getSymbolAtLocation(name);
      if (sym) this.slots.set(sym, slot);
    } else if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) {
        const key = el.propertyName ?? el.name;
        if (el.dotDotDotToken || !(ts.isIdentifier(key) || ts.isStringLiteral(key))) continue;
        this.bind(el.name, { param: slot.param, path: [...slot.path, key.text] });
      }
    }
  }

  /** the parameter (and properties) `e` reads */
  slotOf(e: ts.Expression, depth = 0): Slot | undefined {
    e = unwrap(e);
    if (ts.isIdentifier(e)) {
      const sym = this.checker.getSymbolAtLocation(e);
      if (!sym) return undefined;
      const slot = this.slots.get(sym);
      if (slot) return slot;
      // const body = req.body
      const d = sym.valueDeclaration;
      if (depth < 3 && d && ts.isVariableDeclaration(d) && d.initializer && isConst(d)) return this.slotOf(d.initializer, depth + 1);
      return undefined;
    }
    let object: ts.Expression;
    let key: string;
    if (ts.isPropertyAccessExpression(e)) [object, key] = [e.expression, e.name.text];
    else if (ts.isElementAccessExpression(e) && ts.isStringLiteral(e.argumentExpression)) [object, key] = [e.expression, e.argumentExpression.text];
    else return undefined;
    const base = this.slotOf(object, depth);
    return base && { param: base.param, path: [...base.path, key] };
  }

  isSchema(e: ts.Expression): boolean {
    const t = this.checker.getTypeAtLocation(e);
    const has = (n: string) => !!t.getProperty(n);
    return has("~standard") || (has("parse") && has("safeParse")) || (has("_def") && has("_parse"));
  }

  /** `x.compile(S)` / `TypeCompiler.Compile(S)`, directly or through a const */
  compiled(e: ts.Expression, depth = 0): ts.Expression | undefined {
    e = unwrap(e);
    if (ts.isIdentifier(e)) {
      const d = this.checker.getSymbolAtLocation(e)?.valueDeclaration;
      return depth < 2 && d && ts.isVariableDeclaration(d) && d.initializer ? this.compiled(d.initializer, depth + 1) : undefined;
    }
    if (!ts.isCallExpression(e) || !e.arguments.length || !ts.isPropertyAccessExpression(e.expression)) return undefined;
    const method = e.expression.name.text;
    if (method !== "compile" && method !== "Compile") return undefined;
    const receiver = this.checker.typeToString(this.checker.getTypeAtLocation(e.expression.expression));
    const text = e.expression.expression.getText();
    return /ajv|TypeCompiler/i.test(receiver) || /ajv|TypeCompiler/i.test(text) ? e.arguments[0] : undefined;
  }

  /** the schema and the value of a validating call */
  validation(call: ts.CallExpression): { schema: ts.Expression; value: ts.Expression } | undefined {
    const callee = unwrap(call.expression);
    const [first, second] = call.arguments;
    if (!first) return undefined;
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      const receiver = callee.expression;
      if (second && /(^|\.)Value$/.test(receiver.getText()) && /^(Check|Parse|Decode)$/.test(method)) return { schema: first, value: second };
      if (method === "Check") {
        const s = this.compiled(receiver);
        if (s) return { schema: s, value: first };
      }
      if (second && PARSE_FUNCTIONS.has(method) && this.isSchema(first)) return { schema: first, value: second };
      if (PARSE_METHODS.has(method) && this.isSchema(receiver)) return { schema: receiver, value: first };
    }
    if (ts.isIdentifier(callee) && second && PARSE_FUNCTIONS.has(callee.text) && this.isSchema(first)) return { schema: first, value: second };
    const compiled = this.compiled(callee);
    if (compiled) return { schema: compiled, value: first };
    // ArkType: the schema is called
    const t = this.checker.getTypeAtLocation(callee);
    if (t.getCallSignatures().length && t.getProperty("~standard")) return { schema: callee, value: first };
    return undefined;
  }

  /** a module and an expression that gives the schema at its top level */
  locate(e: ts.Expression): { module: string; expr: string; name: string } | undefined {
    e = unwrap(e);
    if (ts.isIdentifier(e)) {
      let sym = this.checker.getSymbolAtLocation(e);
      if (sym && sym.flags & ts.SymbolFlags.Alias) sym = this.checker.getAliasedSymbol(sym);
      const d = sym?.valueDeclaration;
      if (d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name)) {
        if (isTopLevel(d)) return usable(d.getSourceFile(), d.name.text, d.name.text);
        const found = d.initializer && this.locate(d.initializer);
        return found ? { ...found, name: e.text } : undefined;
      }
    }
    if (!this.moduleLevel(e)) return undefined;
    const text = e.getText();
    const name = text.length > 40 ? `${text.slice(0, 39).replace(/\s+/g, " ")}…` : text;
    return usable(e.getSourceFile(), text, name);
  }

  /** every name `e` uses is declared at module level, globally, or inside `e` */
  moduleLevel(e: ts.Node): boolean {
    let ok = true;
    const visit = (n: ts.Node) => {
      if (!ok || ts.isTypeNode(n)) return;
      if (ts.isIdentifier(n)) {
        const p = n.parent;
        if ((ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n)) return;
        const sym = ts.isShorthandPropertyAssignment(p) ? this.checker.getShorthandAssignmentValueSymbol(p) : this.checker.getSymbolAtLocation(n);
        const d = sym?.declarations?.[0];
        if (!d) return;
        const inside = d.getSourceFile() === e.getSourceFile() && d.pos >= e.pos && d.end <= e.end;
        const global = d.getSourceFile().isDeclarationFile && !ts.isImportSpecifier(d);
        if (!inside && !global && !isTopLevel(d)) ok = false;
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(e);
    return ok;
  }

  add(schema: ts.Expression, slot: Slot, how: ValidatorRef["how"], at?: ts.Node): void {
    const found = this.locate(schema);
    if (!found) return;
    if (this.refs.some((r) => r.module === found.module && r.expr === found.expr && r.param === slot.param && r.path.join() === slot.path.join() && r.how === how)) return;
    const ref: ValidatorRef = { ...slot, ...found, how };
    if (at) {
      const sf = at.getSourceFile();
      ref.at = {
        file: path.resolve(sf.fileName),
        startLine: sf.getLineAndCharacterOfPosition(at.getStart()).line + 1,
        endLine: sf.getLineAndCharacterOfPosition(at.getEnd()).line + 1,
      };
    }
    this.refs.push(ref);
  }

  calls(): void {
    const body = (this.fn as ts.FunctionLikeDeclaration).body;
    if (!body) return;
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const v = this.validation(n);
        const slot = v && this.slotOf(v.value);
        if (v && slot) this.add(v.schema, slot, "call", n);
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
  }

  /** `z.infer<typeof S>`, directly or through a type alias */
  types(): void {
    const schemaOf = (t: ts.TypeNode, depth: number): ts.EntityName | undefined => {
      if (ts.isTypeQueryNode(t)) {
        const n = t.exprName; // ArkType: typeof S.infer
        return ts.isQualifiedName(n) && n.right.text === "infer" ? n.left : undefined;
      }
      if (!ts.isTypeReferenceNode(t)) return undefined;
      const name = ts.isQualifiedName(t.typeName) ? t.typeName.right.text : t.typeName.text;
      const arg = t.typeArguments?.[0];
      if (INFER_TYPES.has(name) && arg && ts.isTypeQueryNode(arg)) return arg.exprName;
      let sym = this.checker.getSymbolAtLocation(t.typeName);
      if (sym && sym.flags & ts.SymbolFlags.Alias) sym = this.checker.getAliasedSymbol(sym);
      const d = sym?.declarations?.[0];
      return depth < 3 && d && ts.isTypeAliasDeclaration(d) ? schemaOf(d.type, depth + 1) : undefined;
    };
    this.fn.parameters.forEach((p, i) => {
      const entity = p.type && schemaOf(p.type, 0);
      if (!entity) return;
      // the schema named by a type query: resolve its first name
      const names: string[] = [];
      let head: ts.EntityName = entity;
      while (ts.isQualifiedName(head)) {
        names.unshift(head.right.text);
        head = head.left;
      }
      let sym = this.checker.getSymbolAtLocation(head);
      if (sym && sym.flags & ts.SymbolFlags.Alias) sym = this.checker.getAliasedSymbol(sym);
      const d = sym?.valueDeclaration;
      let found: { module: string; expr: string; name: string } | undefined;
      if (d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && isTopLevel(d)) {
        const expr = [d.name.text, ...names].join(".");
        found = usable(d.getSourceFile(), expr, expr);
      } else if (this.checker.getSymbolAtLocation(head)?.declarations?.some(ts.isNamespaceImport)) {
        const expr = entity.getText();
        found = usable(entity.getSourceFile(), expr, expr);
      }
      if (found) this.refs.push({ param: i, path: [], ...found, how: "type" });
    });
  }
}

function isConst(d: ts.VariableDeclaration): boolean {
  return ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);
}

function isTopLevel(d: ts.Declaration): boolean {
  if (ts.isImportClause(d) || ts.isImportSpecifier(d) || ts.isNamespaceImport(d) || ts.isImportEqualsDeclaration(d)) return true;
  if (ts.isVariableDeclaration(d)) return !!d.parent.parent && ts.isVariableStatement(d.parent.parent) && ts.isSourceFile(d.parent.parent.parent);
  return !!d.parent && ts.isSourceFile(d.parent);
}

/** schemas in dependencies and declaration files cannot be extended */
function usable(sf: ts.SourceFile, expr: string, name: string): { module: string; expr: string; name: string } | undefined {
  if (sf.isDeclarationFile || sf.fileName.includes("/node_modules/")) return undefined;
  return { module: path.resolve(sf.fileName), expr, name };
}

export function findValidators(checker: ts.TypeChecker, fn: ts.SignatureDeclaration): ValidatorRef[] {
  const f = new Finder(checker, fn);
  f.calls();
  f.types();
  return f.refs;
}
