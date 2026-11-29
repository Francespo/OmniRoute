/** Manifest-style async translation task poll (see transcriptions/[id]). */

import { getAudioTaskResponse } from "@/lib/manifestCompat/asyncTasks";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return getAudioTaskResponse({ request, id, apiMode: "translations" });
}
