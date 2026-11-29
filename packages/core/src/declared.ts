// Refinements declared in the target's types (branded types, template literal
// types) as constraints on input variables. The schema carries them as
// predicate sources and regex patterns; here they become SMT text for every
// query, atoms for the refinement pass, and an example value for defaults.
import type { SchemaNode, TargetSchema } from "../../frontend/src/index.ts";
import { AssumptionError, compileAssumption, type CompiledAssumption } from "./assume.ts";
import type { Atom } from "./refine.ts";
import { regexTestTerm, RegexUnsupported } from "./regex.ts";
import type { ModelValue, SmtSolver } from "./solver.ts";
import { numLit, smtVarName, strLit, type NumberSort } from "./sym.ts";

type RefinedNode = Extract<SchemaNode, { kind: "number" | "string" }>;

/** what a node's declared refinements say about the variable `name` */
export interface Declared {
  /** SMT assertions every value satisfies */
  smt: string[];
  /** facts equivalent to some of them */
  atoms: Atom[];
  /** some assertion is not captured by the atoms */
  opaque: boolean;
}

/** the name predicates are compiled for, then replaced by the variable's */
const SELF = "arg0";

/** a predicate over a value of the node's base type, or why it cannot be read */
function compilePredicate(node: RefinedNode, subject: string, expr: string): CompiledAssumption {
  const base: SchemaNode = { kind: node.kind };
  const schema: TargetSchema = {
    file: "",
    exportName: "",
    line: 0,
    params: [{ name: subject, varName: SELF, type: node.kind, node: base, tsType: node.kind, optional: false }],
  };
  const compiled = compileAssumption(expr, schema);
  if (compiled.vars.some((v) => v.name !== SELF)) throw new AssumptionError("a predicate may only name its subject");
  return compiled;
}

function patternTerm(name: string, pattern: string): string {
  return regexTestTerm(smtVarName(name), pattern, 0);
}

const isRefined = (node: SchemaNode): node is RefinedNode =>
  (node.kind === "number" || node.kind === "string") && !!(node.refine?.length || (node.kind === "string" && node.pattern));

/** compiles the (readable) refinements of `node` for variable `name` */
export function declaredFor(node: SchemaNode, name: string, sort: NumberSort): Declared | undefined {
  if (!isRefined(node)) return undefined;
  const out: Declared = { smt: [], atoms: [], opaque: false };
  const own = smtVarName(SELF);
  for (const p of node.refine ?? []) {
    const compiled = compilePredicate(node, p.subject, p.expr);
    out.smt.push(compiled.smt(sort).replaceAll(own, smtVarName(name)));
    const atoms = compiled.atoms(sort);
    if (atoms) out.atoms.push(...atoms.map((a) => ({ ...a, v: name })));
    else out.opaque = true;
  }
  if (node.kind === "string" && node.pattern) {
    out.smt.push(patternTerm(name, node.pattern));
    out.opaque = true;
  }
  return out;
}

/** the parts of the declared types that no input is generated for */
export function leftOut(roots: readonly { name: string; node: SchemaNode }[]): string[] {
  const out = new Set<string>();
  for (const root of roots) {
    for (const [node, at] of nodes(root.node, root.name)) {
      if (node.kind === "unsupported") out.add(`${at}: ${node.tsType}`);
      for (const type of node.dropped ?? []) out.add(`${at}: ${type}`);
    }
  }
  return [...out];
}

/** every node of a schema, with a name for reports */
function* nodes(node: SchemaNode, at: string): Generator<[SchemaNode, string]> {
  yield [node, at];
  if (node.kind === "object") for (const f of node.fields) yield* nodes(f.node, `${at}.${f.name}`);
  else if (node.kind === "array") yield* nodes(node.element, `${at}[]`);
  else if (node.kind === "tuple") for (const [i, e] of node.elements.entries()) yield* nodes(e, `${at}[${i}]`);
  else if (node.kind === "set") yield* nodes(node.element, `${at}<>`);
  else if (node.kind === "map") {
    yield* nodes(node.key, `${at}<key>`);
    yield* nodes(node.value, `${at}<value>`);
  }
  else if (node.kind === "union") for (const v of node.variants) yield* nodes(v.node, at);
  else if (node.kind === "alts") for (const a of node.alts) yield* nodes(a, at);
  else if (node.kind === "optional") yield* nodes(node.inner, at);
}

/** values tried before the solver picks any */
const FIRST_CHOICES: Record<"number" | "string", ModelValue[]> = { number: [0, 1], string: ["", "a"] };

/** a value satisfying all of the node's refinements, or undefined */
async function findExample(node: RefinedNode, sort: NumberSort, solver: SmtSolver): Promise<ModelValue | undefined> {
  const d = declaredFor(node, SELF, sort)!;
  const v = smtVarName(SELF);
  const number = node.kind === "number";
  const decls = [`(declare-const ${v} ${number ? (sort === "BV" ? "(_ BitVec 64)" : sort) : "String"})`];
  const lit = (x: ModelValue) => (typeof x === "string" ? strLit(x) : numLit(x as number, sort).s);
  const among = node.literals?.length ? [`(or false ${node.literals.map((x) => `(= ${v} ${lit(x)})`).join(" ")})`] : [];
  const printable = `(str.in_re ${v} (re.* (re.range "\\u{20}" "\\u{7e}")))`;
  const tries: string[][] = [
    ...FIRST_CHOICES[node.kind].map((x) => [`(= ${v} ${lit(x)})`]),
    ...(number
      ? sort === "BV" ? [[]] : [[`(<= (- 10000) ${v})`, `(<= ${v} 10000)`], []]
      : [[`(<= (str.len ${v}) 12)`, printable], [`(<= (str.len ${v}) 64)`, printable], []]),
  ];
  for (const extra of tries) {
    const r = await solver.check(decls, [...d.smt, ...among, ...extra], [v]);
    const x = r.model.get(v);
    if (r.status === "sat" && x !== undefined) return x;
  }
  return undefined;
}

/** a declared refinement that is not applied, and why */
export interface SkippedRefinement {
  at: string;
  detail: string;
}

/**
 * Makes the schema's refinements usable, in place: predicates that cannot be
 * compiled are removed, and every refined node gets an example value (its
 * refinements are removed if none is found). Returns what was left out.
 */
export async function prepareRefinements(
  roots: readonly { name: string; node: SchemaNode }[],
  sort: NumberSort,
  solver: SmtSolver,
): Promise<SkippedRefinement[]> {
  const skipped: SkippedRefinement[] = [];
  const seen = new Set<SchemaNode>();
  for (const root of roots) {
    for (const [node, at] of nodes(root.node, root.name)) {
      if (seen.has(node) || (node.kind !== "number" && node.kind !== "string")) continue;
      seen.add(node);
      for (const detail of node.skipped ?? []) skipped.push({ at, detail });
      if (node.refine) {
        node.refine = node.refine.filter((p) => {
          try {
            compilePredicate(node, p.subject, p.expr).smt(sort);
            return true;
          } catch (e) {
            if (!(e instanceof AssumptionError)) throw e;
            skipped.push({ at, detail: `${p.expr}: ${e.message}` });
            return false;
          }
        });
      }
      if (node.kind === "string" && node.pattern) {
        try {
          patternTerm(SELF, node.pattern);
        } catch (e) {
          if (!(e instanceof RegexUnsupported)) throw e;
          skipped.push({ at, detail: `${node.pattern}: ${e.message}` });
          delete node.pattern;
        }
      }
      if (!isRefined(node)) continue;
      const example = await findExample(node, sort, solver);
      if (example !== undefined) node.example = example as never;
      else {
        const all = [...(node.refine ?? []).map((p) => p.expr), ...(node.kind === "string" && node.pattern ? [node.pattern] : [])];
        skipped.push({ at, detail: `${all.join(" && ")}: no value found` });
        delete node.refine;
        if (node.kind === "string") delete node.pattern;
      }
    }
  }
  return skipped;
}
