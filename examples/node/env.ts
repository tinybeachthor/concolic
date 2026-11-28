// M5 target: behavior depends on environment variables.
export function logLevel(): string {
  const level = process.env.LOG_LEVEL;
  if (level === undefined) return "info";
  if (level === "trace" && process.env.NODE_ENV === "production") {
    throw new Error("planted: trace logging in production");
  }
  return level;
}
