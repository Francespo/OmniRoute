/**
 * A7 — pure per-model US egress policy resolver.
 *
 * Ports the Manifest "one policy per model" staging rules without importing the
 * provider registry: a policy's `provider` field is already the id or alias an
 * operator configured, so matching is a plain string comparison.
 *
 * Fail-closed contract: `null` means no policy matched and upstream behavior is
 * allowed (the caller decides what "upstream" means). A MATCH with no `proxyId`
 * and no `baseUrl` is NOT null — it is a decision with no dispatch target, so a
 * caller that tries to dispatch it must refuse rather than silently go direct.
 */

import type { EgressPolicy, ManifestCompatConfig } from "@/lib/manifestCompat/types";

export interface EgressDecision {
  region: "US";
  proxyId?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}

export interface EgressTarget {
  provider: string;
  model: string;
}

function matchesProvider(policy: EgressPolicy, provider: string): boolean {
  return policy.provider === provider;
}

/**
 * Resolve the one policy that governs a provider/model pair. An exact
 * model-scoped rule beats a provider-only rule regardless of declaration order;
 * only then is the first provider-only rule considered.
 */
export function resolveEgressPolicy(
  config: ManifestCompatConfig,
  { provider, model }: EgressTarget
): EgressDecision | null {
  const policies = config.egressPolicies ?? [];
  const scoped = policies.find(
    (policy) => policy.model === model && matchesProvider(policy, provider)
  );
  const matched =
    scoped ?? policies.find((policy) => policy.model === undefined && matchesProvider(policy, provider));
  if (!matched) return null;

  const decision: EgressDecision = { region: "US" };
  if (matched.proxyId !== undefined) decision.proxyId = matched.proxyId;
  if (matched.baseUrl !== undefined) decision.baseUrl = matched.baseUrl;
  if (matched.headers !== undefined) decision.headers = { ...matched.headers };
  return decision;
}

/**
 * Guard a dispatch URL against a resolved policy. When the policy names a base
 * URL, the target must start with it; a decision with no target is deliberately
 * NOT blessed here — callers must refuse to dispatch it themselves.
 */
export function assertEgressAllowed(decision: EgressDecision, url: string): void {
  if (decision.baseUrl !== undefined && !url.startsWith(decision.baseUrl)) {
    throw new Error("Egress URL is not allowed by the resolved policy");
  }
}
