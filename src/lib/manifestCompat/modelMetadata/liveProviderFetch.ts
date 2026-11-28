/**
 * A12 — transport + lazy cache for the live provider metadata probes.
 *
 * Security invariants:
 *  - never raw `fetch`: every request goes through `safeOutboundFetch` with the
 *    provider validation guard and `redirect: "error"`;
 *  - IMDS / cloud-metadata hosts are rejected here unconditionally, even when
 *    the operator has disabled the outbound URL guard;
 *  - credentials are headers only (`Authorization`/explicit headers from the
 *    operator config), never embedded in a probe URL;
 *  - a target is always one of the validated URLs built by
 *    `liveProviderConfig.ts`; no request Host or caller-supplied URL is used.
 *
 * Cache semantics: lazy TTL (default 15s), per-target in-flight de-duplication,
 * and a negative cache. A failed refresh leaves the last good snapshot intact.
 */

import { getProviderValidationGuard } from "@/shared/network/outboundUrlGuardPolicy";
import { parseAndValidateNonMetadataUrl } from "@/shared/network/outboundUrlGuard";
import { safeOutboundFetch } from "@/shared/network/safeOutboundFetch";

import type { LiveProviderConfig, LiveProbeUrls } from "./liveProviderConfig";
import {
  buildEngineSnapshot,
  parseLiveModels,
  parseLiveProps,
  type LiveEngineSnapshot,
} from "./liveProviderParse";

type CacheEntry = { expiresAt: number; value: LiveEngineSnapshot | null };

const snapshots = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<LiveEngineSnapshot | null>>();

/** Test helper: drop the TTL/negative cache and any pending probes. */
export function clearLiveProviderProbeCache(): void {
  snapshots.clear();
  inFlight.clear();
}

/**
 * Fetch one JSON probe. `undefined` is the failure sentinel: non-OK, redirect,
 * timeout, non-JSON body or a blocked URL all fail soft and leave the catalog
 * values untouched.
 */
export async function fetchLiveProviderJson(
  url: string,
  config: LiveProviderConfig
): Promise<unknown | undefined> {
  try {
    // Unconditional metadata-host ban, independent of the provider guard.
    parseAndValidateNonMetadataUrl(url);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    timer.unref?.();
    try {
      const response = await safeOutboundFetch(url, {
        method: "GET",
        guard: getProviderValidationGuard(),
        timeoutMs: config.timeoutMs,
        retry: false,
        // Keep fetch's built-in redirect refusal intact: safeOutboundFetch's
        // `allowRedirect: false` path rewrites redirect to "manual", whereas the
        // native `redirect: "error"` rejects any 3xx without following it.
        allowRedirect: true,
        redirect: "error",
        headers: config.headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      return await response.json(); // throws on a non-JSON body
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return undefined;
  }
}

function rememberFailure(key: string, config: LiveProviderConfig, now: () => number) {
  // Keep the last good snapshot; with none available this stores a negative
  // entry, so a broken engine is not re-probed on every catalog request.
  const value = snapshots.get(key)?.value ?? null;
  snapshots.set(key, { value, expiresAt: now() + config.ttlMs });
  return value;
}

async function loadSnapshot(
  urls: LiveProbeUrls,
  config: LiveProviderConfig,
  now: () => number
): Promise<LiveEngineSnapshot | null> {
  const key = urls.modelsUrl;
  const [modelsPayload, propsPayload] = await Promise.all([
    fetchLiveProviderJson(urls.modelsUrl, config),
    fetchLiveProviderJson(urls.propsUrl, config),
  ]);
  if (modelsPayload === undefined || propsPayload === undefined) {
    return rememberFailure(key, config, now);
  }
  const snapshot = buildEngineSnapshot(parseLiveModels(modelsPayload), parseLiveProps(propsPayload));
  if (!snapshot) return rememberFailure(key, config, now);
  snapshots.set(key, { value: snapshot, expiresAt: now() + config.ttlMs });
  return snapshot;
}

/**
 * Lazy TTL cache with in-flight de-duplication and a negative cache.
 * A second caller arriving while a refresh is in progress shares the same probe.
 */
export async function getLiveEngineSnapshot(
  urls: LiveProbeUrls,
  config: LiveProviderConfig,
  now: () => number = Date.now
): Promise<LiveEngineSnapshot | null> {
  const key = urls.modelsUrl;
  const pending = inFlight.get(key);
  if (pending) return pending;

  const cached = snapshots.get(key);
  if (cached && cached.expiresAt > now()) return cached.value;

  const task = loadSnapshot(urls, config, now);
  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}
