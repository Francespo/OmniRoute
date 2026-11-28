/**
 * Owner binding and async-trigger detection for Manifest-style tasks.
 *
 * The owner is derived from the raw request headers only: POST (where an API key
 * id is available) and GET (where it is not) must produce the same string, and
 * importing the auth/database stack here would make the compat hooks heavy and
 * hard to replay in isolation. The api key is fingerprinted, never stored raw.
 */

import { createHash } from "node:crypto";

function header(request: Request, name: string): string | null {
  const value = request.headers.get(name);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function resolveTaskOwner(request: Request): string {
  const auth = header(request, "authorization") || header(request, "x-api-key");
  if (auth) {
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (token) {
      const fingerprint = createHash("sha256").update(token).digest("hex").slice(0, 32);
      return `key:${fingerprint}`;
    }
  }
  const session =
    header(request, "x-opencode-session") ||
    header(request, "x-session-key") ||
    header(request, "x-session-id");
  if (session) return `session:${session}`;
  return "dashboard";
}

/**
 * `X-Manifest-Async: true` (case-sensitive value) or multipart field
 * `async` = true / "true". Anything else — including `TRUE`, `1`, a file part —
 * leaves the request on the normal synchronous path.
 */
export function isAsyncTaskTrigger(request: Request, formData: FormData): boolean {
  if (request.headers.get("x-manifest-async") === "true") return true;
  return formData
    .getAll("async")
    .some(
      (value) =>
        value === "true" ||
        (value as unknown) === true ||
        (Array.isArray(value) && value.includes("true"))
    );
}
