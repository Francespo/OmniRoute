/**
 * A8 — per-request caller identity snapshot, propagated by AsyncLocalStorage.
 *
 * `handleChat` snapshots the incoming headers once; every combo leg, retry and
 * fusion panel member inherits the same caller kind without re-reading headers
 * or touching the database. Only the identity-relevant header strings and the
 * derived booleans are stored — credentials (authorization, api keys, cookies)
 * are deliberately never copied into the context.
 *
 * Outside a request the caller is unknown, so `isOpencodeCaller()` is false:
 * the free-tier prefilter never fabricates an OpenCode identity.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import {
  hasOpencodeIdentity,
  headerValue,
  isOpencodeSessionId,
  type OpencodeHeaders,
} from "./policy";

export interface CallerIdentitySnapshot {
  /** Raw `x-opencode-client`, when the caller supplied one. */
  readonly opencodeClient?: string;
  /** Raw `user-agent`, when the caller supplied one. */
  readonly userAgent?: string;
  /** True only for a fully valid `x-opencode-session` id. */
  readonly hasOpencodeSessionId: boolean;
  /** True only for a non-empty client header or an `opencode/` UA prefix. */
  readonly hasOpencodeIdentity: boolean;
  readonly isOpencode: boolean;
}

const callerIdentityStorage = new AsyncLocalStorage<CallerIdentitySnapshot>();

/** Run `cb` with a credential-free snapshot of the caller's identity headers. */
export function runWithCallerIdentity<T>(
  headers: OpencodeHeaders | null | undefined,
  cb: () => T
): T {
  const client = headerValue(headers, "x-opencode-client");
  const userAgent = headerValue(headers, "user-agent");
  const hasOpencodeSessionId = isOpencodeSessionId(
    headerValue(headers, "x-opencode-session")
  );
  const identity = hasOpencodeIdentity(headers);
  const snapshot: CallerIdentitySnapshot = {
    ...(client !== undefined ? { opencodeClient: client } : {}),
    ...(userAgent !== undefined ? { userAgent } : {}),
    hasOpencodeSessionId,
    hasOpencodeIdentity: identity,
    isOpencode: identity || hasOpencodeSessionId,
  };
  return callerIdentityStorage.run(snapshot, cb);
}

/** Read-only: undefined outside `runWithCallerIdentity`. Never creates a store. */
export function getCallerIdentity(): CallerIdentitySnapshot | undefined {
  return callerIdentityStorage.getStore();
}

/** Pure caller-kind read used by the A8 free-tier prefilter. */
export function isOpencodeCaller(): boolean {
  return getCallerIdentity()?.isOpencode === true;
}
