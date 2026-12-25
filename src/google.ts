import { getAccessToken } from "./auth.js";

const ALLOWED_HOSTS = new Set([
  "script.googleapis.com", "www.googleapis.com", "sheets.googleapis.com", "docs.googleapis.com",
  "gmail.googleapis.com", "calendar.googleapis.com", "tasks.googleapis.com",
  "forms.googleapis.com", "slides.googleapis.com", "drive.googleapis.com"
]);

export class GoogleApiError extends Error {
  constructor(public status: number, public body: unknown, message: string) { super(message); }
}

export function assertAllowedGoogleUrl(input: string): URL {
  const url = new URL(input);
  if (url.protocol !== "https:" || !ALLOWED_HOSTS.has(url.hostname)) throw new Error(`Google API host is not allowlisted: ${url.hostname}`);
  if (url.port) throw new Error("Nonstandard Google API ports are forbidden.");
  if (url.username || url.password) throw new Error("Credentials in URLs are forbidden.");
  return url;
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

async function responseTextWithinLimit(response: Response): Promise<string> {
  const size = Number(response.headers.get("content-length"));
  if (size > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new Error("Google API response exceeds 8 MiB. Narrow the request.");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let output = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return output + decoder.decode();
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new Error("Google API response exceeds 8 MiB. Narrow the request.");
      output += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

// Drive's query grammar requires escaping backslashes before apostrophes.
export function driveQueryLiteral(value: string): string {
  return "'" + value.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}

export async function googleRequest(input: string, options: { method?: string; body?: unknown; query?: Record<string, unknown> } = {}): Promise<unknown> {
  const url = assertAllowedGoogleUrl(input);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const method = (options.method ?? "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new Error("Google API HTTP method is not supported.");
  if (method === "GET" && options.body !== undefined) throw new Error("GET requests cannot include a body.");
  const token = await getAccessToken();
  const response = await fetch(url, {
    method,
    redirect: "error",
    headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(options.body === undefined ? {} : { "content-type": "application/json" }) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(60_000)
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new GoogleApiError(response.status, undefined, `Google API request failed (HTTP ${response.status}). Verify permissions and request parameters.`);
  }
  const responseText = await responseTextWithinLimit(response);
  let data: unknown = { ok: true, status: response.status };
  if (responseText) { try { data = JSON.parse(responseText); } catch { data = responseText; } }
  return data;
}

export function scriptUrl(path: string): string { return `https://script.googleapis.com/v1${path.startsWith("/") ? path : `/${path}`}`; }

export async function paginated(url: string, itemKey: string, query: Record<string, unknown> = {}, maxPages = 20): Promise<Record<string, unknown>> {
  const items: unknown[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  let totalBytes = 0;
  const seen = new Set<string>();
  do {
    const response = await googleRequest(url, { query: { ...query, pageToken } }) as Record<string, unknown>;
    const pageItems = response[itemKey];
    if (Array.isArray(pageItems)) {
      totalBytes += Buffer.byteLength(JSON.stringify(pageItems));
      if (totalBytes > MAX_RESPONSE_BYTES) throw new Error("Google API pagination exceeds 8 MiB. Reduce page size or maxPages.");
      for (const item of pageItems) items.push(item);
    }
    pageToken = typeof response.nextPageToken === "string" ? response.nextPageToken : undefined;
    if (pageToken && seen.has(pageToken)) throw new Error("Google API returned a repeated pagination token.");
    if (pageToken) seen.add(pageToken);
    pages += 1;
  } while (pageToken && pages < maxPages);
  return { [itemKey]: items, pages, nextPageToken: pageToken };
}
