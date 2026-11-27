// M3 target: needs steering. Every path past the id check calls
// loadLimits(), which always throws without a database, so the planted bug
// is reachable only after loadLimits is mocked.
import { loadLimits } from "./limits.ts";

export async function checkout(userId: string, cart: number[]): Promise<number> {
  if (!userId.startsWith("u_") || userId.length !== 6) throw new Error("bad user id");
  const limits = await loadLimits(userId);
  if (cart.length > limits.maxItems) throw new Error("too many items");

  let total = 0;
  for (let i = 0; i < cart.length; i++) {
    const price = cart[i]!;
    if (price < 0) throw new Error("negative price");
    total += price;
  }

  const net = limits.tier === "enterprise" ? total - limits.credit : total;
  // planted: enterprise orders of 4+ items whose net lands on 1337
  if (limits.tier === "enterprise" && cart.length >= 4 && net === 1337) {
    throw new Error("planted: fraud check misfires");
  }
  return net;
}
