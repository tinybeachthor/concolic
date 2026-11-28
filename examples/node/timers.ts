// M5 target: virtual timers and clock, and process.exit.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Exponential backoff: waits 1s, 2s, 4s, ... (virtual time, instant). */
export async function backoff(attempts: number): Promise<number> {
  const t0 = Date.now();
  for (let i = 0; i < attempts && i < 5; i++) await sleep(1000 * 2 ** i);
  const waited = Date.now() - t0;
  if (waited === 15_000) throw new Error("planted: waited 15s");
  if (attempts < 0) process.exit(2);
  return waited;
}
