/**
 * Focused tests for the A8 OpenCode caller-identity policy helpers.
 * Pure functions only — the executor/header wiring is deliberately untouched.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  isOpencodeCaller,
  shouldForwardRealOpencodeCaller,
  shouldSkipFreeTierForNonOpencode,
} from "@/lib/manifestCompat/opencodeIdentity/policy";
import type { ManifestCompatConfig } from "@/lib/manifestCompat/types";

const enabled: ManifestCompatConfig = {
  opencodeIdentity: { forwardRealCaller: true, skipFreeTierForNonOpencode: true },
};
const disabled: ManifestCompatConfig = {
  opencodeIdentity: { forwardRealCaller: false, skipFreeTierForNonOpencode: false },
};
const opencodeHeaders = new Headers({ "User-Agent": "opencode/1.0.42" });
const plainHeaders = { "user-agent": "curl/8.0" };

describe("OpenCode identity policy", () => {
  it("returns false for every caller when both flags are absent", () => {
    for (const config of [{}, { opencodeIdentity: {} }] as ManifestCompatConfig[]) {
      assert.equal(shouldForwardRealOpencodeCaller(opencodeHeaders, config), false);
      assert.equal(shouldSkipFreeTierForNonOpencode(plainHeaders, config), false);
    }
  });

  it("returns false for OpenCode callers when the flags are explicitly false", () => {
    assert.equal(shouldForwardRealOpencodeCaller(opencodeHeaders, disabled), false);
    assert.equal(shouldSkipFreeTierForNonOpencode(plainHeaders, disabled), false);
  });

  it("forwards a real OpenCode caller and does not skip its free tier", () => {
    assert.equal(isOpencodeCaller(opencodeHeaders), true, "case-insensitive Headers lookup");
    assert.equal(shouldForwardRealOpencodeCaller(opencodeHeaders, enabled), true);
    assert.equal(shouldSkipFreeTierForNonOpencode(opencodeHeaders, enabled), false);
  });

  it("recognises a ses_ prefixed x-opencode-session header on a plain object", () => {
    const headers = { "X-Opencode-Session": "ses_abc123", "user-agent": "curl/8.0" };
    assert.equal(isOpencodeCaller(headers), true, "case-insensitive record lookup");
    assert.equal(shouldForwardRealOpencodeCaller(headers, enabled), true);
    assert.equal(shouldSkipFreeTierForNonOpencode(headers, enabled), false);
  });

  it("skips the free tier for non-OpenCode callers when enabled", () => {
    assert.equal(isOpencodeCaller(plainHeaders), false);
    assert.equal(shouldForwardRealOpencodeCaller(plainHeaders, enabled), false);
    assert.equal(shouldSkipFreeTierForNonOpencode(plainHeaders, enabled), true);
  });

  it("does not treat a session id without the ses_ prefix as OpenCode", () => {
    const headers = { "x-opencode-session": "not-ses_abc" };
    assert.equal(isOpencodeCaller(headers), false);
    assert.equal(shouldForwardRealOpencodeCaller(headers, enabled), false);
    assert.equal(shouldSkipFreeTierForNonOpencode(headers, enabled), true);
  });
});
