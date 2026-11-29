import { z } from "zod";

export const Account = z.object({
  id: z.string().regex(/^acct_[0-9]{4}$/),
  owner: z.email(),
  tier: z.enum(["free", "pro"]),
  seats: z.number().int().min(3).max(500),
});
