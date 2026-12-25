import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("stored credential paths reject broad permissions and symlinks before access or revocation", { skip: process.platform === "win32" }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "mcp-private-fixture-"));
  const keys = ["HOME", "GOOGLE_ACCESS_TOKEN", "GOOGLE_REFRESH_TOKEN", "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "GOOGLE_OAUTH_CLIENT_JSON"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.HOME = home;
  process.env.GOOGLE_OAUTH_CLIENT_ID = "fixture-client";
  t.after(async () => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await rm(home, { recursive: true, force: true });
  });
  let calls = 0;
  let revokeFixture;
  t.mock.method(globalThis, "fetch", async (url) => {
    calls++;
    if (revokeFixture && String(url) === "https://oauth2.googleapis.com/revoke") return revokeFixture();
    if (process.env.GOOGLE_ACCESS_TOKEN === "fixture-explicit" && String(url) === "https://openidconnect.googleapis.com/v1/userinfo") return new Response(JSON.stringify({ email: "fixture@example.invalid" }));
    throw new Error("Unexpected network call");
  });
  const auth = await import("../dist/auth.js");
  assert.ok(auth.APP_CONFIG_DIR.startsWith(home));
  const file = join(auth.APP_CONFIG_DIR, "credentials.json");
  const token = JSON.stringify({ client_id: "fixture-client", access_token: "fixture-access", refresh_token: "fixture-refresh", expires_at: Date.now() + 3600000 });
  await mkdir(auth.APP_CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(file, token, { mode: 0o644 });
  await chmod(file, 0o644);
  await assert.rejects(auth.getAccessToken(), /not owner-private/);
  await chmod(file, 0o600);
  assert.equal(await auth.getAccessToken(), "fixture-access");
  await chmod(auth.APP_CONFIG_DIR, 0o755);
  await assert.rejects(auth.getAccessToken(), /not owner-private/);
  await chmod(auth.APP_CONFIG_DIR, 0o700);
  const outside = join(home, "outside.json");
  await writeFile(outside, token, { mode: 0o600 });
  await rm(file);
  await symlink(outside, file);
  await assert.rejects(auth.getAccessToken(), /non-symlink path/);
  await assert.rejects(auth.logout(), /non-symlink path/);
  assert.equal(await readFile(outside, "utf8"), token);
  // Active environment credentials do not load unrelated unsafe local tokens.
  process.env.GOOGLE_ACCESS_TOKEN = "fixture-explicit";
  const status = await auth.authStatus();
  assert.equal(status.valid, true);
  assert.equal(status.email, "fixture@example.invalid");
  delete process.env.GOOGLE_ACCESS_TOKEN;
  assert.equal(await readFile(outside, "utf8"), token);
  await rm(auth.APP_CONFIG_DIR, { recursive: true });
  const outsideDir = join(home, "outside-dir");
  await mkdir(outsideDir, { mode: 0o700 });
  await writeFile(join(outsideDir, "credentials.json"), token, { mode: 0o600 });
  await symlink(outsideDir, auth.APP_CONFIG_DIR);
  await assert.rejects(auth.getAccessToken(), /non-symlink path/);
  assert.equal(calls, 1);

  // The inverse gate: a pending credential mutation rejects ordinary tools.
  await rm(auth.APP_CONFIG_DIR);
  await mkdir(auth.APP_CONFIG_DIR, { mode: 0o700 });
  await writeFile(file, token, { mode: 0o600 });
  let release, entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const launched = new Promise((resolve) => { entered = resolve; });
  revokeFixture = async () => { entered(); await gate; return new Response("", { status: 200 }); };
  const logout = auth.logout();
  await launched;
  try {
    await assert.rejects(auth.withGoogleOperation(() => auth.getAccessToken()), /authorization is changing/);
  } finally { release(); }
  assert.equal((await logout).revoked, true);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.equal(calls, 2);
});
