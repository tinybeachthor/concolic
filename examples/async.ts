// Async targets: promises nobody awaits, work left behind after a return.

/** The save is not awaited: its rejection is unhandled, the call itself returns. */
export async function fireAndForget(n: number): Promise<number> {
  const save = async (): Promise<void> => {
    if (n < -5) throw new Error("planted: save failed");
  };
  save();
  return n * 2;
}

/** A rejection that is handled in the same microtask run is no failure. */
export async function lateHandled(n: number): Promise<number> {
  const p = (async (): Promise<number> => {
    if (n < 0) throw new Error("late");
    return n;
  })();
  await null;
  try {
    return await p;
  } catch {
    return 0;
  }
}

/** A promise that is only handled by a later timer was unhandled before it. */
export async function handledTooLate(n: number): Promise<number> {
  const p = Promise.reject(new Error("planted: too late"));
  if (n > 3) setTimeout(() => p.catch(() => {}), 10);
  else p.catch(() => {});
  return n;
}

/** An interval nobody clears does not keep the run alive once the target returned. */
export async function pollOnce(n: number): Promise<number> {
  setInterval(() => {}, 10);
  if (n === 7) throw new Error("planted: seven");
  return n;
}

/** A timer the target left behind throws after it returned: that is an uncaught exception. */
export async function lateThrow(n: number): Promise<number> {
  if (n > 100) setTimeout(() => { throw new Error("planted: late throw"); }, 5);
  return n;
}

// ---- mocks that fail -------------------------------------------------------
import { loadQuota, readFlag } from "./async/quota.ts";

/** Gives up only after three failed tries: reachable once each try can fail. */
export async function withRetry(id: string): Promise<number> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const q = await loadQuota(id);
      return q.left;
    } catch {
      // try again
    }
  }
  if (id.length > 3) throw new Error("planted: gave up on a long id");
  return -1;
}

/** No handler: a failure of the dependency just passes through. */
export async function passThrough(id: string): Promise<number> {
  const q = await loadQuota(id);
  return q.tier === "paid" ? q.left * 2 : q.left;
}

/** The fallback path has a bug that only a failing flag service reaches. */
export function withFallback(name: string): string {
  let on: boolean;
  try {
    on = readFlag(name);
  } catch {
    if (name.startsWith("beta")) throw new Error("planted: fallback broke");
    on = false;
  }
  return on ? "on" : "off";
}

/** Starts the load and forgets it: if it fails, nobody handles that. */
export async function warmUp(id: string): Promise<string> {
  loadQuota(id);
  return `warming ${id}`;
}

// ---- completion order ------------------------------------------------------
import { loadProfile, loadStep } from "./async/quota.ts";

/** Whichever response lands last wins: a stale one can overwrite a newer one. */
export async function lastWriterWins(a: string, b: string): Promise<string> {
  let shown = "";
  await Promise.all([
    loadProfile(a).then((p) => { shown = p.name; }),
    loadProfile(b).then((p) => { shown = p.name; }),
  ]);
  // the first request's answer arrived after the second one's
  if (shown === "admin") throw new Error("planted: stale admin response shown");
  return shown;
}

/** A request against a timeout: the answer must beat 1000 ms. */
export async function withTimeout(id: string): Promise<number> {
  const slow = new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000));
  const p = await Promise.race([loadProfile(id), slow]);
  if (p === null) throw new Error("planted: timed out");
  return p.level;
}

/** Three loads started together; a bug for one order of their answers only. */
export async function threeSteps(): Promise<number[]> {
  const seen: number[] = [];
  await Promise.all([1, 2, 3].map((n) => loadStep(n).then(() => { seen.push(n); })));
  if (seen[0] === 3 && seen[1] === 1) throw new Error("planted: step 3 came first, then 1");
  return seen;
}

// ---- generators and cancellation -------------------------------------------

/** Nothing here runs until something draws from the generator. */
export function* countUp(n: number): Generator<number> {
  for (let i = 0; i < n && i < 5; i++) {
    if (i === 3 && n === 4) throw new Error("planted: fourth value");
    yield i;
  }
}

export async function* greet(name: string): AsyncGenerator<string> {
  if (name.startsWith("boom")) throw new Error("planted: boom");
  yield `hello ${name}`;
  if (name.length > 5) yield "long name";
}

/** The abort listener rejects a promise the target waits for. */
export async function cancellable(n: number): Promise<string> {
  const ctl = new AbortController();
  const p = new Promise<string>((resolve, reject) => {
    ctl.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    setTimeout(() => resolve("done"), 10);
  });
  if (n > 5) ctl.abort();
  try {
    return await p;
  } catch {
    if (n > 9) throw new Error("planted: abort of a big job");
    return "cancelled";
  }
}

/** A deadline on virtual time: a slow job loses to AbortSignal.timeout. */
export async function raceDeadline(n: number): Promise<string> {
  const signal = AbortSignal.timeout(100);
  const timedOut = new Promise<boolean>((resolve) => signal.addEventListener("abort", () => resolve(true)));
  const work = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), n > 50 ? 200 : 20));
  if (await Promise.race([timedOut, work])) throw new Error("planted: deadline");
  return "ok";
}

/** A promise parameter: its value is the input. */
export async function sumLater(xs: Promise<number[]>): Promise<number> {
  const list = await xs;
  if (list.length > 2 && list[0] === 7) throw new Error("planted: seven first");
  return list.reduce((a, b) => a + b, 0);
}

/** An async iterable parameter: the elements are the input. */
export async function drainStream(source: AsyncIterable<string>): Promise<number> {
  let n = 0;
  for await (const chunk of source) {
    if (chunk === "stop" && n > 0) throw new Error("planted: stop after data");
    n++;
  }
  return n;
}

/** A promise inside an object. */
export async function useConfig(cfg: { level: Promise<number>; name: string }): Promise<string> {
  const level = await cfg.level;
  if (level === 42 && cfg.name === "root") throw new Error("planted: root at 42");
  return `${cfg.name}:${level}`;
}

/** An async callback: what it resolves to is an input. */
export async function withHook(n: number, onDone: (n: number) => Promise<boolean>): Promise<string> {
  if (n > 3 && (await onDone(n))) throw new Error("planted: hook said yes");
  return "ok";
}

/** A synchronous callback, called once per item. */
export function keepSome(items: number[], keep: (x: number) => boolean): number {
  let kept = 0;
  for (const x of items) if (keep(x)) kept++;
  if (kept >= 2) throw new Error("planted: kept two");
  return kept;
}

interface Store {
  load(id: string): Promise<string>;
  log: (message: string) => void;
}

/** Methods of a parameter object are callbacks too. */
export async function viaStore(store: Store, id: string): Promise<string> {
  const value = await store.load(id);
  if (value === "corrupt") throw new Error("planted: corrupt value");
  store.log(value);
  return value;
}

/** An async callback that can fail: a failure after a partial send is mishandled. */
export async function notifyAll(n: number, notify: (i: number) => Promise<boolean>): Promise<number> {
  let sent = 0;
  for (let i = 0; i < n && i < 3; i++) {
    try {
      if (await notify(i)) sent++;
    } catch {
      if (sent > 0) throw new Error("planted: failed after a partial send");
    }
  }
  return sent;
}

/** A promise parameter that can reject. */
export async function readInput(text: Promise<string>): Promise<string> {
  try {
    return await text;
  } catch {
    throw new Error("planted: input promise rejected");
  }
}
