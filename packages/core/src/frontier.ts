// An index over the frontier's items: by branch side, then by status.
//
// A parser's frontier has tens of thousands of items on a few hundred branch
// sides, and what picks the next one (Session#pick) ranks a side first and an
// item only within it. Scanning every item for each pick cost more CPU than
// solving did; with the items grouped by side and status, a pick looks at the
// sides that have an item of the status asked for, ranks those, and scans the
// items of the best-ranked ones only.
//
// The index is kept by the item itself: its status is an accessor that moves
// it, so no assignment can leave the index behind.
import type { SideStatus } from "./session.ts";

/** what the index needs to know of an item */
export interface Indexed {
  readonly id: number;
  readonly site: string;
  readonly dir: boolean;
}

/** the sides with at least one item of each status */
export type SidesWith<T extends Indexed> = Map<SideStatus, Set<SideItems<T>>>;

/** the items of one branch side (a site and the direction it is flipped to), by status */
export class SideItems<T extends Indexed> {
  readonly site: string;
  readonly dir: boolean;
  /** `site|dir`: the key of Session#sideAttempts */
  readonly key: string;
  readonly #by = new Map<SideStatus, Set<T>>();
  readonly #with: SidesWith<T>;

  constructor(site: string, dir: boolean, sidesWith: SidesWith<T>) {
    this.site = site;
    this.dir = dir;
    this.key = `${site}|${dir}`;
    this.#with = sidesWith;
  }

  /** the items of this side that have `status`, in no particular order */
  items(status: SideStatus): ReadonlySet<T> | undefined {
    return this.#by.get(status);
  }

  /** an item of this side changes its status (`from` is undefined for a new one) */
  move(item: T, from: SideStatus | undefined, to: SideStatus): void {
    if (from !== undefined) {
      const was = this.#by.get(from)!;
      was.delete(item);
      if (!was.size) this.#with.get(from)!.delete(this);
    }
    let now = this.#by.get(to);
    if (!now) this.#by.set(to, (now = new Set()));
    if (!now.size) {
      let sides = this.#with.get(to);
      if (!sides) this.#with.set(to, (sides = new Set()));
      sides.add(this);
    }
    now.add(item);
  }
}

export class Frontier<T extends Indexed> {
  /** by site, then direction */
  readonly #sides = new Map<string, [SideItems<T> | undefined, SideItems<T> | undefined]>();
  readonly #with: SidesWith<T> = new Map();

  /** the side of a branch `site` that goes `dir` (made if it is new) */
  side(site: string, dir: boolean): SideItems<T> {
    let both = this.#sides.get(site);
    if (!both) this.#sides.set(site, (both = [undefined, undefined]));
    return (both[dir ? 1 : 0] ??= new SideItems(site, dir, this.#with));
  }

  /** the sides with an item that has `status` */
  sidesWith(status: SideStatus): ReadonlySet<SideItems<T>> {
    return this.#with.get(status) ?? NONE;
  }
}

const NONE: ReadonlySet<never> = new Set();
