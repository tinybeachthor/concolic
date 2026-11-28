#!/usr/bin/env node
// stdio entry point: node packages/mcp/src/main.ts
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { serveMetrics } from "../../core/src/index.ts";
import { createServer } from "./server.ts";

// --metrics-port N (or CONCOLIC_METRICS_PORT): Prometheus /metrics on 127.0.0.1
const i = process.argv.indexOf("--metrics-port");
const metricsPort = i >= 0 ? process.argv[i + 1] : process.env.CONCOLIC_METRICS_PORT;
const metricsServer = metricsPort ? await serveMetrics(Number(metricsPort)) : undefined;

const { server, close } = createServer({
  sessionDefaults: process.env.CONCOLIC_LEDGER_DIR ? { ledgerDir: process.env.CONCOLIC_LEDGER_DIR } : {},
});
await server.connect(new StdioServerTransport());
const shutdown = () => {
  metricsServer?.close();
  void close().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);
