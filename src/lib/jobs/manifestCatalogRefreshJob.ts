/**
 * A5 twice-daily curated-catalog refresh.
 *
 * Registered on the existing JobRegistry as a cron job (00:00 / 12:00 UTC).
 * It only refreshes native provider catalogues: local engines, custom JSON nodes
 * and curated-only providers have no native catalogue to invalidate and are
 * skipped. One failing provider must not stop the others (fail-soft), and the
 * module-level guard prevents a second overlapping refresh in this process —
 * no advisory lock is needed for a single-process install.
 */

import { getCachedRawProviderConnections, invalidateModelCatalogCache } from "@/lib/db/readCache";
import { providerUsesCuratedModelsOnly } from "@/lib/providers/modelListingCapability";
import { isCustomJsonProviderData } from "@/lib/providers/validation/customJson";
import {
  getModelSyncInternalBaseUrl,
  syncConnectionModels,
} from "@/shared/services/modelSyncScheduler";
import { isLocalProvider as isLocalProviderId } from "@/shared/constants/providers";
import { isLocalProvider as isLocalBaseUrl } from "@omniroute/open-sse/config/providerRegistry";
import type { HandlerResult } from "../jobRegistry/core";
import type { JobRegistry } from "../jobRegistry/registry";

export const MANIFEST_CATALOG_REFRESH_JOB_ID = "manifest_catalog_refresh";
export const MANIFEST_CATALOG_REFRESH_CRON = "0 0,12 * * *";

export type RefreshConnection = {
  id: string;
  provider: string;
  baseUrl?: string | null;
  providerSpecificData?: unknown;
};

export type RefreshDeps = {
  listConnections: () => Promise<RefreshConnection[]>;
  isNativeProvider: (connection: RefreshConnection) => boolean;
  refreshProvider: (connection: RefreshConnection) => Promise<boolean>;
  invalidate: () => void;
};

function parseProviderSpecificData(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/** True only for connections that have a native model catalogue to refresh. */
export function isNativeCatalogConnection(connection: RefreshConnection): boolean {
  if (!connection || typeof connection.id !== "string" || typeof connection.provider !== "string") {
    return false;
  }
  const provider = connection.provider.trim();
  if (!provider) return false;
  if (isLocalProviderId(provider) || providerUsesCuratedModelsOnly(provider)) return false;

  const specificData = parseProviderSpecificData(connection.providerSpecificData);
  if (isCustomJsonProviderData(specificData)) return false;

  // Raw connection rows keep the upstream base URL inside provider_specific_data
  // (there is no base_url column), so both shapes must be checked before
  // classifying an engine as native/remote.
  const baseUrl =
    typeof connection.baseUrl === "string" && connection.baseUrl
      ? connection.baseUrl
      : specificData && typeof specificData === "object"
        ? (specificData as Record<string, unknown>).baseUrl
        : undefined;
  if (isLocalBaseUrl(typeof baseUrl === "string" ? baseUrl : null)) return false;
  return true;
}

async function defaultListConnections(): Promise<RefreshConnection[]> {
  const rows = await getCachedRawProviderConnections();
  const connections: RefreshConnection[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    if (typeof record.id !== "string" || typeof record.provider !== "string") continue;
    connections.push({
      id: record.id,
      provider: record.provider,
      providerSpecificData: record.provider_specific_data,
    });
  }
  return connections;
}

function defaultDeps(): RefreshDeps {
  return {
    listConnections: defaultListConnections,
    isNativeProvider: isNativeCatalogConnection,
    refreshProvider: (connection) =>
      syncConnectionModels(connection.id, connection.provider, getModelSyncInternalBaseUrl()),
    invalidate: invalidateModelCatalogCache,
  };
}

let running = false;

/**
 * Refresh native catalogues. Failures are counted and reported but never thrown:
 * every provider gets its own attempt, and the catalog cache is invalidated even
 * when one of them failed so the next read picks up whatever did refresh.
 */
export async function run(deps: RefreshDeps = defaultDeps()): Promise<HandlerResult> {
  if (running) return { success: true, recordsAffected: 0 };
  running = true;
  try {
    const connections = await deps.listConnections();
    let refreshed = 0;
    let failed = 0;
    for (const connection of connections) {
      if (!deps.isNativeProvider(connection)) continue;
      try {
        if (await deps.refreshProvider(connection)) refreshed += 1;
        else failed += 1;
      } catch {
        failed += 1;
      }
    }
    deps.invalidate();
    return {
      success: failed === 0,
      recordsAffected: refreshed,
      error: failed > 0 ? `${failed} native catalog refresh(es) failed` : undefined,
    };
  } finally {
    running = false;
  }
}

/** Wire the refresh job into a JobRegistry (idempotent — call at boot). */
export function registerManifestCatalogRefreshJob(registry: JobRegistry): void {
  registry.register({
    id: MANIFEST_CATALOG_REFRESH_JOB_ID,
    type: "cron",
    cron: MANIFEST_CATALOG_REFRESH_CRON,
    intervalMs: null,
    enabled: true,
    envFlag: null,
    config: { timezone: "UTC" },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    handler: () => run(),
  });
}
