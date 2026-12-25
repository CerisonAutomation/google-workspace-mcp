import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

test("installed stdio entry point exposes tools and rejects unconfirmed destructive call", async (t) => {
  const client = new Client({name:"stdio-test",version:"0.0.0"});
  const transport = new StdioClientTransport({
    command:process.execPath,
    args:[fileURLToPath(new URL("../dist/index.js",import.meta.url))],
    env:{HOME:"/nonexistent-google-mcp-test-home"},
    stderr:"pipe"
  });
  t.after(async()=>client.close());
  await client.connect(transport);
  const {tools}=await client.listTools();
  assert.ok(tools.some(t=>t.name==="gmail_send"));
  assert.ok(tools.some(t=>t.name==="apps_script_publish"));
  const result=await client.callTool({name:"gmail_send",arguments:{to:"synthetic@example.invalid",subject:"test",body:"test"}});
  assert.equal(result.isError,true);
});
