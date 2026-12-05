// Runs one input of a replay bundle on Node (V8) and prints the outcome as a
// JSON line. Usage: node replay-runner.mjs <bundle.mjs>  (input JSON on stdin)
import { pathToFileURL } from "node:url";

const describe = (e) =>
  e instanceof Error ? { name: e.name, message: e.message, stack: String(e.stack || "") } : { name: typeof e, message: String(e) };

function encode(v) {
  try {
    const s = JSON.stringify(v, function (k, x) {
      // the value before toJSON, which turns a Date into a string
      const raw = this[k];
      if (raw instanceof Date) {
        const time = raw.getTime();
        return { $date: time === time ? time : null };
      }
      if (raw instanceof Map) return { $map: Array.from(raw) };
      if (raw instanceof Set) return { $set: Array.from(raw) };
      if (typeof x === "bigint") return { $bigint: String(x) };
      if (x === undefined) return { $undefined: true };
      if (typeof x === "number" && !Number.isFinite(x)) return { $number: String(x) };
      if (typeof x === "function") return { $function: x.name || "anonymous" };
      return x;
    });
    return s === undefined ? { $undefined: true } : JSON.parse(s);
  } catch {
    return { $unserializable: String(v) };
  }
}

let done = false;
const finish = (o) => {
  if (done) return;
  done = true;
  process.stdout.write(JSON.stringify(o) + "\n", () => process.exit(0));
};
process.on("uncaughtException", (e) => finish({ status: "throw", error: describe(e), uncaught: true }));
process.on("unhandledRejection", (e) => finish({ status: "throw", error: describe(e), uncaught: true, unhandled: true }));

let data = "";
process.stdin.setEncoding("utf8");
for await (const c of process.stdin) data += c;
const mod = await import(pathToFileURL(process.argv[2]).href);
const out = await mod.replay(JSON.parse(data));
finish(out.status === "return" ? { ...out, value: encode(out.value) } : out);
