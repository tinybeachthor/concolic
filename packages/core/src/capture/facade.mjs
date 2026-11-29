// The module that stands in for a target's module in a test run: everything
// it exports, with the target functions recording their calls.

/**
 * `real` is the specifier of the module itself; `context` is source for a
 * `() => ({ test, file })` expression, `imports` the lines it needs.
 */
export function facadeSource({ real, runtime, wraps, hasDefault, imports = [], context }) {
  const q = JSON.stringify;
  const lines = [
    ...imports,
    `import { wrap as __ccWrap } from ${q(runtime)};`,
    `import * as __ccReal from ${q(real)};`,
    `export * from ${q(real)};`,
    `const __ccContext = ${context};`,
  ];
  // several targets may share one export (calls to it seed each of them)
  const byName = new Map();
  for (const w of wraps) byName.set(w.name, [...(byName.get(w.name) ?? []), w.id]);
  let n = 0;
  for (const [name, ids] of byName) {
    const wrapped = ids.reduce((fn, id) => `__ccWrap(${fn}, ${id}, __ccContext)`, `__ccReal[${q(name)}]`);
    lines.push(`const __ccExport${n} = ${wrapped};`, `export { __ccExport${n++} as ${name} };`);
  }
  if (hasDefault && !byName.has("default")) lines.push(`export { default } from ${q(real)};`);
  return lines.join("\n");
}
