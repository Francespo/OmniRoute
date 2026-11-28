/**
 * GET /api/manifest-compat/egress/health — management-only egress panel data.
 *
 * Reuses `getProxyHealthStats()` (persisted proxy_logs observations) and the
 * proxy registry; it never opens a new outbound connection.
 */

import { NextResponse } from "next/server";

import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { loadManifestCompatConfig } from "@/lib/manifestCompat/config";
import { getProxyHealthStats, listProxies } from "@/lib/db/proxies";
import { buildErrorBody, sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";
import * as log from "@/sse/utils/logger";

import { computeEgressHealth } from "./egressHealth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const config = loadManifestCompatConfig();
    const [registry, stats] = await Promise.all([
      listProxies({ limit: 5000 }),
      getProxyHealthStats({ hours: 24 }),
    ]);
    return NextResponse.json(computeEgressHealth(config, registry.items, stats));
  } catch (err) {
    log.error("manifestCompat", "Error reading egress health", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}
