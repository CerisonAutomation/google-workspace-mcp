import { withGoogleOperation } from "./auth.js";

export const MAX_TOOL_RESULT_BYTES = 8 * 1024 * 1024;

function text(value: unknown) {
  const serialized = JSON.stringify(value, null, 2);
  if (typeof serialized !== "string") throw new Error("Google tool returned no recognized result.");
  if (Buffer.byteLength(serialized, "utf8") > MAX_TOOL_RESULT_BYTES) {
    throw new Error("Google tool result exceeds 8 MiB. Narrow reads; reconcile any write outcome before repeating it.");
  }
  return { content: [{ type: "text" as const, text: serialized }] };
}

function failure(error: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] };
}

export const wrapLocalTool = <T extends Record<string, unknown>>(fn: (args: T) => Promise<unknown>) =>
  async (args: T) => { try { return text(await fn(args)); } catch (error) { return failure(error); } };

export const wrapGoogleTool = <T extends Record<string, unknown>>(fn: (args: T) => Promise<unknown>) =>
  wrapLocalTool((args: T) => withGoogleOperation(() => fn(args)));

/** Only include a provider resource identifier in reconciliation messages. */
export function resourceId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(value) ? value : undefined;
}
