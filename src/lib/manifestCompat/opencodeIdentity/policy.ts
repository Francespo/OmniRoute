/**
 * A8 — pure OpenCode caller-identity policy.
 *
 * OmniRoute's executor already refuses to fabricate an OpenCode caller
 * (`OPENCODE_SYNTHESIZE_CLI_HEADERS=false`); this module only decides whether a
 * REAL caller's identity may be forwarded, or whether a free-tier route should
 * be skipped because the caller is not OpenCode. It performs no I/O and does
 * not edit the executor/header wiring.
 *
 * Every flag is opt-in: absent or false means "never" for both decisions.
 */

import { loadManifestCompatConfig } from "@/lib/manifestCompat/config";
import type { ManifestCompatConfig } from "@/lib/manifestCompat/types";

export type OpencodeHeaders = Headers | Record<string, string>;

/** Case-insensitive header read for both `Headers` and plain-object inputs. */
function headerValue(headers: OpencodeHeaders, name: string): string | undefined {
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
 * An OpenCode client is identified by an `opencode` token in the user-agent or
 * an `x-opencode-session` session id. Everything else — including a missing
 * header or a session id without the `ses_` prefix — is a non-OpenCode caller.
 */
export function isOpencodeCaller(headers: OpencodeHeaders): boolean {
  const userAgent = headerValue(headers, "user-agent");
  if (typeof userAgent === "string" && userAgent.toLowerCase().includes("opencode")) return true;
  const session = headerValue(headers, "x-opencode-session");
  return typeof session === "string" && session.trim().startsWith("ses_");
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
