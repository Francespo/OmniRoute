/**
 * Local store for Playground Studio run metadata.
 *
 * Uses the shared `key_value` table with a dedicated namespace, matching
 * `./manifestTasks.ts` and `./manifestCatalogConfig.ts` — no new table and no
 * migration. Only metadata is stored: prompts/results are bounded by the
 * request schema and no credential is ever written here.
 */

import { getDbInstance } from "./core";

const NAMESPACE = "playgroundRuns";
const MAX_OWNER_CHARS = 128;
const MAX_ID_CHARS = 128;

export type PlaygroundOutputKind = "text" | "image" | "video";

export type PlaygroundRunRecord = {
  id: string;
  owner: string;
  /** Unix seconds, like Manifest task objects. */
  createdAt: number;
  updatedAt: number;
  name: string;
  starred: boolean;
  outputKind: PlaygroundOutputKind;
  model: string | null;
  providerKeyLabel: string | null;
  prompt: string | null;
  status: "pending" | "completed" | "failed";
  /** Final native response payload, if the caller chose to keep it. */
  result: unknown | null;
  error: string | null;
  metadata: Record<string, unknown>;
};

function keyFor(id: string, owner?: string | null): string {
  const normalizedOwner = typeof owner === "string" ? owner.trim().slice(0, MAX_OWNER_CHARS) : "";
  // Always prefix: an owner-scoped list must never match the global row (or
  // another owner's row) through a LIKE query.
  return `${normalizedOwner || "global"}:${id.slice(0, MAX_ID_CHARS)}`;
}

function readRecord(id: string, owner?: string | null): PlaygroundRunRecord | null {
  const row = getDbInstance()
    .prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?")
    .get(NAMESPACE, keyFor(id, owner)) as { value: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as PlaygroundRunRecord;
    if (!parsed || typeof parsed !== "object" || parsed.id !== id) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeRecord(record: PlaygroundRunRecord, owner?: string | null): void {
  getDbInstance()
    .prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)")
    .run(NAMESPACE, keyFor(record.id, owner), JSON.stringify(record));
}

export function loadPlaygroundRun(id: string, owner?: string | null): PlaygroundRunRecord | null {
  return readRecord(id, owner);
}

export function savePlaygroundRun(
  record: PlaygroundRunRecord,
  owner?: string | null
): PlaygroundRunRecord {
  writeRecord(record, owner);
  return record;
}

export function updatePlaygroundRun(
  id: string,
  patch: Partial<PlaygroundRunRecord>,
  owner?: string | null
): PlaygroundRunRecord | null {
  const existing = readRecord(id, owner);
  if (!existing) return null;
  const next = {
    ...existing,
    ...patch,
    id: existing.id,
    owner: existing.owner,
    createdAt: existing.createdAt,
    updatedAt: Math.floor(Date.now() / 1000),
  };
  writeRecord(next, owner);
  return next;
}

export function deletePlaygroundRun(id: string, owner?: string | null): boolean {
  return (
    getDbInstance()
      .prepare("DELETE FROM key_value WHERE namespace = ? AND key = ?")
      .run(NAMESPACE, keyFor(id, owner)).changes > 0
  );
}

/** Owner-scoped listing. Rows with a malformed payload are skipped, never leaked. */
export function listPlaygroundRuns(owner?: string | null, limit = 100): PlaygroundRunRecord[] {
  const normalizedOwner = typeof owner === "string" ? owner.trim().slice(0, MAX_OWNER_CHARS) : "";
  const prefix = `${normalizedOwner || "global"}:`;
  const rows = getDbInstance()
    .prepare(
      "SELECT value FROM key_value WHERE namespace = ? AND key LIKE ? ORDER BY rowid DESC LIMIT ?"
    )
    .all(NAMESPACE, `${prefix}%`, Math.max(1, Math.min(1000, limit))) as Array<{ value: string }>;
  const result: PlaygroundRunRecord[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value) as PlaygroundRunRecord;
      if (parsed && typeof parsed === "object" && typeof parsed.id === "string") result.push(parsed);
    } catch {
      // One corrupt row never breaks the history list.
    }
  }
  return result;
}
