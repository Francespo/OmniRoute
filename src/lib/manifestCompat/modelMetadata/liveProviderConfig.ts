/**
 * A12 — configuration gate and probe-target construction for the opt-in live
 * `/props` metadata overlay.
 *
 * The operator config field is `liveProviderMetadata`. It is read through an
 * `unknown` local guard on purpose: the shared `ManifestCompatConfig` type is
 * owned by another lane, and this module must compile and stay a strict no-op
 * whether or not that field exists in the type yet.
 *
 * Expected shape (all keys optional, `enabled: true` required to opt in):
 *
 *   liveProviderMetadata: {
 *     enabled: true,
 *     ttlSeconds?: number,     // default 15
 *     timeoutMs?: number,      // default 2000
 *     baseUrl?: string,        // one operator-configured local engine base URL
 *     baseUrls?: string[],     // small allowlist (used as an alternative to baseUrl)
 *     headers?: Record<string, string>,
 *     apiKey?: string          // sent as `Authorization: Bearer …`, never in the URL
 *   }
 *
 * Probe targets are derived ONLY from this operator allowlist (or from an
 * explicit baseUrls override supplied by a catalog caller that has provider-node
 * data). The incoming request Host/URL is never consulted. Every target goes
 * through the non-metadata URL guard: IMDS / cloud-metadata hosts, embedded
 * credentials and non-http protocols are rejected unconditionally here, before
 * `safeOutboundFetch` applies the configured provider guard.
 */

import type { ManifestCompatConfig } from "@/lib/manifestCompat/types";
import {
  isCloudMetadataHost,
  parseAndValidateNonMetadataUrl,
} from "@/shared/network/outboundUrlGuard";

export const LIVE_PROVIDER_METADATA_CONFIG_KEY = "liveProviderMetadata";
export const DEFAULT_LIVE_METADATA_TTL_SECONDS = 15;
export const DEFAULT_LIVE_METADATA_TIMEOUT_MS = 2000;

/**
 * The shared type may or may not declare the new field yet — `Omit` keeps our
 * local guard authoritative (`unknown`) either way, so this module compiles
 * before and after the other lane adds `liveProviderMetadata` to the type.
 */
export type LiveProviderCompatibleConfig = Omit<ManifestCompatConfig, "liveProviderMetadata"> & {
  liveProviderMetadata?: unknown;
};

export interface LiveProviderConfig {
  enabled: true;
  ttlMs: number;
  timeoutMs: number;
  /** Validated probe targets, in operator allowlist order. */
  probes: LiveProbeUrls[];
  headers: Record<string, string>;
}

export interface LiveProbeUrls {
  modelsUrl: string;
  propsUrl: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Assert that a probe target is safe. `parseAndValidateNonMetadataUrl` checks
 * protocol + embedded credentials and blocks IMDS; the explicit host check keeps
 * the metadata ban visible even if that helper's policy is ever relaxed.
 */
function assertSafeProbeUrl(raw: string): URL {
  const url = parseAndValidateNonMetadataUrl(raw);
  if (isCloudMetadataHost(url.hostname)) {
    throw new Error(`Live provider probe host is blocked: ${url.hostname}`);
  }
  return url;
}

/**
 * Build the two probe URLs from one configured base URL.
 *
 * - `{base}/v1/models` for a plain base (`http://host/engine` → `/engine/v1/models`)
 * - `{base}/models` when the base already ends in one `/v1`
 *   (`http://host/engine/v1` → `/engine/v1/models`)
 * - `/props` at the root with exactly ONE trailing `/v1` removed, preserving any
 *   path prefix (`http://host/engine/v1` → `/engine/props`; a base of
 *   `/engine/v1/v1` strips only the last `/v1` → `/engine/v1/props`).
 */
export function buildLiveProbeUrls(baseUrl: string): LiveProbeUrls {
  const parsed = assertSafeProbeUrl(baseUrl);
  const path = parsed.pathname.replace(/\/+$/, "");
  const isV1 = /(^|\/)v1$/.test(path);
  const rootPath = (isV1 ? path.slice(0, -3) : path).replace(/\/+$/, "");
  const origin = parsed.origin;
  return {
    modelsUrl: assertSafeProbeUrl(`${origin}${isV1 ? path : `${path}/v1`}/models`).toString(),
    propsUrl: assertSafeProbeUrl(`${origin}${rootPath}/props`).toString(),
  };
}

/**
 * Read the opt-in section defensively. A missing/disabled section, or one with
 * no usable base URL, returns null — every caller then returns the input array
 * untouched, so an empty config is a strict no-op.
 */
export function readLiveProviderConfig(
  config: LiveProviderCompatibleConfig
): LiveProviderConfig | null {
  const section: unknown = (config as Record<string, unknown>)[LIVE_PROVIDER_METADATA_CONFIG_KEY];
  if (!isRecord(section) || section.enabled !== true) return null;

  const candidates: unknown[] = [];
  if (typeof section.baseUrl === "string") candidates.push(section.baseUrl);
  if (Array.isArray(section.baseUrls)) candidates.push(...section.baseUrls);

  const probes: LiveProbeUrls[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.trim() === "") continue;
    try {
      // Validate the base once as well as each derived probe URL.
      assertSafeProbeUrl(candidate);
      const urls = buildLiveProbeUrls(candidate);
      if (seen.has(urls.modelsUrl)) continue;
      seen.add(urls.modelsUrl);
      probes.push(urls);
    } catch {
      // An unsafe/unparseable base is skipped, never probed.
    }
  }
  if (probes.length === 0) return null;

  const headers: Record<string, string> = {};
  if (isRecord(section.headers)) {
    for (const [key, value] of Object.entries(section.headers)) {
      if (typeof value === "string") headers[key] = value;
    }
  }
  if (typeof section.apiKey === "string" && section.apiKey !== "") {
    headers.Authorization ??= `Bearer ${section.apiKey}`;
  }

  return {
    enabled: true,
    ttlMs: positiveNumber(section.ttlSeconds, DEFAULT_LIVE_METADATA_TTL_SECONDS) * 1000,
    timeoutMs: positiveNumber(section.timeoutMs, DEFAULT_LIVE_METADATA_TIMEOUT_MS),
    // Kept as full probe URLs so a caller cannot inject an unvalidated target later.
    probes,
    headers,
  };
}
