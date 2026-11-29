import { expect, it } from "vitest";
import { lookup, session } from "../src/target.ts";

const TOKEN = "session:abcdefghijkl#mnopqrstuvwxyz01234";

it("accepts a token", () => expect(session(TOKEN, 1)).toBe("ok"));
it("rejects another prefix", () => expect(session("x", 0)).toBe("no"));
it("rejects a short token", () => expect(session("session:", 2)).toBe("bad length"));
it("looks up", () => expect(lookup({ table: "orders", id: 1 })).toBe("orders"));
