// M5 target: reads a config file. File contents are symbolic inputs.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export function loadPort(dir: string): number {
  const file = path.join(dir || "/etc/app", "app.conf");
  if (!existsSync(file)) return 8080;
  const text = readFileSync(file, "utf8");
  if (!text.startsWith("port=")) throw new Error(`bad config in ${file}`);
  const port = parseInt(text.slice(5), 10);
  // planted: no upper bound check before this point
  if (port > 65535) throw new RangeError("planted: port out of range");
  return port;
}
