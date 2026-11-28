/**
 * GET /api/playground/models — management-only catalog rows with the A6
 * synthetic-tier annotations the Playground picker needs.
 *
 * Rows come from the native catalog options and the compatibility config; no
 * provider call or live discovery is performed.
 */

import { NextResponse } from "next/server";
import { z } from "zod";

import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { deriveModelCatalogOptions } from "@/lib/manifestCompat/catalogVariants/options";
import { loadManifestCompatConfig } from "@/lib/manifestCompat/config";
import type { SyntheticTierMetadata } from "@/lib/manifestCompat/types";
import { buildErrorBody, sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";
import * as log from "@/sse/utils/logger";

export const dynamic = "force-dynamic";

const querySchema = z
  .object({
    outputModality: z.enum(["text", "image", "video"]).optional(),
    synthetic: z.enum(["true", "false"]).optional(),
  })
  .strict();

export type PlaygroundModelRow = {
  model: string;
  display_name: string;
  provider: string;
  synthetic: boolean;
  tier: string | null;
  outputModality: "text" | "image" | "video" | null;
};

function tierFor(model: string, tiers: Record<string, SyntheticTierMetadata>) {
  const direct = tiers[model];
  if (direct) return { name: model, metadata: direct };
  for (const [name, metadata] of Object.entries(tiers)) {
    if (metadata?.members?.includes(model)) return { name, metadata };
  }
  return null;
}

function displayName(model: string): string {
  const bare = model.slice(model.lastIndexOf("/") + 1);
  return bare.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export async function GET(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const parsed = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? "Invalid playground models query";
      return NextResponse.json(buildErrorBody(400, message), { status: 400 });
    }

    const [options, config] = await Promise.all([
      deriveModelCatalogOptions(),
      Promise.resolve(loadManifestCompatConfig()),
    ]);
    const tiers = config.syntheticTiers ?? {};
    const rows: PlaygroundModelRow[] = options.model_ids.map((model) => {
      const tier = tierFor(model, tiers);
      return {
        model,
        display_name: displayName(model),
        provider: model.includes("/") ? model.slice(0, model.indexOf("/")) : model,
        synthetic: Boolean(tier),
        tier: tier?.name ?? null,
        outputModality: tier?.metadata.outputModality ?? null,
      };
    });

    const { outputModality, synthetic } = parsed.data;
    const filtered = rows.filter((row) => {
      if (outputModality && row.outputModality !== outputModality) return false;
      if (synthetic && row.synthetic !== (synthetic === "true")) return false;
      return true;
    });
    return NextResponse.json({ models: filtered });
  } catch (err) {
    log.error("playground", "Error reading playground models", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}
