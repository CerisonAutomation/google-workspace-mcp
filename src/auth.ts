import { createHash, randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { constants, lstatSync, unlinkSync } from "node:fs";
import { chmod, lstat, mkdir, open as openFile, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Stats } from "node:fs";
import { execFileSync } from "node:child_process";
import open from "open";

export const APP_CONFIG_DIR = join(homedir(), ".config", "unified-appscript-mcp");
const CLIENT_FILE = join(APP_CONFIG_DIR, "client.json");
const TOKEN_FILE = join(APP_CONFIG_DIR, "credentials.json");
const LEASE_FILE = join(APP_CONFIG_DIR, "server.lock");
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

export const SCOPE_PROFILES = {
  "apps-script": [
    "openid", "email",
    "https://www.googleapis.com/auth/script.projects",
    "https://www.googleapis.com/auth/script.deployments",
    "https://www.googleapis.com/auth/script.processes",
    "https://www.googleapis.com/auth/script.metrics"
  ],
  "workspace-read": [
    "openid", "email",
    "https://www.googleapis.com/auth/script.projects.readonly",
    "https://www.googleapis.com/auth/script.deployments.readonly",
    "https://www.googleapis.com/auth/script.processes",
    "https://www.googleapis.com/auth/script.metrics",
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/spreadsheets.readonly",
    "https://www.googleapis.com/auth/documents.readonly",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/calendar.readonly"
  ],
  "workspace-full": [
    "openid", "email",
    "https://www.googleapis.com/auth/script.projects",
    "https://www.googleapis.com/auth/script.deployments",
    "https://www.googleapis.com/auth/script.processes",
    "https://www.googleapis.com/auth/script.metrics",
    "https://www.googleapis.com/auth/drive",
    "https://www.googleapis.com/auth/spreadsheets",
    "https://www.googleapis.com/auth/documents",
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/calendar",
    "https://www.googleapis.com/auth/tasks",
    "https://www.googleapis.com/auth/forms.body",
    "https://www.googleapis.com/auth/presentations"
  ]
} as const;

export type ScopeProfile = keyof typeof SCOPE_PROFILES;
export interface OAuthClient { client_id: string; client_secret?: string; project_id?: string; source?: string }
interface StoredToken { client_id?: string; access_token: string; refresh_token?: string; expires_at: number; scope?: string; token_type?: string; email?: string }

async function exists(path: string): Promise<boolean> { try { await stat(path); return true; } catch { return false; } }

function assertPrivateStats(info: Stats, kind: "file" | "directory") {
  if (kind === "file" ? !info.isFile() : !info.isDirectory()) {
    throw new Error(`OAuth credential ${kind} must be a regular, non-symlink path.`);
  }
  if (process.platform !== "win32" && ((info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid()))) {
    throw new Error(`OAuth credential ${kind} is not owner-private. Review ownership and permissions before retrying.`);
  }
}

async function checkPrivatePath(path: string, kind: "file" | "directory"): Promise<boolean> {
  try {
    assertPrivateStats(await lstat(path), kind);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readPrivateJson(path: string): Promise<unknown | undefined> {
  if (!await checkPrivatePath(APP_CONFIG_DIR, "directory") || !await checkPrivatePath(path, "file")) return undefined;
  // Validate the opened object as well, and refuse a symlink substitution.
  const handle = await openFile(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    assertPrivateStats(await handle.stat(), "file");
    try { return JSON.parse(await handle.readFile("utf8")); } catch { throw new Error("Stored OAuth credential JSON is invalid."); }
  } finally { await handle.close(); }
}

async function atomicJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await checkPrivatePath(APP_CONFIG_DIR, "directory");
  await checkPrivatePath(path, "file");
  const temp = `${path}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await chmod(temp, 0o600);
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

// One compliant stdio process per local credential directory. O_EXCL is the
// ownership boundary; never use PID age alone to steal an existing lease.
// If a process crashes mid-write, a stale marker deliberately requires a
// human to verify that the process is gone and reconcile uncertain writes.
let serverLeaseHeld = false;
export async function acquireServerLease(): Promise<() => void> {
  if (serverLeaseHeld) throw new Error("This process already owns the Google MCP credential lease.");
  await mkdir(APP_CONFIG_DIR, { recursive: true, mode: 0o700 });
  if (!await checkPrivatePath(APP_CONFIG_DIR, "directory")) throw new Error("Google MCP credential directory is unavailable.");
  let handle;
  try {
    handle = await openFile(LEASE_FILE, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      // Unsafe existing paths are rejected, not followed or replaced.
      await checkPrivatePath(LEASE_FILE, "file");
      throw new Error("Google MCP credential directory is already leased or has a stale server.lock. Stop the other server; never remove a live lease.");
    }
    throw error;
  }

  let owned: Stats;
  try {
    owned = await handle.stat();
    assertPrivateStats(owned, "file");
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n");
    await handle.sync();
  } finally { await handle.close(); }
  serverLeaseHeld = true;

  // Synchronous cleanup is essential: the Node exit event cannot await work.
  // Never remove a replacement path or a lease after interrupted tool/auth
  // activity. A stale marker is safer than silently resuming uncertain writes.
  let finished = false;
  return () => {
    if (finished || activeOperations > 0 || changingCredentials || activeRefresh) return;
    finished = true;
    try {
      const current = lstatSync(LEASE_FILE);
      if (current.isFile() && current.dev === owned.dev && current.ino === owned.ino) unlinkSync(LEASE_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error("Google MCP credential lease not removed; review server.lock before restarting.");
      }
    } finally { serverLeaseHeld = false; }
  };
}

export function parseOAuthClient(raw: unknown, source = "unknown"): OAuthClient {
  if (!raw || typeof raw !== "object") throw new Error(`Invalid OAuth client JSON: ${source}`);
  const root = raw as Record<string, unknown>;
  const candidate = (root.installed ?? root.web ?? root) as Record<string, unknown>;
  if (typeof candidate.client_id !== "string" || !candidate.client_id) throw new Error(`OAuth client_id missing: ${source}`);
  return {
    client_id: candidate.client_id,
    client_secret: typeof candidate.client_secret === "string" ? candidate.client_secret : undefined,
    project_id: typeof candidate.project_id === "string" ? candidate.project_id : undefined,
    source
  };
}

async function clientFromFile(path: string): Promise<OAuthClient | undefined> {
  if (resolve(path) === CLIENT_FILE) {
    const raw = await readPrivateJson(CLIENT_FILE);
    return raw === undefined ? undefined : parseOAuthClient(raw, CLIENT_FILE);
  }
  try { return parseOAuthClient(JSON.parse(await readFile(path, "utf8")), path); } catch { return undefined; }
}

async function newestDownloadedClient(): Promise<string | undefined> {
  const dir = join(homedir(), "Downloads");
  try {
    const names = (await readdir(dir)).filter((name) => /^client_secret_.+\.json$/i.test(name));
    const entries = await Promise.all(names.map(async (name) => ({ path: join(dir, name), mtime: (await stat(join(dir, name))).mtimeMs })));
    return entries.sort((a, b) => b.mtime - a.mtime)[0]?.path;
  } catch { return undefined; }
}

export async function detectOAuthClient(explicitPath?: string): Promise<OAuthClient | undefined> {
  if (explicitPath && process.env.GOOGLE_OAUTH_CLIENT_ID) throw new Error("Explicit OAuth client file conflicts with environment client ID.");
  if (process.env.GOOGLE_OAUTH_CLIENT_ID) return {
    client_id: process.env.GOOGLE_OAUTH_CLIENT_ID,
    client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    project_id: process.env.GOOGLE_CLOUD_PROJECT,
    source: "environment"
  };
  const specifiedPath = explicitPath ?? process.env.GOOGLE_OAUTH_CLIENT_JSON;
  if (specifiedPath) {
    const client = await clientFromFile(specifiedPath);
    if (!client) throw new Error("Explicit Google OAuth client file is missing or invalid.");
    return client;
  }
  const storedClient = await clientFromFile(CLIENT_FILE);
  if (storedClient) return storedClient;
  const candidates = [resolve("credentials.json"), resolve("oauth-config.json"), await newestDownloadedClient()].filter((value): value is string => Boolean(value));
  for (const path of [...new Set(candidates)]) {
    if (await exists(path)) {
      const client = await clientFromFile(path);
      if (client) return client;
    }
  }
  return undefined;
}

function detectGcloudProject(): string | undefined {
  if (process.env.GOOGLE_CLOUD_PROJECT) return process.env.GOOGLE_CLOUD_PROJECT;
  try {
    const result = execFileSync("gcloud", ["config", "get-value", "project"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return result && result !== "(unset)" ? result : undefined;
  } catch { return undefined; }
}

export async function setupOAuth(options: { clientFile?: string; openBrowser?: boolean } = {}): Promise<Record<string, unknown>> {
  return changeCredentials(() => setupOAuthInternal(options));
}

async function setupOAuthInternal(options: { clientFile?: string; openBrowser?: boolean }): Promise<Record<string, unknown>> {
  const client = await detectOAuthClient(options.clientFile);
  if (client) {
    if (client.source !== "environment" && client.source !== CLIENT_FILE) await atomicJson(CLIENT_FILE, client);
    return { ready: true, clientSource: client.source, projectId: client.project_id, next: "Run auth_login." };
  }
  const project = detectGcloudProject();
  const url = project ? `https://console.cloud.google.com/auth/clients?project=${encodeURIComponent(project)}` : "https://console.cloud.google.com/auth/clients";
  if (options.openBrowser !== false) await open(url, { wait: false });
  return {
    ready: false, opened: options.openBrowser !== false, url,
    limitation: "Google does not provide a general public API for creating Desktop OAuth clients. The Cloud Console page was opened at the exact required step.",
    next: "Create a Desktop app client, download its JSON, then run auth_login. The server auto-detects client_secret_*.json in Downloads."
  };
}

async function loadToken(): Promise<StoredToken | undefined> {
  const raw = await readPrivateJson(TOKEN_FILE);
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Stored OAuth token is invalid. Run auth_login.");
  const token = raw as StoredToken;
  if (typeof token.access_token !== "string" || !token.access_token ||
      typeof token.expires_at !== "number" || !Number.isFinite(token.expires_at) ||
      (token.refresh_token !== undefined && typeof token.refresh_token !== "string")) {
    throw new Error("Stored OAuth token metadata is invalid. Run auth_login.");
  }
  return token;
}

async function refresh(client: OAuthClient, refreshToken: string, previous?: StoredToken): Promise<StoredToken> {
  const body = new URLSearchParams({ client_id: client.client_id, refresh_token: refreshToken, grant_type: "refresh_token" });
  if (client.client_secret) body.set("client_secret", client.client_secret);
  const response = await fetch(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`OAuth refresh failed (HTTP ${response.status}).`);
  const data = await response.json().catch(() => { throw new Error("OAuth refresh returned invalid JSON."); }) as Record<string, unknown>;
  return parseTokenResponse(data, client.client_id, previous, refreshToken);
}

// A refresh token is only inherited when refreshing that same credential, never during a new login.
export function parseTokenResponse(data: Record<string, unknown>, clientId: string, previous?: StoredToken, refreshToken?: string): StoredToken {
  const expiry = data.expires_in ?? 3600;
  if (typeof data.access_token !== "string" || !data.access_token ||
      typeof expiry !== "number" || !Number.isFinite(expiry) || expiry <= 0 ||
      (data.token_type !== undefined && String(data.token_type).toLowerCase() !== "bearer")) {
    throw new Error("OAuth response contains invalid token metadata.");
  }
  return {
    client_id: clientId,
    access_token: data.access_token,
    refresh_token: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : refreshToken,
    expires_at: Date.now() + expiry * 1000,
    scope: typeof data.scope === "string" ? data.scope : previous?.scope,
    token_type: "Bearer",
    email: previous?.email
  };
}

// A single server process owns one credential session. Do not refresh while it is being changed.
let activeRefresh: Promise<string> | undefined;
let changingCredentials = false;
let activeOperations = 0;
const googleOperation = new AsyncLocalStorage<{ accessToken?: Promise<string> }>();
let environmentToken: { clientId: string; refreshToken: string; token: StoredToken } | undefined;

/** A complete tool invocation uses one credential session and one access token. */
export async function withGoogleOperation<T>(operation: () => Promise<T>): Promise<T> {
  if (googleOperation.getStore()) return operation();
  if (changingCredentials) throw new Error("Google authorization is changing; retry after login/logout completes.");
  activeOperations++;
  try { return await googleOperation.run({}, operation); } finally { activeOperations--; }
}

export async function getAccessToken(): Promise<string> {
  const operation = googleOperation.getStore();
  if (!operation) return getUnscopedAccessToken();
  return operation.accessToken ??= getUnscopedAccessToken();
}

async function getUnscopedAccessToken(): Promise<string> {
  if (changingCredentials) throw new Error("Google authorization is changing; retry after login/logout completes.");
  if (process.env.GOOGLE_ACCESS_TOKEN) return process.env.GOOGLE_ACCESS_TOKEN;
  if (activeRefresh) return activeRefresh;
  activeRefresh = (async () => {
    const client = await detectOAuthClient();
    const explicitRefresh = process.env.GOOGLE_REFRESH_TOKEN;
    if (!client) throw new Error("Google OAuth client is not configured. Run auth_setup, then auth_login.");
    if (explicitRefresh) {
      const cached = environmentToken;
      if (cached?.clientId === client.client_id && cached.refreshToken === explicitRefresh &&
          cached.token.expires_at > Date.now() + 60_000) return cached.token.access_token;
      const token = await refresh(client, explicitRefresh);
      environmentToken = { clientId: client.client_id, refreshToken: explicitRefresh, token };
      return token.access_token;
    }
    const stored = await loadToken();
    if (stored?.client_id !== client.client_id) throw new Error("Stored Google credentials are missing or belong to a different OAuth client. Run auth_login.");
    if (stored.access_token && Number.isFinite(stored.expires_at) && stored.expires_at > Date.now() + 60_000) return stored.access_token;
    if (!stored.refresh_token) throw new Error("Google OAuth refresh token is missing. Run auth_login.");
    const token = await refresh(client, stored.refresh_token, stored);
    await atomicJson(TOKEN_FILE, token);
    return token.access_token;
  })();
  try { return await activeRefresh; } finally { activeRefresh = undefined; }
}

async function changeCredentials<T>(operation: () => Promise<T>): Promise<T> {
  if (changingCredentials) throw new Error("Another Google authorization change is already in progress.");
  if (activeOperations > 0) throw new Error("Google Workspace operations are in progress. Retry authorization changes after they finish.");
  changingCredentials = true;
  try {
    await activeRefresh?.catch(() => {});
    environmentToken = undefined;
    return await operation();
  } finally { changingCredentials = false; }
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function accountEmail(token: string): Promise<string | undefined> {
  try {
    const response = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return undefined;
    return (await response.json() as { email?: string }).email;
  } catch { return undefined; }
}

export async function login(profile: ScopeProfile = "workspace-read", timeoutSeconds = 180): Promise<Record<string, unknown>> {
  if (process.env.GOOGLE_ACCESS_TOKEN || process.env.GOOGLE_REFRESH_TOKEN) throw new Error("Environment credentials are active. Remove them before interactive login.");
  return changeCredentials(() => loginInteractive(profile, timeoutSeconds));
}

export async function connectOAuth(options: { clientFile?: string; profile: ScopeProfile; timeoutSeconds: number }): Promise<Record<string, unknown>> {
  if (process.env.GOOGLE_ACCESS_TOKEN || process.env.GOOGLE_REFRESH_TOKEN) throw new Error("Environment credentials are active. Remove them before interactive login.");
  return changeCredentials(async () => {
    const setup = await setupOAuthInternal({ clientFile: options.clientFile, openBrowser: true });
    if (!setup["ready"]) return setup;
    return loginInteractive(options.profile, options.timeoutSeconds);
  });
}

async function loginInteractive(profile: ScopeProfile, timeoutSeconds: number): Promise<Record<string, unknown>> {
  const client = await detectOAuthClient();
  if (!client) return setupOAuthInternal({ openBrowser: true });
  if (client.source !== "environment" && client.source !== CLIENT_FILE) await atomicJson(CLIENT_FILE, client);
  const { verifier, challenge } = pkce();
  const state = randomBytes(24).toString("base64url");
  const server = createServer();
  await new Promise<void>((resolveReady, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolveReady()); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate OAuth callback port.");
  const redirectUri = `http://127.0.0.1:${address.port}/oauth2/callback`;
  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.search = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirectUri, response_type: "code", scope: [...SCOPE_PROFILES[profile]].join(" "), access_type: "offline", prompt: "consent", include_granted_scopes: "false", state, code_challenge: challenge, code_challenge_method: "S256" }).toString();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const codePromise = new Promise<string>((resolveCode, reject) => {
    timer = setTimeout(() => reject(new Error(`OAuth callback timed out after ${timeoutSeconds} seconds.`)), timeoutSeconds * 1000);
    server.on("request", (request, response) => {
      const url = new URL(request.url ?? "/", redirectUri);
      if (url.pathname !== "/oauth2/callback") { response.writeHead(404).end(); return; }
      const error = url.searchParams.get("error");
      const returnedState = url.searchParams.get("state");
      const code = url.searchParams.get("code");
      if (error || returnedState !== state || !code) {
        clearTimeout(timer);
        response.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end("<h1>Authorization failed</h1><p>Return to your MCP client.</p>");
        reject(new Error(error ?? "OAuth state/code validation failed.")); return;
      }
      clearTimeout(timer);
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<h1>Google authorization complete</h1><p>You can close this page and return to your MCP client.</p>");
      resolveCode(code);
    });
  });
  // Attach a rejection handler before opening the browser; cleanup even when launch fails.
  void codePromise.catch(() => {});
  try {
    await open(authUrl.toString(), { wait: false });
    const code = await codePromise;
    const body = new URLSearchParams({ client_id: client.client_id, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirectUri });
    if (client.client_secret) body.set("client_secret", client.client_secret);
    const response = await fetch(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`OAuth exchange failed (HTTP ${response.status}).`);
    const data = await response.json().catch(() => { throw new Error("OAuth exchange returned invalid JSON."); }) as Record<string, unknown>;
    const token = parseTokenResponse(data, client.client_id);
    if (!token.refresh_token) throw new Error("Google did not issue a refresh token. Existing credentials were not replaced. Revoke the application's consent in Google Account settings and try again.");
    token.email = await accountEmail(token.access_token);
    await atomicJson(TOKEN_FILE, token);
    return { connected: true, email: token.email, profile, scopes: token.scope?.split(" "), credentialFile: TOKEN_FILE };
  } finally { clearTimeout(timer); server.close(); server.closeAllConnections(); }
}

export async function authStatus(): Promise<Record<string, unknown>> {
  const env = !!(process.env.GOOGLE_ACCESS_TOKEN || process.env.GOOGLE_REFRESH_TOKEN);
  // An explicit access token is independent of unrelated stored credentials.
  const client = process.env.GOOGLE_ACCESS_TOKEN && !process.env.GOOGLE_OAUTH_CLIENT_ID ? undefined : await detectOAuthClient();
  const token = env ? undefined : await loadToken();
  let valid = false;
  let email: string | undefined;
  if (env || (client && token)) {
    try { email = await accountEmail(await getAccessToken()); valid = Boolean(email); } catch { valid = false; }
  }
  return { clientDetected: Boolean(client), clientSource: client?.source, projectId: client?.project_id, tokenDetected: Boolean(env || token), valid, email };
}

export async function logout(): Promise<Record<string, unknown>> {
  return changeCredentials(async () => {
    if (process.env.GOOGLE_ACCESS_TOKEN || process.env.GOOGLE_REFRESH_TOKEN) {
      return { disconnected: false, localCredentialsRemoved: false, revoked: false, note: "Environment credentials remain active. Remove them from the MCP configuration before logging out; unrelated stored credentials were not changed." };
    }
    const token = await loadToken();
    const revocable = token?.refresh_token ?? token?.access_token;
    let revoked = false;
    if (revocable) {
      try {
        const response = await fetch(REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: revocable }), redirect: "error", signal: AbortSignal.timeout(15_000) });
        revoked = response.ok;
      } catch { /* local deletion still proceeds */ }
    }
    await rm(TOKEN_FILE, { force: true });
    return { disconnected: true, localCredentialsRemoved: true, revoked, note: revocable && !revoked ? "Remote revocation was not confirmed; revoke the application in Google Account settings." : undefined };
  });
}

export function safeClientLabel(client?: OAuthClient): string | undefined { return client?.source ? basename(client.source) : undefined; }
