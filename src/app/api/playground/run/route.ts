/**
 * POST /api/playground/run — streamed playground execution.
 *
 * Management/auth gated. The body is validated with zod and delegated ONCE to
 * the native OpenAI-compatible handler for the chosen output kind. This route
 * never runs accounting, policy checks or provider calls of its own.
 */

import { NextResponse } from "next/server";

import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { deriveModelCatalogOptions } from "@/lib/manifestCompat/catalogVariants/options";
import { getCachedRawProviderConnections } from "@/lib/db/readCache";
import { POST as postChatCompletion } from "@/app/api/v1/chat/completions/route";
import { POST as postImageGeneration } from "@/app/api/v1/images/generations/route";
import { POST as postVideoGeneration } from "@/app/api/v1/videos/generations/route";
import { buildErrorBody, sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";
import * as log from "@/sse/utils/logger";

import { playgroundRunSchema, streamPlaygroundRun, type PlaygroundDelegates } from "./dispatch";

export const dynamic = "force-dynamic";

// Each wrapper adapts the native signature without adding a second call: the
// helper below is the only place that invokes one of these delegates.
const DELEGATES: PlaygroundDelegates = {
  text: (nativeRequest) => postChatCompletion(nativeRequest),
  image: (nativeRequest) => postImageGeneration(nativeRequest, undefined),
  video: (nativeRequest) => postVideoGeneration(nativeRequest, undefined),
};

function normalize(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** Resolve Manifest's per-column key label to a concrete native model id. */
async function resolveModel(
  input: { model?: string; providerKeyLabel?: string },
  options: { model_ids: string[] }
): Promise<string | null> {
  if (input.model) return input.model;
  if (!input.providerKeyLabel) return null;
  const label = normalize(input.providerKeyLabel);
  const connections = await getCachedRawProviderConnections();
  const matchedProvider = connections
    .map((row) => row as Record<string, unknown>)
    .find((row) =>
      ["name", "label", "id", "provider", "provider_id"].some(
        (field) => normalize(row[field]) === label
      )
    );
  const provider = matchedProvider
    ? normalize(matchedProvider.provider ?? matchedProvider.provider_id)
    : "";
  if (provider) {
    const model = options.model_ids.find((id) => id.toLowerCase().startsWith(`${provider}/`));
    if (model) return model;
  }
  return options.model_ids.find((id) => id.toLowerCase().includes(label)) ?? null;
}

export async function POST(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json(buildErrorBody(400, "Invalid JSON body"), { status: 400 });
  }

  const parsed = playgroundRunSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const message = issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid playground run";
    return NextResponse.json(buildErrorBody(400, message), { status: 400 });
  }

  try {
    const options = await deriveModelCatalogOptions();
    const model = await resolveModel(parsed.data, options);
    if (!model) {
      return NextResponse.json(
        buildErrorBody(400, "Unable to resolve a model from model/providerKeyLabel"),
        { status: 400 }
      );
    }

    const requestedFormat = new URL(request.url).searchParams.get("format");
    const format = requestedFormat === "ndjson" ? "ndjson" : "sse";
    return streamPlaygroundRun({
      request,
      input: parsed.data,
      model,
      delegates: DELEGATES,
      format,
    });
  } catch (err) {
    log.error("playground", "Error preparing playground run", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}
