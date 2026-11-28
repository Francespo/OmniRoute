/**
 * A8 — caller-aware free-tier prefilter in the auto-combo resilience filter.
 * Only noauth free-tier candidates are affected; lockout/TTL and inspector
 * semantics stay exactly as they were.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

import { runWithCallerIdentity } from "@/lib/manifestCompat/opencodeIdentity/callerContext";
import {
  clearManifestCompatConfigCache,
  manifestCompatConfigPath,
} from "@/lib/manifestCompat/config";

const {
  clearOpencodeFreeTierSkips,
  noteOpencodeFreeTierSkip,
} = await import("../../../open-sse/services/opencodeFreeTierSkip.ts");
const { filterResilienceBlockedCandidates } =
  await import("../../../open-sse/services/autoCombo/resilienceCandidateFilter.ts");

const previousConfig = process.env.MANIFEST_COMPAT_CONFIG;
const file = path.join(os.tmpdir(), `omniroute-free-tier-prefilter-${process.pid}.json`);
const opencodeCaller = new Headers({ "user-agent": "opencode/1.2.3" });
const curlCaller = { "user-agent": "curl/8.0" };

function configure(config: unknown): void {
  fs.writeFileSync(file, JSON.stringify(config), "utf8");
  process.env.MANIFEST_COMPAT_CONFIG = file;
  clearManifestCompatConfigCache();
  assert.equal(manifestCompatConfigPath(), file);
}

function pool() {
  return [
    { provider: "opencode", connectionId: "noauth", model: "big-pickle" },
    { provider: "opencode", connectionId: "noauth", model: "opencode-zen/deepseek-v4-flash-free" },
    { provider: "opencode", connectionId: "noauth", model: "gpt-4o" },
    { provider: "opencode", connectionId: "conn-keyed", model: "big-pickle" },
  ];
}

function survivors(pool: ReturnType<typeof pool>) {
  return pool.map((candidate) => `${candidate.connectionId}/${candidate.model}`);
}

after(() => {
  if (previousConfig === undefined) delete process.env.MANIFEST_COMPAT_CONFIG;
  else process.env.MANIFEST_COMPAT_CONFIG = previousConfig;
  fs.rmSync(file, { force: true });
  clearManifestCompatConfigCache();
  clearOpencodeFreeTierSkips();
});

beforeEach(() => {
  clearOpencodeFreeTierSkips();
});

test("flag off: noauth free candidates stay eligible for a non-OpenCode caller", () => {
  configure({ opencodeIdentity: { skipFreeTierForNonOpencode: false } });
  const candidates = pool();
  runWithCallerIdentity(curlCaller, () => {
    assert.equal(filterResilienceBlockedCandidates(candidates, new Map()), candidates);
  });
});

test("flag on: non-OpenCode callers lose only noauth free-tier candidates", () => {
  configure({ version: 1, opencodeIdentity: { skipFreeTierForNonOpencode: true } });
  const candidates = pool();
  const filtered = runWithCallerIdentity(curlCaller, () =>
    filterResilienceBlockedCandidates(candidates, new Map())
  );
  assert.deepEqual(survivors(filtered), ["noauth/gpt-4o", "conn-keyed/big-pickle"]);
});

test("a malformed session id is not OpenCode identity — free candidates still drop", () => {
  configure({ opencodeIdentity: { skipFreeTierForNonOpencode: true } });
  const candidates = pool();
  const filtered = runWithCallerIdentity(
    { "x-opencode-session": "ses_abc123", "user-agent": "curl/8.0" },
    () => filterResilienceBlockedCandidates(candidates, new Map())
  );
  assert.deepEqual(survivors(filtered), ["noauth/gpt-4o", "conn-keyed/big-pickle"]);
});

test("flag on: an OpenCode caller keeps every free-tier candidate", () => {
  configure({ opencodeIdentity: { skipFreeTierForNonOpencode: true } });
  const candidates = pool();
  runWithCallerIdentity(opencodeCaller, () => {
    assert.equal(filterResilienceBlockedCandidates(candidates, new Map()), candidates);
  });
});

test("skip=true inspector semantics are unchanged even with the flag on", () => {
  configure({ opencodeIdentity: { skipFreeTierForNonOpencode: true } });
  noteOpencodeFreeTierSkip("opencode");
  const candidates = pool();
  runWithCallerIdentity(curlCaller, () => {
    assert.equal(filterResilienceBlockedCandidates(candidates, new Map(), true), candidates);
    assert.equal(filterResilienceBlockedCandidates(candidates, new Map(), true, "inv-1"), candidates);
  });
});

test("the existing noauth TTL skip still blocks OpenCode callers", () => {
  configure({ opencodeIdentity: { skipFreeTierForNonOpencode: true } });
  noteOpencodeFreeTierSkip("opencode");
  const candidates = pool();
  const filtered = runWithCallerIdentity(opencodeCaller, () =>
    filterResilienceBlockedCandidates(candidates, new Map())
  );
  assert.deepEqual(survivors(filtered), ["conn-keyed/big-pickle"], "whole noauth path is paused by its TTL");
});
