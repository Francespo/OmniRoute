/**
 * A7 — apply a configured proxy id to a resolved proxyInfo.
 *
 * `safeResolveProxy` resolves OmniRoute's own proxy assignment (account, provider,
 * global, …). A Manifest compatibility policy may instead require a specific
 * registry proxy; this module performs that override at the edge of resolution,
 * after every existing guard has run. With no policy (or a policy without a
 * proxyId) it returns the input reference untouched — the config-off path is a
 * strict no-op.
 *
 * Fail closed: a configured proxyId that is missing from the registry throws
 * instead of silently leaving the request on a direct connection. Proxy secrets
 * are read for the mapper but never logged.
 */

import { getProxyById } from "@/lib/db/proxies";
import { toRegistryProxyResolution } from "@/lib/db/proxies/mappers";
import { loadManifestCompatConfig } from "../config";
import { resolveEgressPolicy } from "./policy";

export interface EgressProxyTarget {
  provider: string;
  model?: string;
}

export async function applyManifestEgressProxy<T extends { proxy?: unknown }>(
  proxyInfo: T | null,
  { provider, model }: EgressProxyTarget
): Promise<T | null> {
  const decision = resolveEgressPolicy(loadManifestCompatConfig(), {
    provider,
    model: model ?? "",
  });
  if (!decision?.proxyId) return proxyInfo;

  const record = await getProxyById(decision.proxyId, { includeSecrets: true });
  if (!record) {
    // The id is operator configuration, not a secret; the record itself is never logged.
    throw new Error(`Manifest egress proxy is not in the proxy registry: ${decision.proxyId}`);
  }
  const resolution = toRegistryProxyResolution(record, "provider", provider);
  return { ...(proxyInfo ?? {}), ...resolution } as unknown as T;
}
