import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "../dist/tools.js";

async function connectFixture(t) {
  const prior = process.env.GOOGLE_ACCESS_TOKEN;
  process.env.GOOGLE_ACCESS_TOKEN = "fixture-account-A";
  t.after(() => prior === undefined ? delete process.env.GOOGLE_ACCESS_TOKEN : process.env.GOOGLE_ACCESS_TOKEN = prior);
  const server = new McpServer({ name: "operation-server", version: "0.0.0" });
  registerTools(server);
  const client = new Client({ name: "operation-client", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}
const call = (client, name, args) => client.callTool({ name, arguments: args });
const json = (value) => new Response(JSON.stringify(value));

test("an entire multi-step tool keeps account A and rejects credential transitions until it completes", async (t) => {
  const client = await connectFixture(t);
  let release, entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  t.after(() => release());
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const target = new URL(String(url));
    requests.push({ path: target.pathname, auth: opts.headers.authorization });
    if (target.pathname === "/v4/spreadsheets") {
      entered();
      await gate;
      return json({ spreadsheetId: "fixture-sheet" });
    }
    if (target.pathname.endsWith("/permissions")) return json({ id: "fixture-permission" });
    return json({ files: [] });
  });

  const operation = call(client, "sheets_create", { title: "Fixture", shareWithEmail: "guest@example.invalid", confirm: true });
  await started;
  try {
    // Change the synthetic token while the create request is still in flight.
    // The following permissions request must still be bound to the first token.
    process.env.GOOGLE_ACCESS_TOKEN = "fixture-account-B";
    for (const [name, args] of [["auth_logout", { confirm: true }], ["auth_setup", { openBrowser: false }]]) {
      const result = await call(client, name, args);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /operations are in progress/);
    }
    assert.equal(requests.length, 1);
  } finally { release(); }

  const result = await operation;
  assert.notEqual(result.isError, true);
  assert.deepEqual(requests.map((request) => request.auth), ["Bearer fixture-account-A", "Bearer fixture-account-A"]);
  assert.notEqual((await call(client, "drive_list_files", {})).isError, true);
  assert.equal(requests.at(-1).auth, "Bearer fixture-account-B");
  // The mutation gate is released after the operation.
  assert.notEqual((await call(client, "auth_logout", { confirm: true })).isError, true);
});

test("partial writes return reconciliation identifiers and never replay a create/version", async (t) => {
  const client = await connectFixture(t);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const path = new URL(String(url)).pathname;
    requests.push([opts.method, path]);
    if (path === "/v4/spreadsheets") return json({ spreadsheetId: "created-sheet" });
    if (path === "/v1/documents") return json({ documentId: "created-document" });
    if (path.endsWith("/content") && opts.method === "GET") return json({ files: [{ name: "appsscript", type: "JSON", source: "{}" }] });
    if (path.endsWith("/content") && opts.method === "PUT") return json({});
    if (path.endsWith("/versions")) return json({ versionNumber: 7 });
    return new Response("private failure data", { status: 503 });
  });
  const sheet = await call(client, "sheets_create", { title: "Fixture", shareWithEmail: "guest@example.invalid", confirm: true });
  assert.equal(sheet.isError, true);
  assert.match(sheet.content[0].text, /created-sheet.*sharing is unconfirmed/);
  const doc = await call(client, "docs_create", { title: "Fixture", content: "Initial text" });
  assert.equal(doc.isError, true);
  assert.match(doc.content[0].text, /created-document.*insertion is unconfirmed/);
  const publish = await call(client, "apps_script_publish", { scriptId: "fixture-script", confirm: true, files: [{ name: "Code", type: "SERVER_JS", source: "function run() {}" }] });
  assert.equal(publish.isError, true);
  assert.match(publish.content[0].text, /fixture-script.*version 7.*deployment.*unconfirmed/);
  for (const result of [sheet, doc, publish]) assert.doesNotMatch(result.content[0].text, /private failure data/);
  assert.deepEqual(requests, [
    ["POST", "/v4/spreadsheets"], ["POST", "/drive/v3/files/created-sheet/permissions"],
    ["POST", "/v1/documents"], ["POST", "/v1/documents/created-document:batchUpdate"],
    ["GET", "/v1/projects/fixture-script/content"], ["PUT", "/v1/projects/fixture-script/content"],
    ["POST", "/v1/projects/fixture-script/versions"], ["POST", "/v1/projects/fixture-script/deployments"]
  ]);
});

test("Gmail metadata fan-out is bounded, preserves order and returns continuation tokens", async (t) => {
  const client = await connectFixture(t);
  const ids = Array.from({ length: 12 }, (_, i) => ({ id: "fixture-" + i }));
  let active = 0, peak = 0;
  let receivedPage;
  t.mock.method(globalThis, "fetch", async (url) => {
    const target = new URL(String(url));
    if (target.pathname.endsWith("/messages")) {
      receivedPage = target.searchParams.get("pageToken");
      return json({ messages: ids, nextPageToken: "fixture-next-page", resultSizeEstimate: 30 });
    }
    active++;
    peak = Math.max(peak, active);
    try {
      await delay(5);
      return json({ snippet: "fixture", payload: { headers: [{ name: "from", value: "sender@example.invalid" }] } });
    } finally { active--; }
  });
  const result = await call(client, "gmail_search", { maxResults: 12, pageToken: "fixture-page" });
  assert.notEqual(result.isError, true);
  const data = JSON.parse(result.content[0].text);
  assert.equal(peak, 5);
  assert.equal(receivedPage, "fixture-page");
  assert.equal(data.nextPageToken, "fixture-next-page");
  assert.equal(data.resultSizeEstimate, 30);
  assert.deepEqual(data.messages.map((item) => item.id), ids.map((id) => id.id));
  assert.equal(data.messages[0].from, "sender@example.invalid");
});

test("Gmail aggregate limit stops later batches while waiting for launched siblings", async (t) => {
  const client = await connectFixture(t);
  const ids = Array.from({ length: 10 }, (_, i) => ({ id: "fixture-" + i }));
  let count = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const target = new URL(String(url));
    if (target.pathname.endsWith("/messages")) return json({ messages: ids });
    count++;
    return json({ snippet: "x".repeat(2 * 1024 * 1024), payload: { headers: [] } });
  });
  const result = await call(client, "gmail_search", { maxResults: 10 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Gmail search results exceed 8 MiB/);
  assert.equal(count, 5);
  assert.doesNotMatch(result.content[0].text, /xxxxxxxxxxxxxxxx/);
});

test("create without a confirmed ID reports uncertainty and never performs a second write", async (t) => {
  const client = await connectFixture(t);
  let count = 0;
  let mode = "missing";
  t.mock.method(globalThis, "fetch", async () => {
    count++;
    if (mode === "transport") throw new TypeError("private fixture");
    return json({});
  });
  for (const [name,args] of [
    ["sheets_create", { title: "Fixture", shareWithEmail: "guest@example.invalid", confirm: true }],
    ["docs_create", { title: "Fixture", content: "Initial text" }]
  ]) {
    mode = "missing";
    const missing = await call(client, name, args);
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /creation outcome is unconfirmed.*Check Drive before retrying/);
    mode = "transport";
    const failed = await call(client, name, args);
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /creation outcome is unconfirmed.*Check Drive before retrying/);
    assert.doesNotMatch(failed.content[0].text, /private fixture/);
  }
  assert.equal(count, 4);
});

test("Gmail failed metadata batch keeps its account gate until every launched sibling settles", async (t) => {
  const client = await connectFixture(t);
  let release, entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const launched = new Promise((resolve) => { entered = resolve; });
  t.after(() => release());
  let count = 0;
  let finished = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const target = new URL(String(url));
    if (target.pathname.endsWith("/messages")) return json({ messages: Array.from({ length: 10 }, (_, i) => ({ id: "fixture-" + i })) });
    count++;
    if (target.pathname.endsWith("fixture-0")) return new Response("private failure", { status: 503 });
    if (count === 5) entered();
    await gate;
    finished++;
    return json({ snippet: "fixture", payload: { headers: [] } });
  });
  const operation = call(client, "gmail_search", { maxResults: 10 });
  await launched;
  try {
    await delay(5);
    const logout = await call(client, "auth_logout", { confirm: true });
    assert.equal(logout.isError, true);
    assert.match(logout.content[0].text, /operations are in progress/);
    assert.equal(finished, 0);
  } finally { release(); }
  const result = await operation;
  assert.equal(result.isError, true);
  assert.equal(count, 5);
  assert.equal(finished, 4);
  assert.notEqual((await call(client, "auth_logout", { confirm: true })).isError, true);
});

test("Calendar continuation keeps its original time window and Sheets returns continuation tokens", async (t) => {
  const client = await connectFixture(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const target = new URL(String(url));
    calls.push(target);
    return json({ nextPageToken: "fixture-next" });
  });
  const first = await call(client, "calendar_list_events", {});
  assert.notEqual(first.isError, true);
  const data = JSON.parse(first.content[0].text);
  assert.equal(data.requestTimeMin, calls[0].searchParams.get("timeMin"));
  assert.equal(data.nextPageToken, "fixture-next");
  const invalid = await call(client, "calendar_list_events", { pageToken: data.nextPageToken });
  assert.equal(invalid.isError, true);
  assert.equal(calls.length, 1);
  const next = await call(client, "calendar_list_events", { pageToken: data.nextPageToken, timeMin: data.requestTimeMin });
  assert.notEqual(next.isError, true);
  assert.equal(calls[1].searchParams.get("timeMin"), data.requestTimeMin);
  assert.equal(calls[1].searchParams.get("pageToken"), data.nextPageToken);
  const sheets = await call(client, "sheets_list", { pageToken: "fixture-page" });
  assert.notEqual(sheets.isError, true);
  assert.equal(calls[2].searchParams.get("pageToken"), "fixture-page");
  assert.match(calls[2].searchParams.get("fields"), /nextPageToken/);
});

test("publish reports a confirmed deployment ID and rejects an unexpected ID without replay", async (t) => {
  const client = await connectFixture(t);
  let mode = "new";
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const path = new URL(String(url)).pathname;
    requests.push([opts.method, path]);
    if (path.endsWith("/content") && opts.method === "GET") return json({ files: [{ name: "appsscript", type: "JSON", source: "{}" }] });
    if (path.endsWith("/content") && opts.method === "PUT") return json({});
    if (path.endsWith("/versions")) return json({ versionNumber: 8 });
    return json({ deploymentId: mode === "new" ? "fixture-new-deployment" : "different-deployment" });
  });
  const args = { scriptId: "fixture-script", confirm: true, files: [{ name: "Code", type: "SERVER_JS", source: "function run() {}" }] };
  const created = await call(client, "apps_script_publish", args);
  assert.notEqual(created.isError, true);
  assert.equal(JSON.parse(created.content[0].text).deployment.deploymentId, "fixture-new-deployment");
  mode = "mismatch";
  const mismatch = await call(client, "apps_script_publish", { ...args, deploymentId: "fixture-existing-deployment" });
  assert.equal(mismatch.isError, true);
  assert.match(mismatch.content[0].text, /version 8.*no deployment ID was confirmed/);
  assert.equal(requests.length, 8);
  assert.deepEqual(requests.at(-1), ["PUT", "/v1/projects/fixture-script/deployments/fixture-existing-deployment"]);
});

test("serialized tool response is bounded even when Docs duplicates a single HTTP response", async (t) => {
  const client = await connectFixture(t);
  t.mock.method(globalThis, "fetch", async () => json({
    title: "Fixture",
    body: { content: [{ paragraph: { elements: [{ textRun: { content: "x".repeat(4.5 * 1024 * 1024) } }] } }] }
  }));
  const result = await call(client, "docs_get", { documentId: "fixture-document" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /tool result exceeds 8 MiB/);
  assert.doesNotMatch(result.content[0].text, /xxxxxxxxxxxxxxxx/);
});
