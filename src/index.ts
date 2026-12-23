#!/usr/bin/env node

/**
 * CellarTracker MCP — entry point.
 *
 * Serves MCP over stdio (JSON-RPC over stdin/stdout). The client's first message
 * picks the protocol: the legacy `initialize` handshake or the 2026-07-28 revision.
 * All diagnostic output goes to stderr; stdout is reserved for the protocol.
 */

import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { createServer } from "./server.js";

serveStdio(() => createServer(), {
  // Clients only see "Internal server error" if createServer() throws; the cause is reported here.
  onerror: (err) => console.error("cellartracker-mcp: error:", err),
});
console.error("cellartracker-mcp: server running on stdio");
