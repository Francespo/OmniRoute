/**
 * Manifest-style async audio tasks (opt-in).
 *
 * POST keeps the existing provider/accounting handler exactly once and only
 * reshapes its successful Response into a pollable task object. GET is a local
 * store read: it never calls a provider and never re-runs accounting.
 */

import { randomUUID } from "node:crypto";

import {
  loadManifestTask,
  saveManifestTask,
  type ManifestApiMode,
  type ManifestTaskRecord,
} from "@/lib/db/manifestTasks";
import { asyncTaskFlags } from "./config";
import { isAsyncTaskTrigger, resolveTaskOwner } from "./owner";
import {
  extractAudioResult,
  formatAudioResult,
  isAudioResponseFormat,
  type AudioResult,
} from "./formats";
import { cloneJsonResponse, manifestErrorResponse, notAllowedResponse } from "./http";

export type AudioTaskObject = {
  id: string;
  object: "audio.transcription" | "audio.translation";
  status: "completed";
  created_at: number;
  model: string;
  api_mode: ManifestApiMode;
  result: AudioResult;
  error: null;
};

export function toAudioTaskObject(task: ManifestTaskRecord): AudioTaskObject {
  return {
    id: task.id,
    object: task.apiMode === "translations" ? "audio.translation" : "audio.transcription",
    status: "completed",
    created_at: task.createdAt,
    model: task.model,
    api_mode: task.apiMode === "translations" ? "translations" : "transcriptions",
    result: (task.result ?? { text: "" }) as AudioResult,
    error: null,
  };
}

export type WrapAudioPostParams = {
  request: Request;
  formData: FormData;
  apiMode: ManifestApiMode;
  model: string;
  startTimeMs?: number;
  /** The existing route handler. Called exactly once, always. */
  invoke: () => Promise<Response>;
};

/**
 * When the feature is off or the request is synchronous, `invoke()`'s Response
 * is returned untouched. Otherwise the provider is still called once through
 * `invoke()` (so cost/usage/call logs happen exactly once) and its success body
 * is reshaped into a stored task object.
 */
export async function wrapAudioPost(params: WrapAudioPostParams): Promise<Response> {
  const flags = asyncTaskFlags();
  if (!flags.audio || !isAsyncTaskTrigger(params.request, params.formData)) {
    return params.invoke();
  }

  const response = await params.invoke();
  if (!response.ok) return response;

  let body: unknown;
  try {
    const contentType = response.headers.get("content-type") || "";
    body = contentType.includes("json") ? await response.clone().json() : await response.clone().text();
  } catch {
    // A successful provider response we cannot read stays verbatim.
    return response;
  }
  const result = extractAudioResult(body);
  if (!result) return response;

  const model = response.headers.get("x-omniroute-model") || params.model;
  const task: ManifestTaskRecord = {
    id: `atr_${randomUUID()}`,
    kind: "audio",
    apiMode: params.apiMode,
    owner: resolveTaskOwner(params.request),
    model,
    createdAt: Math.floor((params.startTimeMs ?? Date.now()) / 1000),
    // Keep the raw upstream payload so verbose_json can still expose
    // provider-native fields on a later GET.
    payload: { model, apiMode: params.apiMode, upstream: body },
    result,
    error: null,
    status: "completed",
    ttlSeconds: flags.ttlSeconds,
  };
  saveManifestTask(task);
  return cloneJsonResponse(response, toAudioTaskObject(task));
}

export type GetAudioTaskParams = {
  request: Request;
  id: string;
  apiMode: ManifestApiMode;
};

/**
 * Local read of a stored transcript. Both /transcriptions/{id} and
 * /translations/{id} serve the same task surface, as in Manifest staging.
 */
export async function getAudioTaskResponse(params: GetAudioTaskParams): Promise<Response> {
  if (!asyncTaskFlags().audio) return notAllowedResponse();

  const task = loadManifestTask(params.id, {
    kind: "audio",
    owner: resolveTaskOwner(params.request),
  });
  if (!task) {
    return manifestErrorResponse(
      404,
      `Audio task "${params.id}" not found`,
      "invalid_request_error"
    );
  }
  const result = task.result as AudioResult | null;
  if (!result || typeof result.text !== "string") {
    return manifestErrorResponse(409, "Audio task has no stored transcript", "server_error");
  }

  const query = new URL(params.request.url).searchParams;
  const requestedFormat = query.get("format") ?? query.get("response_format");
  if (isAudioResponseFormat(requestedFormat)) {
    const projected = formatAudioResult(
      result,
      requestedFormat,
      (task.payload as { upstream?: unknown } | null)?.upstream
    );
    return new Response(projected.body, {
      status: 200,
      headers: {
        "Content-Type": projected.contentType,
        "Cache-Control": "no-store",
      },
    });
  }

  return Response.json(toAudioTaskObject(task), {
    status: 200,
    headers: { "Cache-Control": "no-store" },
  });
}
