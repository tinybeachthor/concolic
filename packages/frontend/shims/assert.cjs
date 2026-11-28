"use strict";
const { inspect, isDeepStrictEqual } = require("./util.cjs");

class AssertionError extends Error {
  constructor(o) {
    super(o.message);
    this.name = "AssertionError";
    this.code = "ERR_ASSERTION";
    this.actual = o.actual;
    this.expected = o.expected;
    this.operator = o.operator;
    this.generatedMessage = !o.userMessage;
  }
}

function fail(actual, expected, message, operator, defaultMessage) {
  if (message instanceof Error) throw message;
  throw new AssertionError({ message: message ?? defaultMessage, actual, expected, operator, userMessage: message !== undefined });
}

function ok(value, message) {
  if (!value) fail(value, true, message, "==", "The expression evaluated to a falsy value:\n\n  assert.ok(" + inspect(value) + ")\n");
}

function assert(value, message) {
  ok(value, message);
}

Object.assign(assert, {
  AssertionError,
  ok,
  fail(message) {
    fail(undefined, undefined, message ?? "Failed", "fail", "Failed");
  },
  equal(a, b, m) {
    if (!(a == b || (a !== a && b !== b))) fail(a, b, m, "==", `${inspect(a)} == ${inspect(b)}`);
  },
  notEqual(a, b, m) {
    if (a == b) fail(a, b, m, "!=", `${inspect(a)} != ${inspect(b)}`);
  },
  strictEqual(a, b, m) {
    if (!Object.is(a, b)) fail(a, b, m, "strictEqual", `Expected values to be strictly equal:\n\n${inspect(a)} !== ${inspect(b)}\n`);
  },
  notStrictEqual(a, b, m) {
    if (Object.is(a, b)) fail(a, b, m, "notStrictEqual", `Expected "actual" to be strictly unequal to: ${inspect(b)}`);
  },
  deepEqual(a, b, m) {
    if (!isDeepStrictEqual(a, b) && JSON.stringify(a) !== JSON.stringify(b)) fail(a, b, m, "deepEqual", "Expected values to be loosely deep-equal");
  },
  deepStrictEqual(a, b, m) {
    if (!isDeepStrictEqual(a, b)) fail(a, b, m, "deepStrictEqual", "Expected values to be strictly deep-equal");
  },
  notDeepStrictEqual(a, b, m) {
    if (isDeepStrictEqual(a, b)) fail(a, b, m, "notDeepStrictEqual", 'Expected "actual" not to be strictly deep-equal to: ' + inspect(b));
  },
  throws(fn, expected, m) {
    try {
      fn();
    } catch (e) {
      if (typeof expected === "function" && expected.prototype !== undefined && !(e instanceof expected)) throw e;
      if (expected instanceof RegExp && !expected.test(String(e && e.message))) fail(e, expected, m, "throws", "The error message does not match");
      return;
    }
    fail(undefined, expected, typeof expected === "string" ? expected : m, "throws", "Missing expected exception.");
  },
  async rejects(p, expected, m) {
    try {
      await (typeof p === "function" ? p() : p);
    } catch (e) {
      if (typeof expected === "function" && expected.prototype !== undefined && !(e instanceof expected)) throw e;
      return;
    }
    fail(undefined, expected, m, "rejects", "Missing expected rejection.");
  },
  match(s, re, m) {
    if (!re.test(s)) fail(s, re, m, "match", `The input did not match the regular expression ${re}. Input:\n\n${inspect(s)}\n`);
  },
});
assert.strict = assert;
module.exports = assert;
