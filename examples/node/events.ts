// M5 target: EventEmitter, util.format and Buffer from the Node shims.
import { EventEmitter } from "node:events";
import { format } from "node:util";

export function ticks(n: number): string {
  const e = new EventEmitter();
  let got = 0;
  e.on("tick", (k: number) => {
    got += k;
  });
  for (let i = 0; i < 3; i++) e.emit("tick", n);
  if (got === 42) throw new Error(format("planted: got %d (%s)", got, Buffer.from("ok").toString("hex")));
  return format("%s=%d", "got", got);
}
