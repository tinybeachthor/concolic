// Parameters whose types say more than their base type: predicates in a
// brand (the style of ts-refinement's Refined<Base, "predicate">, and of
// ts-refined's predicate classes) and template literal types. They are
// preconditions: inputs satisfy them, and the planted bugs are reachable
// with valid inputs only.

declare const refinementBrand: unique symbol;
export type Refined<Base, Predicate extends string> = Base & {
  readonly [refinementBrand]: { readonly [Key in Predicate]: true };
};

export type Tagged<A, T> = { "@nominal": "refined"; "@tag": T } & A;

export class LowerLetters {
  declare "@nominal": "c0b4";
  test = (a: string) => /^[a-z]+$/.test(a);
}

type Percent = Refined<number, "n >= 0 && n <= 100">;
type Even = Refined<number, "n % 2 === 0">;
type Code = Tagged<string, LowerLetters>;
type OrderId = `ord_${string}`;
type Sku = `sku-${number}`;

export function price(percent: Percent, count: Even, code: Code, id: OrderId, sku: Sku): string {
  // a broken precondition would be a different failure
  if (percent < 0 || percent > 100) throw new RangeError("percent out of range");
  if (count % 2 !== 0) throw new RangeError("odd count");
  if (!/^[a-z]+$/.test(code)) throw new RangeError("bad code");
  if (!id.startsWith("ord_") || !sku.startsWith("sku-")) throw new RangeError("bad id");

  if (percent === 100 && count > 10) throw new Error("free bulk order");
  if (code.charCodeAt(0) === 122 && id.length > 6) throw new Error("zero code on a long id");
  if (id === "ord_root") return "root";
  return `${code}:${id}:${sku}`;
}
