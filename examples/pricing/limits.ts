// Dependency of checkout(): talks to a database that tests do not have.
export interface Limits {
  maxItems: number;
  tier: "free" | "pro" | "enterprise";
  /** account credit subtracted from enterprise orders */
  credit: number;
}

export async function loadLimits(userId: string): Promise<Limits> {
  throw new Error(`no database connection (user ${userId})`);
}
