/**
 * Shared bound for Manifest-style fallback chains (A13).
 *
 * The compatibility layer caps a chain at 15 providers. Both the route schema
 * (which validates operator input) and any storage normalizer import this
 * constant so the wire contract and the persisted shape cannot drift.
 */
export const MAX_FALLBACKS = 15;
