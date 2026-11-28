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
 * prefix, while `proxyId` is satisfied only when the applied proxy context
 * recorded by the request actually carries that registry id. This guard never
 * consults PROXY_FAIL_OPEN — a matching compatibility policy cannot be opted
 * out of at dispatch time.
 */

import { getAppliedProxyContext } from "@omniroute/open-sse/utils/appliedProxyContext.ts";
import { loadManifestCompatConfig } from "../config";
import { assertEgressAllowed, resolveEgressPolicy } from "./policy";

function appliedProxyId(): unknown {
  const proxy = getAppliedProxyContext().getStore()?.proxy as { proxyId?: unknown } | null;
  return proxy && typeof proxy === "object" ? proxy.proxyId : undefined;
}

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

  if (decision.proxyId !== undefined && appliedProxyId() !== decision.proxyId) {
    // No applied id (or the wrong proxy): the traffic would go direct / through a
    // different gateway. Refuse rather than leak the operator's egress target.
    throw new Error(
      `Egress policy for ${provider}/${model ?? ""} requires applied proxy ${decision.proxyId}`
    );
  }
  if (decision.baseUrl === undefined && decision.proxyId === undefined) {
    // A match with no enforceable target must never be blessed as direct egress.
    throw new Error(
      `Egress policy for ${provider}/${model ?? ""} needs baseUrl or proxyId to be enforced`
    );
  }
  if (decision.baseUrl !== undefined) assertEgressAllowed(decision, url);
}
