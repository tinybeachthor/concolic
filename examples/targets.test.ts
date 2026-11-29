// Ordinary tests of some example targets, as a project would have them. They
// are what `scripts/bench-explore.ts --tests` seeds exploration from.
import { describe, expect, it } from "vitest";
import { checksum } from "./bits.ts";
import { quote } from "./classify.ts";
import { pipeline } from "./deep.ts";
import { orderTotal } from "./orders.ts";
import { parseCookieTarget, parseSetCookieTarget, roundTripCookie, roundTripSetCookie } from "./real/cookie/harness.ts";
import { formatLog, parseDuration } from "./strings.ts";
import { parseFlag, strictness, total } from "./text.ts";

describe("example targets", () => {
  it("quotes prices", () => {
    expect(quote(30, false, 2)).toBe("guest:20");
    expect(quote(70, true, 10)).toBe("member:48");
    expect(quote(55, false, 5)).toBe("guest:50");
    expect(quote(200, false, 1)).toBe("invalid age");
    expect(quote(20, false, 0)).toBe("empty");
  });

  it("checksums", () => {
    expect(checksum(1, 2)).toBe(10);
    expect(checksum(3, 4, true)).toBe(28);
    expect(pipeline(1, 4, 2, 3)).toBeTypeOf("number");
  });

  it("parses durations and formats logs", () => {
    expect(parseDuration("30s")).toBe(30);
    expect(parseDuration("2h")).toBe(7200);
    expect(parseDuration("1d")).toBe(86400);
    expect(parseDuration("nope")).toBe(-1);
    expect(formatLog("info", "started")).toBe("[INFO] started");
    expect(formatLog("error", "failed", 3)).toBe("[ERROR] failed (3)");
  });

  it("parses flags and sums items", () => {
    expect(parseFlag("--verbose")).toBe("verbose");
    expect(parseFlag("--Name=value")).toBe("name");
    expect(total([{ qty: 1 }, { qty: 2 }])).toBe(3);
    expect(strictness(true)).toBe(2);
    expect(strictness(false)).toBe(0);
  });

  it("totals orders", () => {
    const item = { sku: "a", qty: 2, price: 5 };
    expect(orderTotal({ id: "ord_1", items: [item], shipping: { kind: "pickup" } })).toBe(10);
    expect(orderTotal({ id: "ord_2", items: [item], coupon: "HALF", shipping: { kind: "delivery", zip: "12345", express: false } })).toBe(10);
    expect(() => orderTotal({ id: "x", items: [], shipping: { kind: "pickup" } })).toThrow("bad id");
  });

  it("round-trips cookies", () => {
    expect(parseCookieTarget("a=1; b=2")).toBe(2);
    expect(parseSetCookieTarget("sid=abc; Path=/; HttpOnly")).toBe("sid");
    expect(roundTripCookie([{ name: "a", value: "1" }])).toBe("a=1");
    expect(
      roundTripSetCookie({ name: "sid", value: "abc", maxAge: 60, domain: "example.com", path: "/", secure: true, sameSite: "lax" }),
    ).toContain("sid=abc");
  });
});
