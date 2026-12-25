#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./tools.js";
import { acquireServerLease } from "./auth.js";

// The lifetime lease is acquired before the stdio transport can accept work.
const releaseLease = await acquireServerLease();
process.once("exit", releaseLease);
// Default signal termination may not emit "exit". Exit explicitly so idle
// sessions can release their lease; interrupted operations leave it stale.
process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));
process.once("SIGHUP", () => process.exit(129));

const server = new McpServer({ name: "unified-appscript-mcp", version: "0.1.0" }, {
  instructions: "Unified Google Apps Script and Workspace MCP. Call auth_status first. If not connected, call auth_setup; it auto-detects credentials or opens the Google Cloud client page. Then call auth_login, which automatically opens the Google consent page. Require explicit user confirmation before tools marked destructive."
});
registerTools(server);
await server.connect(new StdioServerTransport());
