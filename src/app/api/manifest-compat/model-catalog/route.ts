/**
 * A5 curated model catalog management API.
 *
 * GET  /api/manifest-compat/model-catalog — read the selection + derived options
 * PATCH /api/manifest-compat/model-catalog — replace one or both id lists
 *
 * Only the two id lists are persisted (a `key_value` namespace). `options` is
 * recomputed from the catalog/provider data already available to the process and
 * is never written back. Both methods require management auth.
 */

import { NextResponse } from "next/server";

import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import {
  loadManifestCatalogConfig,
  saveManifestCatalogConfig,
} from "@/lib/db/manifestCatalogConfig";
import { resolveCatalogOwner } from "@/lib/manifestCompat/config";
import {
  applyModelCatalogPatch,
  modelCatalogPatchSchema,
} from "@/lib/manifestCompat/catalogVariants/selection";
import {
  deriveModelCatalogOptions,
  type ModelCatalogOptions,
} from "@/lib/manifestCompat/catalogVariants/options";
import type { ModelCatalogConfig } from "@/lib/manifestCompat/types";
import { buildErrorBody, sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";
import * as log from "@/sse/utils/logger";

export const dynamic = "force-dynamic";

type CatalogResponse = { config: ModelCatalogConfig; options: ModelCatalogOptions };

export async function GET(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const owner = resolveCatalogOwner(request);
    const config = loadManifestCatalogConfig(owner);
    const options = await deriveModelCatalogOptions();
    return NextResponse.json({ config, options } satisfies CatalogResponse);
  } catch (err) {
    log.error("manifestCompat", "Error reading model catalog config", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}

export async function PATCH(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const raw: unknown = await request.json();
    const parsed = modelCatalogPatchSchema.safeParse(raw);
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? "Invalid model catalog selection";
      return NextResponse.json(buildErrorBody(400, message), { status: 400 });
    }

    const owner = resolveCatalogOwner(request);
    const current = loadManifestCatalogConfig(owner);
    const config = saveManifestCatalogConfig(applyModelCatalogPatch(current, parsed.data), owner);
    // Options are derived on every response, never persisted with the selection.
    const options = await deriveModelCatalogOptions();
    return NextResponse.json({ config, options } satisfies CatalogResponse);
  } catch (err) {
    log.error("manifestCompat", "Error updating model catalog config", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}
