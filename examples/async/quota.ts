// A dependency of the async targets: talks to a service that tests do not have.
export interface Quota {
  left: number;
  tier: "free" | "paid";
}

export async function loadQuota(id: string): Promise<Quota> {
  throw new Error(`no quota service (${id})`);
}

export function readFlag(name: string): boolean {
  throw new Error(`no flag service (${name})`);
}

export interface Profile {
  name: string;
  level: number;
}

export async function loadProfile(id: string): Promise<Profile> {
  throw new Error(`no profile service (${id})`);
}

export async function loadStep(n: number): Promise<number> {
  throw new Error(`no step service (${n})`);
}
