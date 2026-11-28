/**
 * A7 management API — per-model US egress rows.
 *
 * GET  /api/manifest-compat/egress/models?provider=&authType=
 * PATCH /api/manifest-compat/egress/models
 *
 * All rows come from the compatibility config plus native catalog/connection/
 * registry data; GET makes no outbound provider call and PATCH writes only the
 * `egressPolicies` section of the JSON config. Both methods require management
 * auth; every request input is validated with zod.
 */

import { NextResponse } from "next/server";

import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { deriveModelCatalogOptions } from "@/lib/manifestCompat/catalogVariants/options";
import { loadManifestCompatConfig } from "@/lib/manifestCompat/config";
import { getCachedRawProviderConnections } from "@/lib/db/readCache";
import { listProxies } from "@/lib/db/proxies";
import { buildErrorBody, sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";
import * as log from "@/sse/utils/logger";

import {
  applyEgressModelPatch,
  deriveEgressModelRows,
  EgressPatchError,
  egressModelPatchSchema,
  egressModelsQuerySchema,
  resolvePatchTarget,
  saveEgressConfig,
} from "./egressModels";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const query = Object.fromEntries(new URL(request.url).searchParams);
    const parsedQuery = egressModelsQuerySchema.safeParse(query);
    if (!parsedQuery.success) {
      const message = parsedQuery.error.issues[0]?.message ?? "Invalid egress query";
      return NextResponse.json(buildErrorBody(400, message), { status: 400 });
    }
    const { provider, authType } = parsedQuery.data;

    const [options, connectionRows, registry] = await Promise.all([
      deriveModelCatalogOptions(),
      getCachedRawProviderConnections(),
      listProxies({ limit: 5000 }),
    ]);

    let allowedProviders = authType ? new Set<string>() : undefined;
    if (allowedProviders) {
      const wanted = authType!.trim().toLowerCase();
      for (const row of connectionRows) {
        const record = row as Record<string, unknown>;
        const rowProvider = typeof record.provider === "string" ? record.provider : null;
        const rowAuthType = typeof record.authType === "string" ? record.authType.toLowerCase() : null;
        if (rowProvider && rowAuthType === wanted) allowedProviders.add(rowProvider);
      }
    }

    if (provider) {
      if (allowedProviders) {
        allowedProviders = new Set(
          [...allowedProviders].filter((id) => id.toLowerCase() === provider.toLowerCase())
        );
      } else {
        allowedProviders = new Set([provider]);
      }
    }

    const availableProxyIds = new Set(
      registry.items
        .filter((proxy) => proxy.status === "active")
        .map((proxy) => proxy.id)
    );
    const rows = deriveEgressModelRows(loadManifestCompatConfig(), options, {
      availableProxyIds,
      providers: allowedProviders,
    });
    return NextResponse.json({ models: rows });
  } catch (err) {
    log.error("manifestCompat", "Error reading egress models", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}

export async function PATCH(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const raw: unknown = await request.json();
    const parsed = egressModelPatchSchema.safeParse(raw);
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? "Invalid egress patch";
      return NextResponse.json(buildErrorBody(400, message), { status: 400 });
    }

    const options = await deriveModelCatalogOptions();
    const next = applyEgressModelPatch(loadManifestCompatConfig(), parsed.data, options);
    const saved = saveEgressConfig(next);
    const availableProxyIds = new Set(
      (await listProxies({ limit: 5000 })).items
        .filter((proxy) => proxy.status === "active")
        .map((proxy) => proxy.id)
    );
    const rows = deriveEgressModelRows(saved, options, { availableProxyIds });
    const resolved = resolvePatchTarget(parsed.data, options);
    const target = rows.find((row) => row.model === resolved.model);
    return NextResponse.json({ model: target ?? null });
  } catch (err) {
    if (err instanceof EgressPatchError) {
      return NextResponse.json(buildErrorBody(err.status, err.message), { status: err.status });
    }
    log.error("manifestCompat", "Error updating egress policy", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}
