/**
 * Manifest-style async audio task poll.
 *
 * Next.js rewrites do not expose the rewritten query string through
 * `Request.url` in a route handler, so the dynamic segment is the reliable
 * source of the task id. The query-string handler in ../route.ts remains for
 * in-process callers and for `?id=` links.
 */

import { getAudioTaskResponse } from "@/lib/manifestCompat/asyncTasks";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return getAudioTaskResponse({ request, id, apiMode: "transcriptions" });
}
