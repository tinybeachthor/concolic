// M4 benchmark target: expensive concrete work before and between the
// symbolic branches (think parsing, table building, setup). Re-running a
// path pays for all of it; resuming from a suspended state does not.
function work(n: number): number {
  let h = 0;
  for (let i = 0; i < n; i++) h = (h * 31 + i) % 1000003;
  return h;
}

export function pipeline(a: number, b: number, c: number, d: number): number {
  let acc = work(300000); // setup before the first symbolic branch
  if (a > 10) acc += work(60000);
  else acc -= 1;
  if (b === a + 3) acc += work(60000);
  if (c < b - 7) acc ^= 5;
  if (d === c * 2) acc += work(60000);
  if (a + b + c + d === 99) throw new Error("planted: deep");
  return acc;
}
