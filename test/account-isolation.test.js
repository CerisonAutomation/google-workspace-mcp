import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

test("isolated account lifecycle: explicit credentials win, refresh single-flight, no mixed identity", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "mcp-account-test-"));
  const previous = {...process.env};
  for (const key of ["GOOGLE_ACCESS_TOKEN","GOOGLE_REFRESH_TOKEN","GOOGLE_OAUTH_CLIENT_JSON","GOOGLE_OAUTH_CLIENT_ID","GOOGLE_OAUTH_CLIENT_SECRET"]) delete process.env[key];
  process.env.HOME = home;
  process.env.GOOGLE_OAUTH_CLIENT_ID = "client-A";
  t.after(async () => {
    for (const key of ["HOME","GOOGLE_ACCESS_TOKEN","GOOGLE_REFRESH_TOKEN","GOOGLE_OAUTH_CLIENT_JSON","GOOGLE_OAUTH_CLIENT_ID","GOOGLE_OAUTH_CLIENT_SECRET"]) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await rm(home,{recursive:true,force:true});
  });
  const auth = await import("../dist/auth.js");
  assert.ok(auth.APP_CONFIG_DIR.startsWith(home));
  const file = join(auth.APP_CONFIG_DIR,"credentials.json");
  await mkdir(dirname(file),{recursive:true,mode:0o700});
  const local = { client_id:"client-A", access_token:"account-A", refresh_token:"refresh-A", expires_at: Date.now()+3600000, email:"a@example.invalid", scope:"scope-A" };
  await writeFile(file,JSON.stringify(local),{mode:0o600});
  const calls = [];
  t.mock.method(globalThis,"fetch",async (url,opts)=>{
    calls.push({url:String(url),body:opts.body});
    return new Response(JSON.stringify({access_token:"new-"+opts.body.get("refresh_token"),expires_in:3600}),{status:200});
  });
  assert.equal(await auth.getAccessToken(),"account-A");
  process.env.GOOGLE_OAUTH_CLIENT_ID = "client-B";
  await assert.rejects(auth.getAccessToken(),/different OAuth client/);
  assert.equal(calls.length,0);
  process.env.GOOGLE_REFRESH_TOKEN = "refresh-B";
  assert.deepEqual(await Promise.all(Array.from({length:10},()=>auth.getAccessToken())),Array(10).fill("new-refresh-B"));
  assert.equal(calls.length,1);
  assert.deepEqual(JSON.parse(await readFile(file,"utf8")),local,"environment refresh must never overwrite the local account");
  process.env.GOOGLE_ACCESS_TOKEN="explicit-access";
  assert.equal(await auth.getAccessToken(),"explicit-access");
  assert.equal((await auth.logout()).disconnected,false);
  assert.deepEqual(JSON.parse(await readFile(file,"utf8")),local);
  assert.equal(calls.length,1);
  delete process.env.GOOGLE_ACCESS_TOKEN;
  delete process.env.GOOGLE_REFRESH_TOKEN;
  process.env.GOOGLE_OAUTH_CLIENT_ID="client-A";
  await writeFile(file,JSON.stringify({...local,expires_at:0}));
  assert.deepEqual(await Promise.all(Array.from({length:10},()=>auth.getAccessToken())),Array(10).fill("new-refresh-A"));
  assert.equal(calls.length,2);
  const refreshed=JSON.parse(await readFile(file,"utf8"));
  assert.equal(refreshed.client_id,"client-A");
  assert.equal(refreshed.refresh_token,"refresh-A");
  assert.equal(refreshed.email,local.email);
  assert.equal(refreshed.scope,local.scope);
  const next=auth.parseTokenResponse({access_token:"different-account",expires_in:3600},"client-A");
  assert.equal(next.refresh_token,undefined,"fresh login must never inherit any earlier refresh token");
  assert.throws(()=>auth.parseTokenResponse({access_token:"x",expires_in:"invalid"},"client-A"),/invalid token metadata/);
  await auth.logout();
  assert.equal(calls.length,3);
  assert.equal(calls[2].body.get("token"),"refresh-A");
  await assert.rejects(readFile(file),{code:"ENOENT"});
});
