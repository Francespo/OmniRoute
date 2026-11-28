/**
 * Local store for opt-in Manifest-style async audio/video tasks.
 *
 * Uses the same `key_value` table as the other db modules (see `./fal.ts`) with a
 * dedicated namespace. Tasks are bound to one owner (API-key fingerprint or
 * session) so a different caller cannot read them. TTL is applied lazily on
 * read — no background timers or cleanup jobs.
 */

import { getDbInstance } from "./core";

const NAMESPACE = "manifestAsyncTasks";

/** Default lifetime of a stored task object (24 hours). */
export const DEFAULT_MANIFEST_TASK_TTL_SECONDS = 24 * 60 * 60;

export type ManifestTaskKind = "audio" | "video";
export type ManifestApiMode = "transcriptions" | "translations";

export type ManifestTaskRecord = {
  id: string;
  kind: ManifestTaskKind;
  apiMode?: ManifestApiMode;
  owner: string;
  model: string;
  /** Unix seconds, matching the Manifest task object's `created_at`. */
  createdAt: number;
  /** Original request fields (provider/model/etc.), useful for polling. */
  payload: Record<string, unknown>;
  /** Provider result; `null` means no transcript/attempt is stored. */
  result: unknown | null;
  error: unknown | null;
  /** `completed` for audio; queued|processing|completed|failed for video. */
  status: string;
  ttlSeconds: number;
  /** Video only: id of the upstream job that the fal GET endpoint can poll. */
  providerJobId?: string | null;
  /** Video only: an attempt was recorded on POST. */
  attemptRecorded?: boolean;
  /** Video only: cost was finalized at a terminal status (once). */
  costFinalized?: boolean;
};

function read(id: string): ManifestTaskRecord | null {
  const row = getDbInstance()
    .prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?")
    .get(NAMESPACE, id) as { value: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as ManifestTaskRecord;
    if (!parsed || typeof parsed !== "object" || parsed.id !== id) return null;
    return parsed;
  } catch {
    return null;
  }
}

function write(task: ManifestTaskRecord): void {
  getDbInstance()
    .prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)")
    .run(NAMESPACE, task.id, JSON.stringify(task));
}

function remove(id: string): void {
  getDbInstance()
    .prepare("DELETE FROM key_value WHERE namespace = ? AND key = ?")
    .run(NAMESPACE, id);
}

function isExpired(task: ManifestTaskRecord, nowSeconds: number): boolean {
  const ttl =
    typeof task.ttlSeconds === "number" && Number.isFinite(task.ttlSeconds) && task.ttlSeconds > 0
      ? task.ttlSeconds
      : DEFAULT_MANIFEST_TASK_TTL_SECONDS;
  const created =
    typeof task.createdAt === "number" && Number.isFinite(task.createdAt)
      ? task.createdAt
      : 0;
  return nowSeconds - created >= ttl;
}

/**
 * Read a task. A mismatched kind/owner and an expired task are indistinguishable
 * from a missing one (404) — never reveal another caller's stored result.
 */
export function loadManifestTask(
  id: string,
  options: { kind?: ManifestTaskKind; owner?: string; nowSeconds?: number } = {}
): ManifestTaskRecord | null {
  const task = read(id);
  if (!task) return null;
  if (options.kind && task.kind !== options.kind) return null;
  if (options.owner !== undefined && task.owner !== options.owner) return null;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (isExpired(task, now)) {
    remove(id);
    return null;
  }
  return task;
}

export function saveManifestTask(task: ManifestTaskRecord): void {
  write({
    ...task,
    ttlSeconds:
      typeof task.ttlSeconds === "number" && task.ttlSeconds > 0
        ? task.ttlSeconds
        : DEFAULT_MANIFEST_TASK_TTL_SECONDS,
  });
}

/** Atomic-enough read/modify/write for the single-writer poll path. */
export function updateManifestTask(
  id: string,
  patch: Partial<ManifestTaskRecord>
): ManifestTaskRecord | null {
  const existing = read(id);
  if (!existing) return null;
  const next = { ...existing, ...patch, id: existing.id, kind: existing.kind };
  write(next);
  return next;
}

export function deleteManifestTask(id: string): void {
  remove(id);
}
