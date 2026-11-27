#!/usr/bin/env node
// stdio entry point: node packages/mcp/src/main.ts
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.ts";

const { server, close } = createServer({
  sessionDefaults: process.env.CONCOLIC_LEDGER_DIR ? { ledgerDir: process.env.CONCOLIC_LEDGER_DIR } : {},
});
await server.connect(new StdioServerTransport());
const shutdown = () => void close().finally(() => process.exit(0));
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);
