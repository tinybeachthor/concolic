// Behavior depends on which environment variables are set, tested with `in`
// the way color detection libraries do it.
export function colorLevel(): number {
  const env = process.env;
  if (!("FORCE_COLOR" in env)) return 0;
  if (env.FORCE_COLOR === "3" && Reflect.has(env, "CI")) {
    throw new Error("planted: truecolor forced in CI");
  }
  return 1;
}

// a `has` trap that answers with a number: `in` is true unless it is 0
export function parity(n: number): string {
  const odd = new Proxy({}, { has: () => (n % 2) as unknown as boolean });
  if (n > 100 && !("n" in odd)) throw new Error("planted: large and even");
  return "ok";
}
