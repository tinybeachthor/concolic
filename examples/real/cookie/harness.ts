// Oracle wrappers around jshttp/cookie for concolic exploration.
// A thrown Error whose message starts with "oracle:" is a property violation.
import { parseCookie, parseSetCookie, stringifyCookie, stringifySetCookie } from "./index.ts";

const oracle = (msg: string): never => {
  throw new Error("oracle: " + msg);
};
const isWs = (c: number) => c === 32 || c === 9;
const isInvalidArg =(e: unknown) => e instanceof TypeError && /^cookie \w+ is invalid/.test(e.message);

/** parseCookie must not throw, and keys never contain ';' or '=' or edge whitespace. */
export function parseCookieTarget(header: string): number {
  const obj = parseCookie(header);
  let n = 0;
  for (const k of Object.keys(obj)) {
    if (k.includes(";") || k.includes("=")) oracle(`key ${JSON.stringify(k)} has a delimiter`);
    if (k.length && (isWs(k.charCodeAt(0)) || isWs(k.charCodeAt(k.length - 1)))) oracle(`key ${JSON.stringify(k)} not trimmed`);
    if (obj[k] === undefined) oracle(`key ${JSON.stringify(k)} has undefined value`);
    n++;
  }
  return n;
}

/** parseSetCookie must not throw on any header. */
export function parseSetCookieTarget(header: string): string {
  const c = parseSetCookie(header);
  if (typeof c.name !== "string") oracle("name is not a string");
  return c.name;
}

export interface Pair {
  name: string;
  value: string;
}

/** stringifyCookie → parseCookie gives back every cookie. */
export function roundTripCookie(pairs: Pair[]): string {
  const cookies: Record<string, string> = Object.create(null);
  let i = 0;
  for (const p of pairs) cookies[p.name || `c${i++}`] = p.value;
  let header: string;
  try {
    header = stringifyCookie(cookies);
  } catch (e) {
    if (isInvalidArg(e)) return "rejected";
    throw e;
  }
  const back = parseCookie(header);
  for (const k of Object.keys(cookies)) {
    if (back[k] !== cookies[k]) {
      oracle(`${JSON.stringify(k)}: ${JSON.stringify(cookies[k])} came back as ${JSON.stringify(back[k])} via ${JSON.stringify(header)}`);
    }
  }
  return header;
}

export interface SetCookieIn {
  name: string;
  value: string;
  maxAge?: number;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  partitioned?: boolean;
  priority?: "low" | "medium" | "high";
  sameSite?: boolean | "lax" | "strict" | "none";
}

/** stringifySetCookie → parseSetCookie preserves every attribute it accepted. */
export function roundTripSetCookie(c: SetCookieIn): string {
  let header: string;
  try {
    header = stringifySetCookie(c);
  } catch (e) {
    if (isInvalidArg(e)) return "rejected";
    throw e;
  }
  const back = parseSetCookie(header);
  const expect: Record<string, unknown> = {
    name: c.name,
    value: c.value,
    maxAge: c.maxAge,
    domain: c.domain || undefined,
    path: c.path || undefined,
    httpOnly: c.httpOnly || undefined,
    secure: c.secure || undefined,
    partitioned: c.partitioned || undefined,
    priority: c.priority || undefined,
    sameSite: c.sameSite === true ? "strict" : c.sameSite || undefined,
  };
  for (const k of Object.keys(expect)) {
    const got = (back as unknown as Record<string, unknown>)[k];
    if (got !== expect[k]) {
      oracle(`${k}: ${JSON.stringify(expect[k])} came back as ${JSON.stringify(got)} via ${JSON.stringify(header)}`);
    }
  }
  return header;
}
