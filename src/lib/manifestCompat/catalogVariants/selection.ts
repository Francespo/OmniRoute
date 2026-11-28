/**
 * Pure validation/merge helpers for the A5 curated-catalog management API.
 *
 * Kept separate from the route so the schema and the omitted-field semantics can
 * be unit-tested without importing the auth/database graph behind the handler.
 */

import { z } from "zod";
import {
  MODEL_CATALOG_MAX_ENTRIES,
  MODEL_CATALOG_MAX_ENTRY_CHARS,
  type ModelCatalogConfig,
} from "@/lib/manifestCompat/types";

const idListSchema = z
  .array(z.string().trim().min(1).max(MODEL_CATALOG_MAX_ENTRY_CHARS))
  .max(MODEL_CATALOG_MAX_ENTRIES);

/** Omitted lists are preserved by `applyModelCatalogPatch`; unknown keys fail. */
export const modelCatalogPatchSchema = z
  .object({
    pool_model_ids: idListSchema.optional(),
    custom_provider_ids: idListSchema.optional(),
  })
  .strict();

export type ModelCatalogPatch = z.infer<typeof modelCatalogPatchSchema>;

/** Replace only the lists present in the patch; never invent derived options. */
export function applyModelCatalogPatch(
  current: ModelCatalogConfig,
  patch: ModelCatalogPatch
): ModelCatalogConfig {
  return {
    pool_model_ids: patch.pool_model_ids ?? current.pool_model_ids,
    custom_provider_ids: patch.custom_provider_ids ?? current.custom_provider_ids,
  };
}
