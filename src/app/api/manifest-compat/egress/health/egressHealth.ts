/**
 * A7 health panel — derived entirely from stored registry/health data.
 *
 * This module never issues a network probe. A management GET must be cheap and
 * side-effect free: "reachable" means the configured target exists and has
 * recent successful observations, not that we touched the upstream gateway.
 */

import type { ManifestCompatConfig } from "@/lib/manifestCompat/types";

export type EgressHealth = {
  configured: boolean;
  reachable: boolean;
  status: "not_configured" | "missing_proxy" | "healthy" | "degraded" | "down" | "unknown";
  target: string | null;
  latency_ms: number | null;
};

type ProxyRow = {
  id: string;
  host?: string;
  port?: number;
  type?: string;
  status?: string;
};

type HealthRow = {
  proxyId: string;
  measured?: boolean;
  transportRate?: number | null;
  avgLatencyMs?: number | null;
  lastSeenAt?: string | null;
};

/** Strip credentials/query material from an operator-configured gateway URL. */
export function safeTargetUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    return url.origin;
  } catch {
    return "invalid-base-url";
  }
}

export function computeEgressHealth(
  config: ManifestCompatConfig,
  proxies: readonly ProxyRow[],
  stats: readonly HealthRow[]
): EgressHealth {
  const policies = config.egressPolicies ?? [];
  const proxyPolicy = policies.find((policy) => policy.proxyId?.trim());
  const baseUrlPolicy = policies.find((policy) => policy.baseUrl?.trim());
  const policy = proxyPolicy ?? baseUrlPolicy;
  if (!policy) {
    return {
      configured: false,
      reachable: false,
      status: "not_configured",
      target: null,
      latency_ms: null,
    };
  }

  if (policy.proxyId) {
    const proxyId = policy.proxyId;
    const proxy = proxies.find((row) => row.id === proxyId);
    if (!proxy) {
      return {
        configured: true,
        reachable: false,
        status: "missing_proxy",
        target: `proxy:${proxyId}`,
        latency_ms: null,
      };
    }
    const observed = stats.find((row) => row.proxyId === proxyId);
    const rate = observed?.measured ? observed.transportRate : null;
    const status =
      rate === null || rate === undefined
        ? proxy.status === "active"
          ? "unknown"
          : "down"
        : rate >= 90
          ? "healthy"
          : rate >= 50
            ? "degraded"
            : "down";
    return {
      configured: true,
      reachable: proxy.status === "active" && status !== "down",
      status,
      target: `${proxy.type ?? "http"}://${proxy.host ?? ""}:${proxy.port ?? ""}`,
      latency_ms: observed?.avgLatencyMs ?? null,
    };
  }

  // A baseUrl policy has no registry entry. We deliberately do not probe it
  // from a management GET: its health is reported as unknown until a real
  // dispatch records an observation elsewhere.
  return {
    configured: true,
    reachable: false,
    status: "unknown",
    target: safeTargetUrl(policy.baseUrl!),
    latency_ms: null,
  };
}
