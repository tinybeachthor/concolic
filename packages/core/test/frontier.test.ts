// The frontier's index: which branch sides have an item of each status, kept
// as items change status (Session#pick ranks only those sides).
import { describe, expect, it } from "vitest";
import { Frontier, type Indexed, type SideItems } from "../src/frontier.ts";
import type { SideStatus } from "../src/index.ts";

class Fake implements Indexed {
  readonly id: number;
  readonly site: string;
  readonly dir: boolean;
  readonly side: SideItems<Fake>;
  #status: SideStatus = "open";

  constructor(id: number, frontier: Frontier<Fake>, site: string, dir: boolean) {
    this.id = id;
    this.site = site;
    this.dir = dir;
    this.side = frontier.side(site, dir);
    this.side.move(this, undefined, "open");
  }

  set status(to: SideStatus) {
    this.side.move(this, this.#status, to);
    this.#status = to;
  }
}

const keys = (f: Frontier<Fake>, status: SideStatus) => [...f.sidesWith(status)].map((s) => s.key).sort();
const ids = (f: Frontier<Fake>, site: string, dir: boolean, status: SideStatus) => [...(f.side(site, dir).items(status) ?? [])].map((i) => i.id).sort();

describe("frontier index", () => {
  it("keeps one side per site and direction", () => {
    const f = new Frontier<Fake>();
    expect(f.side("a", true)).toBe(f.side("a", true));
    expect(f.side("a", true)).not.toBe(f.side("a", false));
    expect(f.side("a", true)).not.toBe(f.side("b", true));
    expect(f.side("a", false).key).toBe("a|false");
  });

  it("lists the sides that have an item of a status", () => {
    const f = new Frontier<Fake>();
    const a = new Fake(0, f, "a", true);
    new Fake(1, f, "a", true);
    new Fake(2, f, "b", false);
    expect(keys(f, "open")).toEqual(["a|true", "b|false"]);
    expect(keys(f, "seen")).toEqual([]);
    expect(ids(f, "a", true, "open")).toEqual([0, 1]);

    a.status = "seen";
    expect(keys(f, "open")).toEqual(["a|true", "b|false"]);
    expect(keys(f, "seen")).toEqual(["a|true"]);
    expect(ids(f, "a", true, "open")).toEqual([1]);
    expect(ids(f, "a", true, "seen")).toEqual([0]);
  });

  it("drops a side when its last item of a status leaves, and lists it again when one comes back", () => {
    const f = new Frontier<Fake>();
    const a = new Fake(0, f, "a", true);
    const b = new Fake(1, f, "a", true);
    a.status = "deferred";
    b.status = "deferred";
    expect(keys(f, "open")).toEqual([]);
    expect(keys(f, "deferred")).toEqual(["a|true"]);

    a.status = "infeasible";
    expect(keys(f, "deferred")).toEqual(["a|true"]);
    b.status = "infeasible";
    expect(keys(f, "deferred")).toEqual([]);

    a.status = "open";
    expect(keys(f, "open")).toEqual(["a|true"]);
    expect(ids(f, "a", true, "open")).toEqual([0]);
    expect(ids(f, "a", true, "infeasible")).toEqual([1]);
  });
});
