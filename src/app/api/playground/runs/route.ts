/**
 * Playground run history — metadata only, stored in the dedicated `key_value`
 * namespace owned by `src/lib/db/playgroundRuns.ts` (no migration).
 *
 * GET    /api/playground/runs
 * POST   /api/playground/runs          (create a run record)
 * PATCH  /api/playground/runs          (rename / star)
 * DELETE /api/playground/runs          (remove one run)
 *
 * Every mutating method requires management auth and validates its JSON body.
 */

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { resolveTaskOwner } from "@/lib/manifestCompat/asyncTasks/owner";
import {
  deletePlaygroundRun,
  listPlaygroundRuns,
  loadPlaygroundRun,
  savePlaygroundRun,
  updatePlaygroundRun,
  type PlaygroundRunRecord,
} from "@/lib/db/playgroundRuns";
import { buildErrorBody, sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";
import * as log from "@/sse/utils/logger";

export const dynamic = "force-dynamic";

const idSchema = z.string().trim().min(1).max(128);
const createRunSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    outputKind: z.enum(["text", "image", "video"]).default("text"),
    model: z.string().trim().max(512).nullable().optional(),
    providerKeyLabel: z.string().trim().max(256).nullable().optional(),
    prompt: z.string().max(100_000).nullable().optional(),
    status: z.enum(["pending", "completed", "failed"]).default("pending"),
    result: z.unknown().optional(),
    error: z.string().max(2000).nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const updateRunSchema = z
  .object({
    id: idSchema,
    name: z.string().trim().min(1).max(200).optional(),
    starred: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.name !== undefined || value.starred !== undefined, {
    message: "name or starred is required",
  });

const deleteRunSchema = z.object({ id: idSchema }).strict();

async function parseBody(request: Request, schema: z.ZodTypeAny) {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return { error: "Invalid JSON body" as const, data: null };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      error: issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request body",
      data: null,
    };
  }
  return { error: null, data: parsed.data };
}

function badRequest(message: string): Response {
  return NextResponse.json(buildErrorBody(400, message), { status: 400 });
}

export async function GET(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;
  try {
    const rawLimit = new URL(request.url).searchParams.get("limit") ?? "100";
    const limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      return badRequest("limit must be an integer between 1 and 1000");
    }
    const owner = resolveTaskOwner(request);
    return NextResponse.json({ runs: listPlaygroundRuns(owner, limit) });
  } catch (err) {
    log.error("playground", "Error listing playground runs", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}

export async function POST(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;
  const parsed = await parseBody(request, createRunSchema);
  if (parsed.error) return badRequest(parsed.error);
  if (parsed.data.result !== undefined && JSON.stringify(parsed.data.result)?.length > 1_000_000) {
    return badRequest("result is too large to store");
  }

  try {
    const owner = resolveTaskOwner(request);
    const now = Math.floor(Date.now() / 1000);
    const record: PlaygroundRunRecord = {
      id: `run_${randomUUID()}`,
      owner,
      createdAt: now,
      updatedAt: now,
      name: parsed.data.name ?? `${parsed.data.outputKind} run`,
      starred: false,
      outputKind: parsed.data.outputKind,
      model: parsed.data.model ?? null,
      providerKeyLabel: parsed.data.providerKeyLabel ?? null,
      prompt: parsed.data.prompt ?? null,
      status: parsed.data.status,
      result: parsed.data.result ?? null,
      error: parsed.data.error ?? null,
      metadata: parsed.data.metadata ?? {},
    };
    savePlaygroundRun(record, owner);
    return NextResponse.json({ run: record }, { status: 201 });
  } catch (err) {
    log.error("playground", "Error saving playground run", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}

export async function PATCH(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;
  const parsed = await parseBody(request, updateRunSchema);
  if (parsed.error) return badRequest(parsed.error);

  try {
    const owner = resolveTaskOwner(request);
    const patch: Partial<PlaygroundRunRecord> = {};
    if (parsed.data.name !== undefined) patch.name = parsed.data.name;
    if (parsed.data.starred !== undefined) patch.starred = parsed.data.starred;
    const updated = updatePlaygroundRun(parsed.data.id, patch, owner);
    if (!updated) {
      return NextResponse.json(buildErrorBody(404, "Run not found"), { status: 404 });
    }
    return NextResponse.json({ run: updated });
  } catch (err) {
    log.error("playground", "Error updating playground run", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}

export async function DELETE(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;
  const parsed = await parseBody(request, deleteRunSchema);
  if (parsed.error) return badRequest(parsed.error);

  try {
    const owner = resolveTaskOwner(request);
    const removed = deletePlaygroundRun(parsed.data.id, owner);
    return NextResponse.json({ success: true, removed });
  } catch (err) {
    log.error("playground", "Error deleting playground run", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}

/** Exported for the focused tests that exercise owner isolation. */
export { loadPlaygroundRun };
