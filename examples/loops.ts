// Planted bugs behind loops: the run that first reaches the check went round
// its loop too few times for the check to pass, so the exact query for that
// path has no answer. The check looks at the whole input, not at what the loop
// added up: only then can a query without the loop find it.

/** a release number: digits only, none above 5000 */
export function release(tag: string): number {
  for (let i = 0; i < tag.length; i++) {
    const c = tag.charCodeAt(i);
    if (c < 48 || c > 57) return -1;
  }
  const n = parseInt(tag, 10);
  if (n > 5000) throw new RangeError("planted: release overflow");
  return n;
}

/** a command after any number of blanks */
export function command(line: string): number {
  let i = 0;
  while (i < line.length && line.charCodeAt(i) === 32) i++;
  if (line.endsWith("!stop") && line.length > 8) throw new Error("planted: padded stop");
  return line.length - i;
}
