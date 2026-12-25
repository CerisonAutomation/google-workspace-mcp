import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "../dist/tools.js";

async function connectFixture(t) {
  const prior = process.env.GOOGLE_ACCESS_TOKEN;
  process.env.GOOGLE_ACCESS_TOKEN = "synthetic-token";
  t.after(() => prior === undefined ? delete process.env.GOOGLE_ACCESS_TOKEN : process.env.GOOGLE_ACCESS_TOKEN = prior);
  const server = new McpServer({ name: "contract-server", version: "0.0.0" });
  registerTools(server);
  const client = new Client({ name: "contract-client", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

test("Apps Script run requires deploymentId and confirmation before requesting the API", async (t) => {
  const client = await connectFixture(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls.push({ url: String(url), method: opts.method, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ done: true, response: { result: 42 } }));
  });
  const call = (args) => client.callTool({ name: "apps_script_run_function", arguments: args });
  const args = { deploymentId: "example-deployment", functionName: "doWork", parameters: [1, "x"], devMode: true };
  assert.equal((await call(args)).isError, true);
  assert.equal((await call({ scriptId: "wrong-project-id", functionName: "doWork", confirm: true })).isError, true);
  assert.equal(calls.length, 0);
  const result = await call({ ...args, confirm: true });
  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://script.googleapis.com/v1/scripts/example-deployment:run");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].body, { function: "doWork", parameters: [1, "x"], devMode: true });
  assert.deepEqual(JSON.parse(result.content[0].text), { done: true, response: { result: 42 } });
});

test("Apps Script HTTP success, timeout and server failures cannot masquerade as completed operations", async (t) => {
  const client = await connectFixture(t);
  let response;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (response instanceof Error) throw response;
    return response;
  });
  const call = () => client.callTool({ name: "apps_script_run_function", arguments: { deploymentId: "example-deployment", functionName: "doWork", confirm: true } });
  const cases = [
    [new Response(JSON.stringify({ done: true, error: { code: 3, message: "private-fixture" } })), /execution failed/],
    [new Response(JSON.stringify({ done: false })), /completion is unconfirmed/],
    [new Response(JSON.stringify({ done: true })), /no recognized result/],
    [new Response("not JSON"), /Unrecognized/],
    [new DOMException("private-fixture", "TimeoutError"), /outcome is unconfirmed/],
    [new TypeError("private-fixture"), /outcome is unconfirmed/],
    [new Response("private-fixture", { status: 503 }), /outcome is unconfirmed/],
  ];
  for (const [fixture, expected] of cases) {
    response = fixture;
    const result = await call();
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, expected);
    assert.match(result.content[0].text, /Check execution history before retrying/);
    assert.doesNotMatch(result.content[0].text, /private-fixture/);
  }
  assert.equal(calls, cases.length, "each attempt must issue exactly one request");
});

test("Drive share denies ownership transfer and unconfirmed writes; list-only query flags stay on list", async (t) => {
  const client = await connectFixture(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const target = new URL(String(url));
    calls.push({ target, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(target.pathname.endsWith("/permissions") ? { id: "fixture-permission" } : { files: [] }));
  });
  const call = (name, args) => client.callTool({ name, arguments: args });
  const share = { fileId: "fixture-file", emailAddress: "user@example.invalid", role: "writer" };
  assert.equal((await call("drive_share_file", share)).isError, true);
  assert.equal((await call("drive_share_file", { ...share, role: "owner", confirm: true })).isError, true);
  assert.equal(calls.length, 0);
  const result = await call("drive_share_file", { ...share, confirm: true });
  assert.notEqual(result.isError, true);
  assert.equal(calls[0].target.pathname, "/drive/v3/files/fixture-file/permissions");
  assert.equal(calls[0].target.searchParams.get("supportsAllDrives"), "true");
  assert.equal(calls[0].target.searchParams.has("includeItemsFromAllDrives"), false);
  assert.equal(calls[0].target.searchParams.get("sendNotificationEmail"), "false");
  assert.deepEqual(calls[0].body, { type: "user", role: "writer", emailAddress: "user@example.invalid" });
  assert.notEqual((await call("drive_list_files", {})).isError, true);
  assert.equal(calls[1].target.searchParams.get("includeItemsFromAllDrives"), "true");
  assert.notEqual((await call("drive_get_file", { fileId: "fixture-file" })).isError, true);
  assert.equal(calls[2].target.searchParams.has("includeItemsFromAllDrives"), false);
});
