/**
 * A1 — request-scoped Manifest recovery category.
 *
 * Manifest's request-level recovery has three categories with a strict
 * precedence: `autofix` > `rotation` > `fallback`. One optional category is
 * kept for the whole client request — every retry, rotation and combo leg
 * publishes into the same slot — and the call-log sink persists it only when
 * the request finally succeeds. This is deliberately NOT the per-attempt
 * resilience ledger: that store is opened around each attempt and serialized
 * even on failure, so it cannot represent a request-level outcome.
 *
 * Credential-free and DB-free: the store holds a single enum string. The
 * pattern mirrors the existing resilienceActionsContext (a mutable holder
 * created by `run`, mutated in place) so a note made deep in an async chain
 * is visible to the sink even though `enterWith` would not propagate upward.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export type ManifestRecoveryCategory = "autofix" | "rotation" | "fallback";

/** Monotone rank: a higher-ranked note never gets replaced by a lower one. */
const RECOVERY_RANK: Record<ManifestRecoveryCategory, number> = {
  fallback: 1,
  rotation: 2,
  autofix: 3,
};

interface RecoveryState {
  category: ManifestRecoveryCategory | undefined;
}

const recoveryStorage = new AsyncLocalStorage<RecoveryState>();

function isRecoveryCategory(value: unknown): value is ManifestRecoveryCategory {
  return value === "autofix" || value === "rotation" || value === "fallback";
}

/** Open one request-scoped recovery slot around `cb` (no store outside it). */
export function runWithManifestRecovery<T>(cb: () => T): T {
  return recoveryStorage.run({ category: undefined }, cb);
}

/**
 * Publish a recovery category into the current request slot. Best-effort:
 * unknown values are ignored, the slot never downgrades, and it never throws
 * into the request path (including outside a store).
 */
export function noteManifestRecovery(category: unknown): void {
  try {
    if (!isRecoveryCategory(category)) return;
    const state = recoveryStorage.getStore();
    if (!state) return;
    const current = state.category;
    if (current !== undefined && RECOVERY_RANK[current] >= RECOVERY_RANK[category]) return;
    state.category = category;
  } catch {
    /* recovery notes are best-effort; never break the request path */
  }
}

/** Read-only: undefined outside `runWithManifestRecovery` or when nothing was noted. */
export function getManifestRecovery(): ManifestRecoveryCategory | undefined {
  try {
    return recoveryStorage.getStore()?.category;
  } catch {
    return undefined;
  }
}
