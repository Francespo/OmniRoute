/**
 * A1 — pure per-model/provider ordered API-key rotation selection.
 *
 * Manifest's human "key labels" are mapped to OmniRoute connection key ids
 * (`primary`, `extra_0`, …). The rule store is the shared, already-loaded
 * manifest compatibility config; this module contains only selection logic
 * and keeps no module-level mutable state — callers own the rotation state.
 *
 * Precedence is model (exact match) > provider (exact match) > default.
 */

import { loadManifestCompatConfig } from "@/lib/manifestCompat/config";
import type { KeyRotationRules } from "@/lib/manifestCompat/types";

/** Per-request / per-(connection, model) record of which key ids were tried. */
export interface RotationState {
  usedKeyIds: string[];
}

export interface SelectedManifestKey {
  keyId: string;
  key: string;
}

export interface SelectManifestKeyIdInput {
  provider?: string;
  model?: string;
  primaryKey: string;
  extraKeys?: string[];
  state: RotationState;
  /** Rule injection for callers that already loaded the config (and for tests). */
  rules?: KeyRotationRules;
  /**
   * Optional eligibility gate injected by the caller (the rotator's health /
   * cooldown state). Kept as a callback so this pure module never imports the
   * stateful rotator. When omitted, every available key is eligible.
   */
  isKeyEligible?: (keyId: string) => boolean;
}

/** Trim non-ids and dedupe while preserving the operator's configured order. */
function cleanIds(ids: string[] | undefined): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/**
 * Return a deduplicated, ordered copy of the matching rule.
 * Model wins over provider, provider over default; an empty/missing rule
 * yields `[]`. The returned array is never the configured array itself.
 */
export function resolveKeyOrder(
  rules: KeyRotationRules | undefined,
  provider?: string,
  model?: string
): string[] {
  if (!rules) return [];
  const modelRule = model ? rules.models?.[model] : undefined;
  if (modelRule !== undefined) return cleanIds(modelRule);
  const providerRule = provider ? rules.providers?.[provider] : undefined;
  if (providerRule !== undefined) return cleanIds(providerRule);
  return cleanIds(rules.default);
}

/** Fresh, isolated rotation state (the state object is owned by the caller). */
export function createRotationState(): RotationState {
  return { usedKeyIds: [] };
}

/**
 * Stable cache key for a (provider, model) pair. Structural JSON encoding is
 * unambiguous even when either part contains a delimiter such as `:` or `|`.
 */
export function keyRotationStateKey(provider: string, model: string): string {
  return JSON.stringify([provider ?? "", model ?? ""]);
}

/** Record that a key id was used for this rotation state (idempotent). */
export function markKeyLabelUsed(state: RotationState, keyId: string): void {
  if (!state.usedKeyIds.includes(keyId)) state.usedKeyIds.push(keyId);
}

/** First ordered id not yet used, or `null` when the order is exhausted. */
export function nextUnusedKeyLabel(state: RotationState, order: string[]): string | null {
  for (const keyId of order) {
    if (!state.usedKeyIds.includes(keyId)) return keyId;
  }
  return null;
}

/**
 * Intersect the configured order with keys actually available on the
 * connection, skip ids rejected by the optional eligibility gate, pick the
 * first eligible unused id and mark it used so a later call with the same state
 * advances to the next key. Returns `null` when no rule matches, no key is
 * available/eligible, or the order is exhausted.
 */
export function selectManifestKeyId(input: SelectManifestKeyIdInput): SelectedManifestKey | null {
  const { provider, model, primaryKey, extraKeys = [], state } = input;
  if (!state) return null;
  const rules = input.rules ?? loadManifestCompatConfig().keyRotationRules;
  const order = resolveKeyOrder(rules, provider, model);
  if (order.length === 0) return null;

  const available = new Map<string, string>();
  if (typeof primaryKey === "string" && primaryKey.length > 0) {
    available.set("primary", primaryKey);
  }
  // Mirror apiKeyRotator: index extras after filtering blanks so `extra_N`
  // refers to the same key on both sides.
  const validExtras = (extraKeys ?? []).filter(
    (key): key is string => typeof key === "string" && key.trim().length > 0
  );
  validExtras.forEach((key, index) => available.set(`extra_${index}`, key));

  const candidateOrder = order.filter(
    (keyId) => available.has(keyId) && (input.isKeyEligible?.(keyId) ?? true)
  );
  const keyId = nextUnusedKeyLabel(state, candidateOrder);
  if (keyId === null) return null;

  markKeyLabelUsed(state, keyId);
  return { keyId, key: available.get(keyId)! };
}
