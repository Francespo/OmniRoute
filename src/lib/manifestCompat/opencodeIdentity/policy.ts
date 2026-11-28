/**
 * A8 — pure OpenCode caller-identity policy.
 *
 * OmniRoute's executor already refuses to fabricate an OpenCode caller
 * (`OPENCODE_SYNTHESIZE_CLI_HEADERS=false`); this module only decides whether a
 * REAL caller's identity may be forwarded, or whether a free-tier route should
 * be skipped because the caller is not OpenCode. It performs no I/O and does
 * not edit the executor/header wiring.
 *
 * Identity is never inferred from a loose substring or a partial session id:
 * the staging contract requires an explicit client header / `opencode/` UA
 * prefix, or a full Manifest-format session id. Every flag is opt-in: absent
 * or false means "never" for both decisions.
 */

import { loadManifestCompatConfig } from "@/lib/manifestCompat/config";
import type { ManifestCompatConfig } from "@/lib/manifestCompat/types";

export type OpencodeHeaders = Headers | Record<string, string>;

/** Manifest staging shape: `ses_` + 12 lowercase hex + 14 alphanumerics. */
const OPENCODE_SESSION_ID = /^ses_[0-9a-f]{12}[0-9a-zA-Z]{14}$/;
/** A real OpenCode client identifies itself with this exact UA prefix. */
const OPENCODE_USER_AGENT = /^opencode\//i;

/** Case-insensitive header read for both `Headers` and plain-object inputs. */
export function headerValue(
  headers: OpencodeHeaders | null | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const getter = (headers as Headers).get;
  if (typeof getter === "function") return getter.call(headers, name) ?? undefined;

  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, string>)) {
    if (key.toLowerCase() === wanted && typeof value === "string") return value;
  }
  return undefined;
}

/**
 * Explicit OpenCode identity: a non-empty `x-opencode-client` header, or a
 * `user-agent` that starts with `opencode/`. A session id alone is NOT an
 * identity claim (it is validated separately by {@link isOpencodeSessionId}).
 */
export function hasOpencodeIdentity(headers: OpencodeHeaders | null | undefined): boolean {
  const client = headerValue(headers, "x-opencode-client");
  if (typeof client === "string" && client.trim().length > 0) return true;
  const userAgent = headerValue(headers, "user-agent");
  return typeof userAgent === "string" && OPENCODE_USER_AGENT.test(userAgent);
}

/** Strict Manifest session-id validation — no prefix-only or truncated match. */
export function isOpencodeSessionId(value: unknown): boolean {
  return typeof value === "string" && OPENCODE_SESSION_ID.test(value);
}

/**
 * OpenCode Zen free-tier id: the last path segment (case-insensitive) is
 * `big-pickle` or ends with `-free`.
 */
export function isOpencodeZenFreeModel(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const id = model.slice(model.lastIndexOf("/") + 1).toLowerCase();
  return id === "big-pickle" || id.endsWith("-free");
}

/**
 * A caller is OpenCode when it presents an explicit identity or a valid session
 * id. Kept as the shared predicate for the two opt-in decisions below.
 */
export function isOpencodeCaller(headers: OpencodeHeaders | null | undefined): boolean {
  return (
    hasOpencodeIdentity(headers) ||
    isOpencodeSessionId(headerValue(headers, "x-opencode-session"))
  );
}

/** Forward the real caller's OpenCode identity (never synthesise one). */
export function shouldForwardRealOpencodeCaller(
  headers: OpencodeHeaders,
  config: ManifestCompatConfig = loadManifestCompatConfig()
): boolean {
  return config.opencodeIdentity?.forwardRealCaller === true && isOpencodeCaller(headers);
}

/** Skip OpenCode free-tier routes for callers that are not OpenCode clients. */
export function shouldSkipFreeTierForNonOpencode(
  headers: OpencodeHeaders,
  config: ManifestCompatConfig = loadManifestCompatConfig()
): boolean {
  return config.opencodeIdentity?.skipFreeTierForNonOpencode === true && !isOpencodeCaller(headers);
}
