/**
 * GET /api/playground/videos/{taskId} — Playground wrapper over the existing
 * Manifest async-video task poll.
 *
 * `handleVideoTaskGet` owns task lookup/owner checks and status mapping; its
 * `poll` delegate is the existing fal job GET handler. Neither this route nor
 * the compat helper runs accounting on a poll: the single charge happened at
 * the native generations POST.
 */

import { NextResponse } from "next/server";
import { z } from "zod";

import { GET as getFalJob } from "@/app/api/v1/fal/jobs/[id]/route";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { handleVideoTaskGet } from "@/lib/manifestCompat/asyncTasks";
import { buildErrorBody, sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";
import * as log from "@/sse/utils/logger";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ taskId: string }> };
const taskIdSchema = z.string().trim().min(1).max(128);

export async function GET(request: Request, context: Context) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  const { taskId } = await context.params;
  const parsedId = taskIdSchema.safeParse(taskId);
  if (!parsedId.success) {
    return NextResponse.json(buildErrorBody(400, "Invalid video task id"), { status: 400 });
  }
  const id = parsedId.data;

  try {
    const compat = await handleVideoTaskGet({
      request,
      id,
      // The fal route already applies its own owner/credential checks and never
      // charges on GET. Pass a freshly built context so the compat poll id is
      // used exactly once.
      poll: (providerJobId, pollRequest) =>
        getFalJob(pollRequest, { params: Promise.resolve({ id: providerJobId }) }),
    });
    if (compat) return compat;
    return getFalJob(request, { params: Promise.resolve({ id }) });
  } catch (err) {
    log.error("playground", "Error polling playground video task", err);
    return NextResponse.json(buildErrorBody(500, sanitizeErrorMessage(err)), { status: 500 });
  }
}
