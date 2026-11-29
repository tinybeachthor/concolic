import assert from "node:assert/strict";
import { test } from "node:test";
import { inc } from "../src/target.ts";

inc(500);
test("in a passing file", () => assert.equal(inc(501), 502));
