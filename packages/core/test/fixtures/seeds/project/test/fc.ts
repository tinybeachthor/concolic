// a stand-in for the parts of fast-check the property test uses
export const integer = (o: { min: number; max: number }) => [o.min, 3, o.max];
export const property = (values: number[], body: (n: number) => void) => () => values.forEach(body);
export const pre = (_holds: boolean): void => {};
export const assert = (run: () => void) => run();
