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
