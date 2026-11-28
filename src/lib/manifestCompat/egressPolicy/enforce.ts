/**
 * Runtime enforcement of a configured A7 US-egress policy.
 *
 * Pure with respect to the dispatch engine: it only reads the compatibility
 * config and the resolved decision, so it can be tested without importing the
 * executor stack. `open-sse/executors/dispatchPin.ts` calls this AFTER its
 * existing SSRF guard; with no matching policy the call is a no-op.
 *
 * A match that cannot be enforced here refuses dispatch (fail closed) rather
 * than silently allowing a direct egress: `baseUrl` pins the dispatch URL
 * prefix, while `proxyId` is NOT yet wired into the proxy registry from this
 * compatibility layer and is therefore rejected with an actionable error.
 */

import { loadManifestCompatConfig } from "../config";
import { assertEgressAllowed, resolveEgressPolicy } from "./policy";

export function assertManifestEgressAllowed(
  provider: string,
  url: string,
  model?: string
): void {
  const decision = resolveEgressPolicy(loadManifestCompatConfig(), {
    provider,
    model: model ?? "",
  });
  if (!decision) return;
  if (decision.baseUrl === undefined) {
    // A proxyId-only policy cannot be enforced at this seam yet. Refuse rather
    // than let traffic go direct: operators must configure `baseUrl` until the
    // registry lookup is wired.
    throw new Error(
      `Egress policy for ${provider}/${model ?? ""} needs baseUrl (proxyId-only is not enforced yet)`
    );
  }
  assertEgressAllowed(decision, url);
}
