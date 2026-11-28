/**
 * Local store for the A5 curated model catalog selection.
 *
 * Uses the shared `key_value` table with a dedicated namespace (the same pattern
 * as `./manifestTasks.ts`) — deliberately no table or migration. The selection is
 * the ONLY thing persisted here: the options offered by the management API are
 * derived from the catalog/provider data already available to the process and
 * are never written back.
 */

import {
  MODEL_CATALOG_MAX_ENTRIES,
  MODEL_CATALOG_MAX_ENTRY_CHARS,
  type ModelCatalogConfig,
} from "@/lib/manifestCompat/types";
import { getDbInstance } from "./core";

const NAMESPACE = "manifestCatalogConfig";
const DEFAULT_KEY = "default";
const MAX_OWNER_CHARS = 128;

export function emptyModelCatalogConfig(): ModelCatalogConfig {
  return { pool_model_ids: [], custom_provider_ids: [] };
}

/** Owner-scoped rows are opt-in; the unqualified row stays the global selection. */
function keyFor(owner?: string | null): string {
  const normalized = typeof owner === "string" ? owner.trim() : "";
  return normalized ? `owner:${normalized.slice(0, MAX_OWNER_CHARS)}` : DEFAULT_KEY;
}

/**
 * Trim, drop blanks, truncate overlong values, dedupe keeping the first-seen
 * position, and cap the list length. Safe on unknown input: a malformed list is
 * simply empty, so a bad row can never widen a catalog variant.
 */
function normalizeList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim().slice(0, MODEL_CATALOG_MAX_ENTRY_CHARS).trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= MODEL_CATALOG_MAX_ENTRIES) break;
  }
  return result;
}

export function normalizeModelCatalogConfig(input: unknown): ModelCatalogConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return emptyModelCatalogConfig();
  }
  const value = input as Record<string, unknown>;
  return {
    pool_model_ids: normalizeList(value.pool_model_ids),
    custom_provider_ids: normalizeList(value.custom_provider_ids),
  };
}

function readRaw(owner?: string | null): unknown {
  const row = getDbInstance()
    .prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?")
    .get(NAMESPACE, keyFor(owner)) as { value: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as unknown;
  } catch {
    return null;
  }
}

/** True when a selection row exists (even if its normalized lists are empty). */
export function hasManifestCatalogConfig(owner?: string | null): boolean {
  return readRaw(owner) !== null;
}

/** Read a selection. Missing/malformed rows read as an empty (no-op) selection. */
export function loadManifestCatalogConfig(owner?: string | null): ModelCatalogConfig {
  return normalizeModelCatalogConfig(readRaw(owner));
}

/** Persist a normalized selection and return exactly what was written. */
export function saveManifestCatalogConfig(
  config: unknown,
  owner?: string | null
): ModelCatalogConfig {
  const normalized = normalizeModelCatalogConfig(config);
  getDbInstance()
    .prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)")
    .run(NAMESPACE, keyFor(owner), JSON.stringify(normalized));
  return normalized;
}

/** Remove a selection so the static compatibility config becomes the fallback. */
export function deleteManifestCatalogConfig(owner?: string | null): void {
  getDbInstance()
    .prepare("DELETE FROM key_value WHERE namespace = ? AND key = ?")
    .run(NAMESPACE, keyFor(owner));
}
