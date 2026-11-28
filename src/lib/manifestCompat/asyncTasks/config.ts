/** Config gate for the opt-in Manifest async task surfaces. */

import { loadManifestCompatConfig } from "../config";
import { DEFAULT_MANIFEST_TASK_TTL_SECONDS } from "@/lib/db/manifestTasks";

export type AsyncTaskFlags = {
  audio: boolean;
  videos: boolean;
  ttlSeconds: number;
};

/**
 * Read the config once per request. Absent `asyncTasks` (or absent config file)
 * is a strict no-op for every hook in this directory.
 */
export function asyncTaskFlags(): AsyncTaskFlags {
  const section = loadManifestCompatConfig().asyncTasks;
  if (!section) return { audio: false, videos: false, ttlSeconds: DEFAULT_MANIFEST_TASK_TTL_SECONDS };
  const ttl =
    typeof section.ttlSeconds === "number" &&
    Number.isFinite(section.ttlSeconds) &&
    section.ttlSeconds > 0
      ? section.ttlSeconds
      : DEFAULT_MANIFEST_TASK_TTL_SECONDS;
  return { audio: section.audio === true, videos: section.videos === true, ttlSeconds: ttl };
}
