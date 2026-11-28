/**
 * A5 management-API options — DERIVED, never stored.
 *
 * The curated-selection store keeps only the operator's two id lists. The ids
 * offered for selection come from the catalog/provider data the process already
 * has (static registries, stored connections and imported models), so the API
 * never has to persist a second catalog or write these options back to the DB.
 */

import { getAllCustomModels } from "@/lib/db/models";
import { getAllActiveSyncedModels } from "@/lib/db/models/activeSyncedCatalog";
import { getCachedRawProviderConnections } from "@/lib/db/readCache";
import { PROVIDER_MODELS } from "@/shared/constants/models";
import { AI_PROVIDERS } from "@/shared/constants/providers";

export type ModelCatalogOptions = {
  model_ids: string[];
  provider_ids: string[];
};

/** Keeps the management response bounded even on a large install. */
const MAX_OPTIONS = 5000;

function bounded(values: Set<string>): string[] {
  return [...values].sort((a, b) => a.localeCompare(b)).slice(0, MAX_OPTIONS);
}

function addModel(models: Set<string>, provider: string, id: unknown): void {
  if (typeof id !== "string" || !id.trim()) return;
  const trimmed = id.trim();
  models.add(trimmed.includes("/") ? trimmed : `${provider}/${trimmed}`);
}

/**
 * Build the selectable ids from already-available data. Every source is
 * independently fail-soft: a broken DB row or an unavailable registry must not
 * turn a management GET into a 500.
 */
export async function deriveModelCatalogOptions(): Promise<ModelCatalogOptions> {
  const models = new Set<string>();
  const providers = new Set<string>();

  try {
    for (const [alias, entries] of Object.entries(PROVIDER_MODELS)) {
      providers.add(alias);
      for (const entry of Array.isArray(entries) ? entries : []) {
        addModel(models, alias, entry?.id);
      }
    }
  } catch {
    // Static registry unavailable — the other sources still supply options.
  }

  try {
    for (const [key, provider] of Object.entries(AI_PROVIDERS)) {
      providers.add(key);
      if (provider && typeof provider === "object") {
        const record = provider as Record<string, unknown>;
        for (const field of ["id", "alias"]) {
          if (typeof record[field] === "string" && record[field]) providers.add(record[field] as string);
        }
      }
    }
  } catch {
    // Provider registry unavailable — connections still supply ids.
  }

  try {
    const connections = await getCachedRawProviderConnections();
    for (const connection of connections) {
      const provider = connection && typeof connection === "object"
        ? (connection as Record<string, unknown>).provider
        : null;
      if (typeof provider === "string" && provider.trim()) providers.add(provider.trim());
    }
  } catch {
    // No connection rows (or DB unavailable) — static registry remains usable.
  }

  try {
    const custom = await getAllCustomModels();
    for (const [provider, entries] of Object.entries(custom ?? {})) {
      providers.add(provider);
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const model = entry && typeof entry === "object"
          ? (entry as Record<string, unknown>)
          : null;
        addModel(models, provider, model?.id ?? model?.model ?? model?.name);
      }
    }
  } catch {
    // Custom-model rows are optional input to the options list.
  }

  try {
    const synced = await getAllActiveSyncedModels();
    for (const [provider, entries] of Object.entries(synced ?? {})) {
      providers.add(provider);
      for (const entry of Array.isArray(entries) ? entries : []) {
        addModel(models, provider, entry?.id);
      }
    }
  } catch {
    // Synced catalog rows are optional input to the options list.
  }

  return { model_ids: bounded(models), provider_ids: bounded(providers) };
}
