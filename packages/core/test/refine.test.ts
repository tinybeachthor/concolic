// The refinement domains and the solving loop around them.
import { afterAll, describe, expect, it } from "vitest";
import {
  classify,
  createRef,
  meet,
  minimize,
  PHASES,
  refineSolve,
  RoundBudget,
  satisfies,
  SmtTranslator,
  smtVarName,
  Solver,
  SymKind,
  SymOp,
  witness,
  type Atom,
  type ModelValue,
  type NumberSort,
  type PathAtom,
  type Pin,
  type QueryResult,
  type RefineOptions,
  type RefineVar,
  type Ref,
  type Selection,
  type Stage,
} from "../src/index.ts";
import { literal, random, TraceBuilder } from "./traces.ts";

const { NUM, BOOL, STR } = SymKind;

/** atoms of a query over one trace, with the SMT text the session would send */
function queryOf(tb: TraceBuilder, sort: NumberSort, branches: [number, boolean][]) {
  const tr = new SmtTranslator(tb.trace, sort);
  const atoms: PathAtom[] = branches.map(([node, taken]) => ({ c: tr.branch(node, taken)!, node, taken, vars: tr.varsOf(node) }));
  const vars = new Map<string, RefineVar>(
    tb.trace.vars.map((v) => [
      v.name,
      { name: v.name, kind: v.kind, concrete: v.kind === BOOL ? !!v.concrete : (v.concrete as ModelValue), bound: 1e6 },
    ]),
  );
  return { tr, atoms, vars };
}

/** runs the loop with a scripted solver, recording what it was asked */
async function run(
  q: ReturnType<typeof queryOf>,
  answers: QueryResult["fresh"][],
  extra: { pins?: Pin[]; opaque?: string[]; minimizeOnly?: boolean; opts?: Partial<RefineOptions> } = {},
) {
  const asked: Selection[] = [];
  const out = await refineSolve(
    { ...q, pins: extra.pins ?? [], opaque: new Set(extra.opaque), minimizeOnly: extra.minimizeOnly ?? false },
    async (s) => {
      asked.push(s);
      const a = answers[asked.length - 1];
      if (a === undefined) throw new Error("unexpected solver call");
      return { fresh: a };
    },
    { rounds: 3, models: [], ...extra.opts },
  );
  return { out, asked };
}

const model = (o: Record<string, ModelValue>) => new Map(Object.entries(o));
const values = (r: QueryResult) => Object.fromEntries(r.fresh as Map<string, ModelValue>);

describe("classify", () => {
  const tb = new TraceBuilder();
  const x = tb.var("x", NUM, 0);
  const s = tb.var("s", STR, "");
  const b = tb.var("b", BOOL, 0);
  const tr = new SmtTranslator(tb.trace);
  const cmp = (op: SymOp, a: number, c: number) => tb.op(op, BOOL, a, c);

  it("captures a variable against a constant, through offsets and negation", () => {
    const shifted = tb.op(SymOp.SUB, NUM, tb.num(10), tb.op(SymOp.ADD, NUM, x, tb.num(3))); // 10 - (x + 3)
    expect(classify(tr, cmp(SymOp.LT, shifted, tb.num(2)), true)).toEqual({ kind: "num", v: "x", op: ">", c: 5 });
    expect(classify(tr, cmp(SymOp.LT, tb.num(2), x), false)).toEqual({ kind: "num", v: "x", op: "<=", c: 2 });
    expect(classify(tr, tb.op(SymOp.LNOT, BOOL, x), true)).toEqual({ kind: "num", v: "x", op: "=", c: 0 });
    expect(classify(tr, b, false)).toEqual({ kind: "bool", v: "b", val: false });
    expect(classify(tr, cmp(SymOp.SEQ, tb.bool(true), b), false)).toEqual({ kind: "bool", v: "b", val: false });
  });

  it("captures string facts", () => {
    const len = tb.op(SymOp.STRLEN, NUM, s);
    expect(classify(tr, cmp(SymOp.GE, len, tb.num(3)), true)).toEqual({ kind: "len", v: "s", op: ">=", c: 3 });
    expect(classify(tr, cmp(SymOp.SNE, s, tb.str("a")), false)).toEqual({ kind: "str", v: "s", op: "eq", s: "a" });
    expect(classify(tr, cmp(SymOp.STARTS, s, tb.str("a")), false)).toEqual({ kind: "str", v: "s", op: "notPrefix", s: "a" });
    expect(classify(tr, s, true)).toEqual({ kind: "str", v: "s", op: "ne", s: "" });
  });

  it("leaves the rest to the solver", () => {
    const y = tb.var("y", NUM, 0);
    const t = new SmtTranslator(tb.trace);
    expect(classify(t, cmp(SymOp.LT, x, y), true)).toBeNull();
    expect(classify(t, cmp(SymOp.GT, tb.op(SymOp.MUL, NUM, x, tb.num(2)), tb.num(5)), true)).toBeNull();
    expect(classify(t, cmp(SymOp.SEQ, s, x), true)).toBeNull();
    expect(classify(new SmtTranslator(tb.trace, "BV"), cmp(SymOp.GT, x, tb.num(5)), true)).toBeNull();
  });
});

describe("domains", () => {
  const num = (op: ">" | "<" | ">=" | "<=" | "=" | "!=", c: number): Atom => ({ kind: "num", v: "x", op, c });
  const str = (op: Extract<Atom, { kind: "str" }>["op"], s: string): Atom => ({ kind: "str", v: "x", op, s });
  const len = (op: ">=" | "<=" | "=" | "!=", c: number): Atom => ({ kind: "len", v: "x", op, c });
  const all = (r: Ref, atoms: Atom[]) => atoms.every((a) => meet(r, a));

  it("finds contradictions", () => {
    expect(all(createRef(NUM, true), [num(">", 5), num("<", 3)])).toBe(false);
    expect(all(createRef(NUM, true), [num(">", 5), num("<", 6)])).toBe(false);
    expect(all(createRef(NUM, false), [num(">", 5), num("<", 6)])).toBe(true);
    expect(all(createRef(NUM, true), [num(">=", 1), num("<=", 2), num("!=", 1), num("!=", 2)])).toBe(false);
    expect(all(createRef(NUM, true), [num("=", 2.5)])).toBe(false);
    expect(all(createRef(NUM, true, { oneOf: [1, 2] }), [num(">", 2)])).toBe(false);
    expect(all(createRef(STR, true), [str("prefix", "ab"), str("prefix", "ac")])).toBe(false);
    expect(all(createRef(STR, true), [str("prefix", "abc"), len("<=", 2)])).toBe(false);
    expect(all(createRef(STR, true), [str("eq", "ab"), str("notContains", "b")])).toBe(false);
    expect(all(createRef(STR, true), [len("=", 0), str("ne", "")])).toBe(false);
    expect(all(createRef(STR, true), [str("suffix", "xy"), str("notContains", "y")])).toBe(false);
    expect(all(createRef(BOOL, true), [{ kind: "bool", v: "x", val: true }, { kind: "bool", v: "x", val: false }])).toBe(false);
  });

  it("keeps what overlapping facts allow", () => {
    // "aba" starts with "ab" and ends with "ba"
    expect(all(createRef(STR, true), [str("prefix", "ab"), str("suffix", "ba"), len("<=", 3)])).toBe(true);
  });

  it("picks witnesses near the run's value", () => {
    const n = createRef(NUM, true);
    all(n, [num(">", 5), num("!=", 6)]);
    expect(witness(n, 0, 1e6)).toBe(7);
    expect(witness(n, 40, 1e6)).toBe(40);
    expect(witness(n, 0, 3)).toBeUndefined(); // outside the solver's bounds
    const s = createRef(STR, true);
    all(s, [str("prefix", "ab"), str("contains", "q"), len(">=", 5), str("notContains", "aa")]);
    const w = witness(s, "zz", 1e6)!;
    expect(satisfies(s, w)).toBe(true);
    const real = createRef(NUM, false);
    all(real, [num(">", 1), num("<", 1.25)]);
    expect(satisfies(real, witness(real, 0, 1e6)!)).toBe(true);
  });

  it("drops entailed atoms", () => {
    const kept = (atoms: Atom[]) => minimize(atoms).map((i) => atoms[i]);
    expect(kept([num(">", 3), num(">", 7), num(">", 5), num("!=", 2), num("!=", 9)])).toEqual([num(">", 7), num("!=", 9)]);
    expect(kept([num(">", 3), num("=", 5), num("<", 9)])).toEqual([num("=", 5)]);
    expect(kept([str("prefix", "a"), str("prefix", "abc"), str("contains", "bc"), len(">=", 2), len("<=", 9)])).toEqual([
      str("prefix", "abc"),
      len("<=", 9),
    ]);
  });
});

describe("solving loop", () => {
  /** x > 5, x != 7, then x < 3 or x < 100 */
  function numbers(last: number) {
    const tb = new TraceBuilder();
    const x = tb.var("x", NUM, 0);
    const atoms: [number, boolean][] = [
      [tb.op(SymOp.GT, BOOL, x, tb.num(5)), true],
      [tb.op(SymOp.SEQ, BOOL, x, tb.num(7)), false],
      [tb.op(SymOp.LT, BOOL, x, tb.num(last)), true],
    ];
    return queryOf(tb, "Int", atoms);
  }

  it("proves contradictions without the solver", async () => {
    const { out, asked } = await run(numbers(3), []);
    expect(asked).toHaveLength(0);
    expect(out).toMatchObject({ stage: "refine", proof: true, result: { fresh: "unsat" }, sent: 0 });
  });

  it("answers precise queries without the solver", async () => {
    const { out, asked } = await run(numbers(100), []);
    expect(asked).toHaveLength(0);
    expect(out.stage).toBe("refine");
    expect(values(out.result)).toEqual({ x: 6 });
  });

  it("adds up the time of its phases, solver calls excluded", async () => {
    const q = indexed();
    const { out } = await run(q, ["unsat"], { opts: { rounds: 0 } });
    expect(out.stage).toBe("fallback");
    const sum = Object.values(out.phaseMs).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(out.ms, 6);
    expect(Object.keys(out.phaseMs).sort()).toEqual([...PHASES].sort());
  });

  it("does not call a conflict with a pin a proof", async () => {
    const { out } = await run(numbers(100), [], { pins: [{ c: "(= |x| 2)", name: "x", value: 2 }] });
    expect(out).toMatchObject({ proof: false, result: { fresh: "unsat" } });
  });

  /** s.lastIndexOf("z") === n, which absint.ts learns nothing from */
  const lastAt = (tb: TraceBuilder, s: number, c: string, n: number) =>
    tb.op(SymOp.SEQ, BOOL, tb.op3(SymOp.LASTINDEXOF, NUM, s, tb.str(c), tb.num(9)), tb.num(n));

  /** s starts with "ab", and then s.lastIndexOf("z") === 3 */
  function indexed() {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "");
    const starts = tb.op(SymOp.STARTS, BOOL, s, tb.str("ab"));
    return queryOf(tb, "Int", [[starts, true], [lastAt(tb, s, "z", 3), true]]);
  }

  it("guesses from recent models", async () => {
    const q = indexed();
    const { out, asked } = await run(q, [], { opts: { models: [model({ s: "abcz" })] } });
    expect(asked).toHaveLength(0);
    expect(out).toMatchObject({ stage: "guess", candidate: "cached" });
    expect(values(out.result)).toEqual({ s: "abcz" });
  });

  it("guesses a witness that satisfies the rest too", async () => {
    const tb = new TraceBuilder();
    const x = tb.var("x", NUM, 0);
    const y = tb.var("y", NUM, 100);
    const q = queryOf(tb, "Int", [
      [tb.op(SymOp.LT, BOOL, x, y), true],
      [tb.op(SymOp.GT, BOOL, x, tb.num(5)), true],
    ]);
    const { out, asked } = await run(q, []);
    expect(asked).toHaveLength(0);
    expect(out).toMatchObject({ stage: "guess", candidate: "witness" });
    expect(values(out.result)).toEqual({ x: 6, y: 100 });
  });

  it("withholds string facts, and adds only the violated ones", async () => {
    // also: t starts with "q", and t.lastIndexOf("q") === 0
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "");
    const t = tb.var("t", STR, "");
    const at = (v: number, c: string, i: number) => lastAt(tb, v, c, i);
    const q = queryOf(tb, "Int", [
      [tb.op(SymOp.STARTS, BOOL, s, tb.str("ab")), true],
      [tb.op(SymOp.STARTS, BOOL, t, tb.str("q")), true],
      [at(s, "z", 3), true],
      [at(t, "q", 0), true],
    ]);
    const [sFact, tFact, sAt, tAt] = q.atoms.map((a) => a.c);
    const { out, asked } = await run(q, [model({ s: "xxxz", t: "q" }), model({ s: "abcz", t: "qr" })]);
    expect(asked.map((x) => x.constraints)).toEqual([
      [sAt, tAt],
      [sFact, sAt, tAt],
    ]);
    expect(asked[1]!.constraints).not.toContain(tFact);
    expect(out).toMatchObject({ stage: "lazy", rounds: 2, withheld: 1 });
    expect(values(out.result)).toEqual({ s: "abcz", t: "qr" });
  });

  it("sends the full query once every withheld fact is needed", async () => {
    const q = indexed();
    const { out, asked } = await run(q, [model({ s: "xxxz" }), model({ s: "abcz" })]);
    expect(asked.map((s) => s.constraints)).toEqual([[q.atoms[1]!.c], q.atoms.map((a) => a.c)]);
    expect(out).toMatchObject({ stage: "fallback", rounds: 1 });
  });

  it("repairs a model into the refinements instead of asking again", async () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "");
    const n = tb.var("n", NUM, 0);
    const product = tb.op(SymOp.MUL, NUM, tb.op(SymOp.STRLEN, NUM, s), n);
    const q = queryOf(tb, "Int", [
      [tb.op(SymOp.STARTS, BOOL, s, tb.str("ab")), true],
      [tb.op(SymOp.GT, BOOL, product, tb.num(0)), true],
    ]);
    const { out, asked } = await run(q, [model({ s: "zz", n: 1 })]);
    expect(asked).toHaveLength(1);
    expect(out.stage).toBe("repair");
    expect(String(values(out.result).s).startsWith("ab")).toBe(true);
  });

  it("takes unsat from a subset as a proof", async () => {
    const { out, asked } = await run(indexed(), ["unsat"]);
    expect(asked).toHaveLength(1);
    expect(out).toMatchObject({ stage: "lazy", proof: true });
  });

  it("falls back to the full query when the subset is not settled", async () => {
    for (const unsettled of ["unknown", "scope"] as const) {
      const q = indexed();
      const { out, asked } = await run(q, [unsettled, "unknown"]);
      expect(asked[1]!.constraints).toEqual(q.atoms.map((a) => a.c));
      expect(out).toMatchObject({ stage: "fallback", proof: false, result: { fresh: "unknown" } });
    }
  });

  it("skips the lazy stage when asked to, and for assumptions never guesses", async () => {
    const none = await run(indexed(), ["unsat"], { opts: { rounds: 0 } });
    expect(none.out).toMatchObject({ stage: "fallback", rounds: 0 });
    const q = indexed();
    const assumed = await run(q, [model({ s: "abcz" })], { opaque: ["s"], opts: { models: [model({ s: "abcz" })] } });
    expect(assumed.out.stage).toBe("lazy");
    expect(assumed.asked).toHaveLength(1);
  });

  it("proves contradictions between terms without the solver", async () => {
    const tb = new TraceBuilder();
    const x = tb.var("x", NUM, 0);
    const y = tb.var("y", NUM, 0);
    const q = queryOf(tb, "Int", [
      [tb.op(SymOp.LT, BOOL, x, y), true],
      [tb.op(SymOp.LT, BOOL, y, x), true],
    ]);
    const { out, asked } = await run(q, []);
    expect(asked).toHaveLength(0);
    expect(out).toMatchObject({ stage: "relate", proof: true, result: { fresh: "unsat" } });
    // only with the pin: not a proof
    const pinned = await run({ ...q, atoms: q.atoms.slice(0, 1) }, [], { pins: [{ c: "(= |x| 5)", name: "x", value: 5 }, { c: "(= |y| 5)", name: "y", value: 5 }] });
    expect(pinned.out).toMatchObject({ stage: "relate", proof: false });
  });

  it("proves that digits a scanner read one by one are a number", async () => {
    // past the positions tracked in the variable itself
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "1".repeat(50));
    const branches: [number, boolean][] = [];
    for (let i = 40; i < 42; i++) {
      const c = tb.op(SymOp.CHARCODE, NUM, s, tb.num(i));
      branches.push([tb.op(SymOp.GE, BOOL, c, tb.num(48)), true], [tb.op(SymOp.LE, BOOL, c, tb.num(57)), true]);
    }
    const piece = tb.op3(SymOp.SUBSTRING, STR, s, tb.num(40), tb.num(42));
    branches.push([tb.op3(SymOp.RETEST, BOOL, piece, tb.str("^\\d+(?:\\.\\d*)?$"), tb.num(0)), false]);
    const { out, asked } = await run(queryOf(tb, "Int", branches), []);
    expect(asked).toHaveLength(0);
    expect(out).toMatchObject({ stage: "abstract", proof: true, result: { fresh: "unsat" } });
  });

  it("lists the conditions on a character among the reasons for what follows from it", async () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "");
    const [x, y] = [tb.var("x", NUM, 0), tb.var("y", NUM, 0)];
    const c = tb.op(SymOp.CHARCODE, NUM, s, tb.num(40));
    const q = queryOf(tb, "Int", [
      [tb.op(SymOp.GE, BOOL, c, tb.num(1)), true],
      // narrows no variable: position 40 is not tracked in s itself
      [tb.op(SymOp.GE, BOOL, c, tb.num(200)), true],
      [tb.op(SymOp.LE, BOOL, y, tb.num(0)), true],
      // three terms, which only the abstract layer follows
      [tb.op(SymOp.LT, BOOL, c, tb.op(SymOp.ADD, NUM, x, y)), true],
    ]);
    const { asked } = await run(q, ["unknown"], { opts: { hints: true } });
    const hint = asked[0]!.narrowed!.find((h) => h.name === "x")!;
    expect(hint.lo).toBe(201);
    expect(hint.from).toEqual(expect.arrayContaining(q.atoms.map((a) => a.c)));
  });

  it("only minimizes resume queries", async () => {
    const { out, asked } = await run(numbers(100), [model({ x: 6 })], { minimizeOnly: true });
    expect(asked[0]!.constraints).toHaveLength(3); // x > 5, x != 7, x < 100
    expect(out.stage).toBe("fallback");
  });

  it("spends fewer rounds while they rarely settle queries", () => {
    const b = new RoundBudget(3);
    for (let i = 0; i < 19; i++) b.note(false);
    expect(b.rounds).toBe(3);
    b.note(false);
    expect(b.rounds).toBe(1);
    for (let i = 0; i < 20; i++) b.note(true);
    expect(b.rounds).toBe(3);
    expect(new RoundBudget(0).rounds).toBe(0);
  });
});

describe("loop against Z3 on random conjunctions", () => {
  const solver = new Solver({ timeoutMs: 3000 });
  afterAll(() => solver.close());

  function sample(seed: number, sort: NumberSort) {
    const r = random(seed);
    const tb = new TraceBuilder();
    const constant = () => (sort === "Real" ? r.int(-8, 8) / 2 : r.int(-4, 4));
    const word = () => Array.from({ length: r.int(0, 3) }, () => r.pick(["a", "b"])).join("");
    const nums = ["x", "y"].map((n) => tb.var(n, NUM, constant()));
    const strs = sort === "Int" ? ["s", "t"].map((n) => tb.var(n, STR, word())) : [];
    const b = tb.var("b", BOOL, r.int(0, 1));
    const compare = () => r.pick([SymOp.LT, SymOp.LE, SymOp.GT, SymOp.GE, SymOp.SEQ, SymOp.SNE]);

    const precise = (): number => {
      const kind = r.pick(strs.length ? ["num", "num", "str", "str", "len", "bool"] : ["num", "num", "num", "bool"]);
      if (kind === "bool") return b;
      if (kind === "str") {
        const op = r.pick([SymOp.SEQ, SymOp.SNE, SymOp.STARTS, SymOp.ENDS, SymOp.INCLUDES]);
        return tb.op(op, BOOL, r.pick(strs), tb.str(word()));
      }
      let term = kind === "len" ? tb.op(SymOp.STRLEN, NUM, r.pick(strs)) : r.pick(nums);
      if (r.chance(0.3)) term = tb.op(r.pick([SymOp.ADD, SymOp.SUB]), NUM, term, tb.num(constant()));
      if (r.chance(0.15)) term = tb.op(SymOp.NEG, NUM, term);
      return tb.op(compare(), BOOL, term, tb.num(constant()));
    };
    /** s + ";" + t and the like */
    const glued = () => {
      let out = r.pick(strs);
      for (let i = r.int(1, 2); i > 0; i--) out = tb.op(SymOp.ADD, STR, out, r.chance(0.6) ? tb.str(r.pick([";", "a", "b;"])) : r.pick(strs));
      return out;
    };
    const unknown = (): number => {
      const [x, y] = nums as [number, number];
      const choices = [
        () => tb.op(compare(), BOOL, x, y),
        () => tb.op(compare(), BOOL, tb.op(SymOp.ADD, NUM, x, y), tb.num(constant())),
      ];
      if (strs.length) {
        const [s, t] = strs as [number, number];
        choices.push(
          () => tb.op(r.pick([SymOp.SEQ, SymOp.SNE]), BOOL, s, t),
          () => tb.op(compare(), BOOL, tb.op3(SymOp.INDEXOF, NUM, s, tb.str(word()), tb.num(0)), tb.num(r.int(-1, 2))),
          () => tb.op(SymOp.SEQ, BOOL, tb.op(SymOp.ADD, STR, s, t), tb.str(word() + word())),
          () => tb.op(compare(), BOOL, tb.op(SymOp.STRLEN, NUM, s), x),
          () => tb.op(compare(), BOOL, tb.op3(SymOp.LASTINDEXOF, NUM, s, t, tb.num(2)), x),
          // about concatenations and slices (absint.ts)
          () => tb.op(compare(), BOOL, tb.op(SymOp.CHARCODE, NUM, glued(), tb.num(r.int(-1, 4))), tb.num(r.pick([-1, 59, 97, 98]))),
          () => tb.op(compare(), BOOL, tb.op(SymOp.STRLEN, NUM, glued()), tb.num(r.int(0, 6))),
          () => tb.op(compare(), BOOL, tb.op3(SymOp.INDEXOF, NUM, glued(), tb.str(r.pick(["a", "b", ";", "a;"])), tb.num(r.int(0, 2))), tb.num(r.int(-1, 4))),
          () => tb.op(r.pick([SymOp.STARTS, SymOp.ENDS, SymOp.INCLUDES]), BOOL, glued(), tb.str(r.pick([";", "a", "b;", "ab"]))),
          () => tb.op(r.pick([SymOp.SEQ, SymOp.SNE]), BOOL, tb.op3(SymOp.SLICE, STR, glued(), tb.num(r.int(-2, 3)), tb.num(r.int(-1, 4))), tb.str(word())),
        );
      }
      // over the reals a product's model has no exact double
      if (sort === "Int") {
        choices.push(
          () => tb.op(compare(), BOOL, tb.op(SymOp.MUL, NUM, x, tb.num(r.pick([2, 3, -4]))), tb.num(constant())),
          () => tb.op(compare(), BOOL, tb.op(SymOp.MOD, NUM, x, tb.num(r.pick([2, 3]))), tb.num(r.int(-2, 2))),
        );
      }
      return r.pick(choices)();
    };
    const mostlyPrecise = r.pick([1, 0.85, 0.6]);
    const branches = Array.from({ length: r.int(1, 7) }, (): [number, boolean] => [r.chance(mostlyPrecise) ? precise() : unknown(), r.chance(0.65)]);
    const q = queryOf(tb, sort, branches);
    const pins: Pin[] = [];
    if (r.chance(0.2)) {
      const v = r.pick(tb.trace.vars);
      const value = q.vars.get(v.name)!.concrete!;
      pins.push({ c: `(= ${smtVarName(v.name)} ${literal(value, sort)})`, name: v.name, value });
    }
    return { q, pins, rounds: r.int(0, 3) };
  }

  const SAMPLES = Number(process.env.REFINE_SAMPLES ?? 300);

  for (const sort of ["Int", "Real"] as const) {
    it(`agrees with the full query (${sort})`, async () => {
      const stages: Record<Stage, number> = { refine: 0, relate: 0, abstract: 0, guess: 0, lazy: 0, repair: 0, fallback: 0, search: 0 };
      const models: Map<string, ModelValue>[] = [];
      let compared = 0;
      let hints = 0;
      for (let seed = 1; seed <= SAMPLES; seed++) {
        const { q, pins, rounds } = sample(seed, sort);
        const check = (constraints: string[], used?: ReadonlySet<string>) => {
          const aux = q.tr.auxFor(constraints);
          const names = [...q.vars.keys()].filter((n) => !used || used.has(n));
          const decls = q.tr.declarations().filter((d) => names.some((n) => d.startsWith(`(declare-const ${smtVarName(n)} `)));
          // UTF-16 units, as every query of a session bounds them
          const units = q.tr.trace.vars
            .filter((v) => v.kind === STR && names.includes(v.name))
            .map((v) => `(str.in_re ${smtVarName(v.name)} (re.* (re.range "\\u{0}" "\\u{ffff}")))`);
          return solver.check([...decls, ...aux.decls], [...constraints, ...aux.defs, ...units], names.map(smtVarName));
        };
        const full = [...q.atoms.map((a) => a.c), ...pins.map((p) => p.c)];
        const direct = await check(full);
        const out = await refineSolve(
          { ...q, pins, opaque: new Set(), minimizeOnly: false },
          async (s) => {
            // every range handed along holds for the query, and for what it names
            for (const h of s.narrowed ?? []) {
              hints++;
              for (const under of [s.constraints, h.from]) {
                const used = new Set([h.name, ...q.atoms.filter((a) => under.includes(a.c)).flatMap((a) => [...a.vars])]);
                for (const p of pins) used.add(p.name);
                expect((await check([...under, `(not ${h.text})`], used)).status, `seed ${seed}: ${h.text} from ${under.join(" ")}`).not.toBe("sat");
              }
            }
            const res = await check(s.constraints, s.vars);
            if (res.status !== "sat") return { fresh: res.status };
            const m = new Map<string, ModelValue>();
            for (const n of s.vars) {
              const v = res.model.get(smtVarName(n));
              if (v !== undefined) m.set(n, v);
            }
            models.push(m);
            return { fresh: m };
          },
          { rounds, models: models.slice(-8), hints: true },
        );
        stages[out.stage]++;
        const fresh = out.result.fresh;
        const where = `seed ${seed}, stage ${out.stage}: ${full.join(" ")}`;
        if (fresh instanceof Map) {
          // the model, over the run's values, satisfies every constraint
          const fixed = [...q.vars.values()].map((v) => `(= ${smtVarName(v.name)} ${literal(fresh.get(v.name) ?? v.concrete, sort)})`);
          // (unpinned variables the query does not mention keep any value)
          expect((await check([...full, ...fixed])).status, `${where} with ${JSON.stringify([...fresh])}`).not.toBe("unsat");
          if (direct.status !== "unknown") expect(direct.status, where).toBe("sat");
          compared++;
        } else if (fresh === "unsat" && direct.status !== "unknown") {
          expect(direct.status, where).toBe("unsat");
          if (out.proof) expect((await check(q.atoms.map((a) => a.c))).status, where).not.toBe("sat");
          compared++;
        }
      }
      expect(compared).toBeGreaterThan(0.9 * SAMPLES);
      expect(stages.refine).toBeGreaterThan(20);
      expect(stages.guess).toBeGreaterThan(5);
      expect(stages.fallback).toBeGreaterThan(5);
      if (sort === "Int") expect(hints).toBeGreaterThan(5);
      if (sort === "Int") expect(stages.relate).toBeGreaterThan(0);
      if (sort === "Int") expect(stages.abstract).toBeGreaterThan(5);
      if (sort === "Int") expect(stages.lazy + stages.repair).toBeGreaterThan(0);
    });
  }
});
