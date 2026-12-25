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

test("MCP permission boundary denies unconfirmed sharing/invites but permits ordinary operations", async (t) => {
  const prior = process.env.GOOGLE_ACCESS_TOKEN;
  process.env.GOOGLE_ACCESS_TOKEN = "synthetic-token";
  t.after(() => prior === undefined ? delete process.env.GOOGLE_ACCESS_TOKEN : process.env.GOOGLE_ACCESS_TOKEN = prior);
  const calls = [];
  t.mock.method(globalThis,"fetch",async (url,opts)=>{
    calls.push({url:String(url),method:opts.method,body:opts.body});
    return new Response(JSON.stringify({spreadsheetId:"synthetic-id",id:"synthetic-event"}));
  });
  const server = new McpServer({name:"boundary-test",version:"0.0.0"});
  registerTools(server);
  const client = new Client({name:"test-client",version:"0.0.0"});
  const [a,b]=InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a),client.connect(b)]);
  t.after(async()=>{await client.close();await server.close()});
  const sheet={title:"Synthetic"};
  const event={summary:"Synthetic",start:"2026-01-01T10:00:00Z",end:"2026-01-01T11:00:00Z"};
  const call=(name,args)=>client.callTool({name,arguments:args});
  assert.equal((await call("sheets_create",{...sheet,shareWithEmail:"guest@example.invalid"})).isError,true);
  assert.equal((await call("calendar_create_event",{...event,attendees:["guest@example.invalid"]})).isError,true);
  assert.equal(calls.length,0);
  assert.ok(!(await call("sheets_create",sheet)).isError);
  assert.ok(!(await call("calendar_create_event",event)).isError);
  assert.equal(calls.length,2);
  assert.ok(!(await call("sheets_create",{...sheet,shareWithEmail:"guest@example.invalid",confirm:true})).isError);
  assert.ok(!(await call("calendar_create_event",{...event,attendees:["guest@example.invalid"],confirm:true})).isError);
  assert.equal(calls.length,5);
  assert.equal(JSON.parse(calls[3].body).emailAddress,"guest@example.invalid");
  assert.deepEqual(JSON.parse(calls[4].body).attendees,[{email:"guest@example.invalid"}]);
});

test("HTTP success stream limits and repeated pagination tokens fail closed", async (t) => {
  const prior = process.env.GOOGLE_ACCESS_TOKEN;
  process.env.GOOGLE_ACCESS_TOKEN = "synthetic-token";
  t.after(() => prior === undefined ? delete process.env.GOOGLE_ACCESS_TOKEN : process.env.GOOGLE_ACCESS_TOKEN = prior);
  const { paginated, driveQueryLiteral } = await import("../dist/google.js");
  let cancelled=false;
  const oversized = () => new Response(new ReadableStream({
    start(controller) {controller.enqueue(new Uint8Array(8*1024*1024+1));},
    cancel() {cancelled=true;}
  }));
  let mode="large";
  const mock=t.mock.method(globalThis,"fetch",async()=>mode==="large"? oversized():new Response(JSON.stringify({items:[1],nextPageToken:"duplicate"})));
  await assert.rejects(googleRequest("https://script.googleapis.com/v1/projects"),/exceeds 8 MiB/);
  assert.equal(cancelled,true);
  mode="paginate";
  await assert.rejects(paginated("https://script.googleapis.com/v1/projects","items"),/repeated pagination token/);
  assert.equal(mock.mock.callCount(),3);
  assert.equal(driveQueryLiteral("a\\'b"),"'a\\\\\\'b'");
});
