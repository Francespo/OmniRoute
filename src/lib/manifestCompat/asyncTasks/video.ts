/**
 * Manifest-style async video tasks (opt-in).
 *
 * POST delegates to the existing /v1/videos/generations handler once (including
 * its single accounting pass) and reshapes the successful response into a
 * provider-shaped VideoObject. GET delegates polling to the existing fal job
 * GET path, maps fal status to the canonical vocabulary, and records cost
 * finalization at a terminal status — without ever running accounting again.
 */

import { randomUUID } from "node:crypto";

import {
  loadManifestTask,
  saveManifestTask,
  updateManifestTask,
  type ManifestTaskRecord,
} from "@/lib/db/manifestTasks";
import { asyncTaskFlags } from "./config";
import { resolveTaskOwner } from "./owner";
import { cloneJsonResponse, manifestErrorResponse } from "./http";

export const VIDEO_STATUSES = ["queued", "processing", "completed", "failed"] as const;
export type VideoStatus = (typeof VIDEO_STATUSES)[number];

export type VideoObject = {
  id: string;
  object: "video";
  model: string;
  status: VideoStatus;
  created_at: number;
  progress?: number;
  seconds?: number;
  size?: string;
  url?: string;
  error: { message: string } | null;
};

function isVideoStatus(value: unknown): value is VideoStatus {
  return typeof value === "string" && (VIDEO_STATUSES as readonly string[]).includes(value);
}

/** fal queue vocabulary → canonical VideoStatus (both upper and lower case). */
export function mapFalStatus(raw: unknown): VideoStatus {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "completed" || value === "succeeded" || value === "success") return "completed";
  if (value === "failed" || value === "error" || value === "cancelled" || value === "canceled")
    return "failed";
  if (value === "in_progress" || value === "processing" || value === "running")
    return "processing";
  return "queued";
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function numberValue(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

export function normalizeVideoError(raw: unknown): { message: string } | null {
  if (raw === null || raw === undefined || raw === false) return null;
  if (typeof raw === "string") return raw.trim() ? { message: raw } : null;
  const errorRecord = record(raw);
  const message = errorRecord ? stringValue(errorRecord.message, errorRecord.error) : undefined;
  return message ? { message } : null;
}

/** Build the provider-shaped VideoObject from a stored task. */
export function toVideoObject(task: ManifestTaskRecord): VideoObject {
  const source = record(task.result) ?? {};
  const status = isVideoStatus(task.status)
    ? task.status
    : mapFalStatus(source.status ?? source.videoStatus);
  const created = numberValue(source.created_at, source.created) ?? task.createdAt;
  const error =
    normalizeVideoError(source.error) ?? normalizeVideoError(task.error) ?? null;
  return {
    id: task.id,
    object: "video",
    model: task.model,
    status,
    created_at: created,
    ...(numberValue(source.progress) !== undefined ? { progress: numberValue(source.progress)! } : {}),
    ...(numberValue(source.seconds, source.duration) !== undefined
      ? { seconds: numberValue(source.seconds, source.duration)! }
      : {}),
    ...(stringValue(source.size) ? { size: stringValue(source.size)! } : {}),
    ...(stringValue(source.url, source.video_url) ? { url: stringValue(source.url, source.video_url)! } : {}),
    error,
  };
}

export type WrapVideoPostParams = {
  request: Request;
  model: string;
  /** The existing generations POST handler. Called exactly once, always. */
  invoke: () => Promise<Response>;
};

export async function wrapVideoPost(params: WrapVideoPostParams): Promise<Response> {
  const flags = asyncTaskFlags();
  if (!flags.videos) return params.invoke();

  const response = await params.invoke();
  if (!response.ok) return response;

  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return response;
  }
  const source = record(body);
  if (!source) return response;

  const task: ManifestTaskRecord = {
    id: `vt_${randomUUID()}`,
    kind: "video",
    owner: resolveTaskOwner(params.request),
    model: stringValue(source.model) || params.model,
    createdAt: numberValue(source.created_at, source.created) ?? Math.floor(Date.now() / 1000),
    payload: { model: params.model },
    result: body,
    error: normalizeVideoError(source.error) ?? null,
    status: mapFalStatus(source.status ?? source.videoStatus),
    ttlSeconds: flags.ttlSeconds,
    providerJobId: stringValue(source.id, source.video_id, source.task_id) ?? null,
    attemptRecorded: true,
    // The existing generations handler already charged once; GETs only mark
    // finalization at a terminal status and never run accounting again.
    costFinalized: false,
  };
  saveManifestTask(task);
  return cloneJsonResponse(response, toVideoObject(task));
}

export type HandleVideoTaskGetParams = {
  request: Request;
  id: string;
  /** Existing fal job GET delegate, injected so replay tests can stub upstream. */
  poll: (providerJobId: string, request: Request) => Promise<Response>;
};

/**
 * Handle a `vt_` task GET. Returns `null` when the compat layer must not touch
 * the request (feature off or a non-task id) so the caller delegates verbatim.
 */
export async function handleVideoTaskGet(
  params: HandleVideoTaskGetParams
): Promise<Response | null> {
  const flags = asyncTaskFlags();
  if (!flags.videos || !params.id.startsWith("vt_")) return null;

  const task = loadManifestTask(params.id, {
    kind: "video",
    owner: resolveTaskOwner(params.request),
  });
  if (!task) {
    return manifestErrorResponse(
      404,
      `Video task "${params.id}" not found`,
      "invalid_request_error"
    );
  }
  if (task.attemptRecorded !== true || !task.providerJobId) {
    return manifestErrorResponse(409, "Video task has no recorded attempt", "server_error");
  }

  const pollUrl = new URL(params.request.url);
  pollUrl.searchParams.set("result", "true");
  const upstream = await params.poll(
    task.providerJobId,
    new Request(pollUrl, { headers: params.request.headers, signal: params.request.signal })
  );
  if (!upstream.ok) return upstream;

  let pollBody: unknown;
  try {
    pollBody = await upstream.json();
  } catch {
    return upstream;
  }
  const pollRecord = record(pollBody);
  if (!pollRecord) return upstream;

  const status = mapFalStatus(pollRecord.status ?? pollRecord.videoStatus);
  const previous = record(task.result) ?? {};
  const merged = { ...previous, ...pollRecord };
  const terminal = status === "completed" || status === "failed";
  const updated =
    updateManifestTask(task.id, {
      status,
      result: merged,
      error: normalizeVideoError(pollRecord.error) ?? normalizeVideoError(merged.error) ?? null,
      // Finalize once; no accounting function is called from this layer.
      ...(terminal && !task.costFinalized ? { costFinalized: true } : {}),
    }) ?? task;

  return Response.json(toVideoObject(updated), {
    status: 200,
    headers: { "Cache-Control": "no-store", "X-Request-ID": task.id },
  });
}
