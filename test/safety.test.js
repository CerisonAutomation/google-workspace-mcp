import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "../dist/tools.js";
import { assertAllowedGoogleUrl, googleRequest } from "../dist/google.js";

test("rejects nonstandard ports and embedded credentials", () => {
  assert.throws(() => assertAllowedGoogleUrl("https://script.googleapis.com:444/v1/projects"));
  assert.throws(() => assertAllowedGoogleUrl("https://user:pass@script.googleapis.com/v1/projects"));
  assert.equal(assertAllowedGoogleUrl("https://script.googleapis.com:443/v1/projects").port, "");
});

test("HTTP boundary refuses redirects, bounds requests, and redacts failed response bodies", async (t) => {
  const prior = process.env.GOOGLE_ACCESS_TOKEN;
  process.env.GOOGLE_ACCESS_TOKEN = "synthetic-token";
  t.after(() => prior === undefined ? delete process.env.GOOGLE_ACCESS_TOKEN : process.env.GOOGLE_ACCESS_TOKEN = prior);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls.push({url, opts});
    return new Response('{"error":"private test fixture"}', {status: 403});
  });
  await assert.rejects(googleRequest("https://script.googleapis.com/v1/projects"), (error) => {
    assert.equal(error.status, 403);
    assert.doesNotMatch(error.message, /private test fixture|synthetic-token/);
    return true;
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.redirect, "error");
  assert.ok(calls[0].opts.signal instanceof AbortSignal);
});

test("MCP destructive schemas reject missing and false confirmations without networking", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; throw Error("Unexpected network call"); });
  const server = new McpServer({name:"safety-test",version:"0.0.0"});
  registerTools(server);
  const client = new Client({name:"safety-client",version:"0.0.0"});
  const [a,b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a),client.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); });
  const {tools} = await client.listTools();
  const destructive = tools.filter(tool => tool.annotations?.destructiveHint === true);
  assert.ok(destructive.length >= 12);
  for (const tool of destructive) {
    if (tool.name === "google_workspace_request") continue;
    assert.ok(tool.inputSchema.required.includes("confirm"), tool.name);
  }
  for (const args of [{scriptId:"synthetic",files:[{name:"Code",type:"SERVER_JS",source:""}]}, {scriptId:"synthetic",files:[{name:"Code",type:"SERVER_JS",source:""}],confirm:false}]) {
    const result = await client.callTool({name:"apps_script_publish",arguments:args});
    assert.equal(result.isError,true);
  }
  const raw = await client.callTool({name:"google_workspace_request",arguments:{url:"https://script.googleapis.com/v1/test",method:"POST"}});
  assert.equal(raw.isError,true);
  const injection = await client.callTool({name:"gmail_send",arguments:{to:"recipient@example.invalid\r\nBcc: other@example.invalid",subject:"test",body:"test",confirm:true}});
  assert.equal(injection.isError,true);
  assert.equal(requests,0);
});
