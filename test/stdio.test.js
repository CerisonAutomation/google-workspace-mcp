import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { mkdtemp, writeFile, readFile, stat, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "mcp-stdio-fixture-"));
  const log = join(home, "requests.jsonl");
  const preload = join(home, "mock-fetch.mjs");
  const lock = join(home, ".config", "unified-appscript-mcp", "server.lock");
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  });

  // This child-process preload replaces every fetch. It never allows an
  // actual Google request, even if the test accidentally invokes a new tool.
  await writeFile(preload, [
    'import { appendFileSync } from "node:fs";',
    'globalThis.fetch = async (input, options = {}) => {',
    '  const url = new URL(String(input));',
    '  const authorization = new Headers(options.headers).get("authorization");',
    '  appendFileSync(process.env.MCP_FIXTURE_LOG, JSON.stringify({ url: url.href, method: options.method ?? "GET", authorization, body: options.body }) + "\\n");',
    '  if (authorization !== "Bearer fixture-access-token") throw new Error("Unexpected test authorization");',
    '  if (url.href === "https://openidconnect.googleapis.com/v1/userinfo") return new Response(JSON.stringify({ email: "fixture@example.invalid" }));',
    '  if (url.href === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send" && options.method === "POST") {',
    '    if (process.env.MCP_FIXTURE_BLOCK === "1") await new Promise(() => {});',
    '    return new Response(JSON.stringify({ id: "fixture-message" }));',
    '  }',
    '  throw new Error("Unexpected fixture request");',
    '};'
  ].join("\n"), { mode: 0o600 });

  function makeClient(block = false) {
    const client = new Client({ name: "stdio-fixture", version: "0.0.0" });
    clients.push(client);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", preload, entry],
      env: {
        HOME: home,
        USERPROFILE: home,
        GOOGLE_ACCESS_TOKEN: "fixture-access-token",
        GOOGLE_REFRESH_TOKEN: "",
        GOOGLE_OAUTH_CLIENT_ID: "",
        GOOGLE_OAUTH_CLIENT_JSON: "",
        MCP_FIXTURE_LOG: log,
        MCP_FIXTURE_BLOCK: block ? "1" : "0"
      },
      stderr: "pipe"
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    return { client, transport, stderr: () => stderr };
  }
  async function requests() {
    try { return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
  }
  return { home, lock, makeClient, requests };
}

const mail = { to: "recipient@example.invalid", subject: "Fixture", body: "Synthetic body" };

test("authenticated stdio entry point uses synthetic token, rejects unconfirmed send and excludes another process", async (t) => {
  const f = await fixture(t);
  const primary = f.makeClient();
  await primary.client.connect(primary.transport);
  const lease = JSON.parse(await readFile(f.lock, "utf8"));
  assert.equal(lease.pid, primary.transport.pid);
  if (process.platform !== "win32") assert.equal((await stat(f.lock)).mode & 0o777, 0o600);

  const { tools } = await primary.client.listTools();
  assert.ok(tools.some((tool) => tool.name === "gmail_send"));
  assert.ok(tools.some((tool) => tool.name === "apps_script_publish"));
  const status = await primary.client.callTool({ name: "auth_status", arguments: {} });
  assert.notEqual(status.isError, true);
  assert.equal(JSON.parse(status.content[0].text).email, "fixture@example.invalid");
  assert.equal((await primary.client.callTool({ name: "gmail_send", arguments: mail })).isError, true);
  assert.equal((await f.requests()).length, 1, "unconfirmed send must not reach fetch");
  const sent = await primary.client.callTool({ name: "gmail_send", arguments: { ...mail, confirm: true } });
  assert.notEqual(sent.isError, true);
  const requests = await f.requests();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].authorization, "Bearer fixture-access-token");
  assert.equal(requests[1].url, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
  const raw = Buffer.from(JSON.parse(requests[1].body).raw, "base64url").toString("utf8");
  assert.match(raw, /To: recipient@example\.invalid\r\nSubject: Fixture/);

  const secondary = f.makeClient();
  await assert.rejects(secondary.client.connect(secondary.transport));
  assert.equal((await f.requests()).length, 2);
  assert.deepEqual(JSON.parse(await readFile(f.lock, "utf8")), lease);
  assert.match(secondary.stderr(), /credential directory is already leased/);

  await primary.client.close();
  await assert.rejects(readFile(f.lock), { code: "ENOENT" });

  // An idle normal shutdown releases the lease, allowing a new owner.
  const revived = f.makeClient();
  await revived.client.connect(revived.transport);
  assert.equal(JSON.parse(await readFile(f.lock, "utf8")).pid, revived.transport.pid);
  await revived.client.close();
  await assert.rejects(readFile(f.lock), { code: "ENOENT" });
});

test("interrupting an in-flight authenticated tool leaves a stale lease; another process cannot steal it", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  const primary = f.makeClient(true);
  await primary.client.connect(primary.transport);
  const leaseBefore = await readFile(f.lock, "utf8");
  const pid = primary.transport.pid;
  assert.ok(pid);
  const running = primary.client.callTool({ name: "gmail_send", arguments: { ...mail, confirm: true } });
  // Attach rejection handler immediately; termination is expected.
  void running.catch(() => {});
  for (let i = 0; i < 200 && (await f.requests()).length === 0; i++) await delay(25);
  assert.equal((await f.requests()).length, 1);
  process.kill(pid, "SIGTERM");
  await assert.rejects(running);
  await primary.client.close();
  assert.equal(await readFile(f.lock, "utf8"), leaseBefore, "the interrupted write keeps the lock for explicit reconciliation");

  const secondary = f.makeClient();
  await assert.rejects(secondary.client.connect(secondary.transport));
  assert.equal(await readFile(f.lock, "utf8"), leaseBefore);
  assert.equal((await f.requests()).length, 1);

  // Only test-created synthetic data: explicit recovery after the known child
  // is stopped. The real server does not automatically remove stale leases.
  await rm(f.lock);
  const recovered = f.makeClient();
  await recovered.client.connect(recovered.transport);
  await recovered.client.close();
  await assert.rejects(readFile(f.lock), { code: "ENOENT" });
});

test("an existing symlink lease is refused without touching its target", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  const primary = f.makeClient();
  await primary.client.connect(primary.transport);
  await primary.client.close();
  const outside = join(f.home, "outside.txt");
  await writeFile(outside, "preserve-me", { mode: 0o600 });
  await symlink(outside, f.lock);
  const secondary = f.makeClient();
  await assert.rejects(secondary.client.connect(secondary.transport));
  assert.equal(await readFile(outside, "utf8"), "preserve-me");
  assert.equal(await readFile(f.lock, "utf8"), "preserve-me");
  assert.equal((await f.requests()).length, 0);
});
