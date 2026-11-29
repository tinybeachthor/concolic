// Oracle wrappers around microsoft/node-jsonc-parser for concolic exploration.
// A thrown Error whose message starts with "oracle:" is a property violation.
import {
  applyEdits,
  createScanner,
  format,
  getLocation,
  getNodeValue,
  modify,
  parse,
  parseTree,
  stripComments,
  type Node,
  type ParseError,
} from "./main.ts";

const oracle = (msg: string): never => {
  throw new Error("oracle: " + msg);
};

// SyntaxKind values (a const enum in main.ts)
const LINE_COMMENT = 12;
const BLOCK_COMMENT = 13;
const EOF = 17;

function same(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return Object.is(a, b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

/** the value of an error-free document, or undefined */
function valid(text: string): { value: unknown } | undefined {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors);
  return errors.length ? undefined : { value };
}

/** Tokens are non-empty, contiguous and inside the text. */
export function scanTarget(text: string): number {
  const s = createScanner(text);
  let end = 0;
  for (let n = 0; ; n++) {
    const kind: number = s.scan();
    const offset = s.getTokenOffset();
    const length = s.getTokenLength();
    if (offset !== end) oracle(`token ${kind} does not start where the last one ended`);
    if (offset + length > text.length) oracle(`token ${kind} ends past the text`);
    if (kind === EOF) return n;
    if (length <= 0) oracle(`token ${kind} is empty`);
    end = offset + length;
  }
}

/** A comment token's value is the comment's text. */
export function commentValueTarget(text: string): number {
  const s = createScanner(text);
  let comments = 0;
  for (;;) {
    const kind: number = s.scan();
    if (kind === EOF) return comments;
    if (kind !== LINE_COMMENT && kind !== BLOCK_COMMENT) continue;
    const raw = text.substring(s.getTokenOffset(), s.getTokenOffset() + s.getTokenLength());
    if (s.getTokenValue() !== raw) {
      oracle(`comment value ${JSON.stringify(s.getTokenValue())} is not its text ${JSON.stringify(raw)}`);
    }
    comments++;
  }
}

/** Replacing comment characters keeps every offset. */
export function stripCommentsTarget(text: string): string {
  const out = stripComments(text, " ");
  if (out.length !== text.length) {
    oracle(`length ${text.length} became ${out.length}: ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
  }
  return out;
}

/** Without comments, parse accepts exactly what JSON.parse accepts, with the same value. */
export function differentialTarget(text: string): string {
  let expected: { value: unknown } | undefined;
  try {
    expected = { value: JSON.parse(text) };
  } catch {
    expected = undefined;
  }
  const errors: ParseError[] = [];
  const actual: unknown = parse(text, errors, { disallowComments: true });
  if (!expected) {
    if (!errors.length) oracle(`accepts invalid JSON ${JSON.stringify(text)}`);
    return "invalid";
  }
  if (errors.length) oracle(`rejects valid JSON ${JSON.stringify(text)}`);
  if (!same(actual, expected.value)) oracle(`value differs from JSON.parse on ${JSON.stringify(text)}`);
  return "valid";
}

function checkNode(node: Node, size: number): void {
  if (node.length < 0) oracle(`${node.type} node has negative length`);
  if (node.offset + node.length > size) oracle(`${node.type} node ends past the text`);
  for (const child of node.children ?? []) checkNode(child, size);
}

/** parseTree never throws, agrees with parse, and its nodes lie inside the text. */
export function treeTarget(text: string): number {
  const e1: ParseError[] = [];
  const e2: ParseError[] = [];
  const value: unknown = parse(text, e1);
  const tree = parseTree(text, e2);
  if (e1.length !== e2.length) oracle("parse and parseTree report different errors");
  if (tree) {
    checkNode(tree, text.length);
    const fromTree: unknown = getNodeValue(tree);
    if (!e1.length && !same(fromTree, value)) oracle(`tree value differs on ${JSON.stringify(text)}`);
  }
  return e1.length;
}

/** getLocation never throws. */
export function locationTarget(text: string, position: number): number {
  return getLocation(text, position).path.length;
}

/** Formatting a valid document keeps it valid and equal, and a second pass changes nothing. */
export function formatTarget(text: string, insertSpaces: boolean, keepLines: boolean, insertFinalNewline: boolean): string {
  const before = valid(text);
  if (!before) return "skipped";
  const options = { insertSpaces, keepLines, insertFinalNewline, tabSize: 2, eol: "\n" };
  const out = applyEdits(text, format(text, undefined, options));
  const after = valid(out);
  if (!after) oracle(`formatting broke ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
  else if (!same(before.value, after.value)) oracle(`formatting changed ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
  const again = applyEdits(out, format(out, undefined, options));
  if (again !== out) oracle(`not idempotent: ${JSON.stringify(text)} -> ${JSON.stringify(out)} -> ${JSON.stringify(again)}`);
  return out;
}

const isRefusal = (e: unknown) => e instanceof Error && e.message.startsWith("Can not ");

/** Setting or removing a property of a valid object does what it says. */
export function modifyPropertyTarget(text: string, key: string, value?: number): string {
  const before = valid(text);
  if (!before) return "skipped";
  let out: string;
  try {
    out = applyEdits(text, modify(text, [key], value, {}));
  } catch (e) {
    if (isRefusal(e)) return "refused";
    throw e;
  }
  const after = valid(out);
  if (!after) return oracle(`modify broke ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
  const obj = after.value as Record<string, unknown>;
  const got = Object.hasOwn(obj, key) ? obj[key] : undefined;
  if (got !== value) {
    oracle(`${JSON.stringify(key)} is ${JSON.stringify(got)}, not ${value}: ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
  }
  return out;
}

/**
 * Setting, inserting or removing an array item changes that item only, or is
 * refused. Index -1 appends; removing an item that is not there changes nothing.
 */
export function modifyItemTarget(text: string, index: number, isArrayInsertion: boolean, value?: number): string {
  const before = valid(text);
  if (!before || !Array.isArray(before.value) || index < -1) return "skipped";
  let out: string;
  try {
    out = applyEdits(text, modify(text, [index], value, { isArrayInsertion }));
  } catch (e) {
    if (isRefusal(e)) return "refused";
    throw e;
  }
  const after = valid(out);
  if (!after) return oracle(`modify broke ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
  const expected: unknown[] = before.value.slice();
  if (value === undefined) {
    if (index >= 0 && index < expected.length) expected.splice(index, 1);
  } else if (index === -1 || index >= expected.length) {
    expected.push(value);
  } else {
    expected.splice(index, isArrayInsertion ? 0 : 1, value);
  }
  if (!same(after.value, expected)) {
    oracle(`${value === undefined ? "remove" : "write"} at ${index}: ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
  }
  return out;
}
