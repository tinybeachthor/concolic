// M1 target: numeric and boolean inputs with branches that need solving.
// Planted bugs:
//   1. member pricing produces exactly 1335 for items === 134 -> Error("magic price")
//   2. a discount loop can divide by zero for a narrow age band -> RangeError
export function quote(age: number, member: boolean, items: number): string {
  if (age < 0 || age > 150) return "invalid age";
  if (items <= 0) return "empty";

  let price = items * 10;
  if (member) price = price - 5;
  if (age >= 65) price = Math.floor(price / 2);

  if (items > 3 && items % 7 === 3) price += 1;
  if (price === 1335) throw new Error("magic price");

  let discount = 0;
  for (let i = 0; i < items && i < 5; i++) discount += 2;
  const divisor = age - 40 - discount;
  if (age > 40 && age < 60 && divisor === 0) {
    throw new RangeError("discount divisor is zero");
  }
  return member ? `member:${price}` : `guest:${price}`;
}
