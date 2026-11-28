/**
 * Focused tests for the A8 OpenCode caller-identity policy helpers.
 * Pure functions only — the executor/header wiring is deliberately untouched.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  hasOpencodeIdentity,
  isOpencodeCaller,
  isOpencodeSessionId,
  isOpencodeZenFreeModel,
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
const VALID_SESSION = "ses_0123456789abAbCdEfGhIjKlMn";

describe("hasOpencodeIdentity", () => {
  it("accepts an opencode/ user-agent prefix and a non-empty client header", () => {
    assert.equal(hasOpencodeIdentity(opencodeHeaders), true);
    assert.equal(hasOpencodeIdentity({ "USER-AGENT": "OpenCode/2" }), true, "case-insensitive UA");
    assert.equal(hasOpencodeIdentity({ "X-Opencode-Client": "opencode-desktop" }), true);
  });

  it("rejects blank clients, embedded tokens and session ids alone", () => {
    assert.equal(hasOpencodeIdentity({ "x-opencode-client": "   " }), false);
    assert.equal(hasOpencodeIdentity({ "user-agent": "Mozilla/5.0 opencode" }), false);
    assert.equal(hasOpencodeIdentity({ "x-opencode-session": VALID_SESSION }), false);
    assert.equal(hasOpencodeIdentity({}), false);
  });
});

describe("isOpencodeSessionId", () => {
  it("accepts the strict Manifest session-id shape", () => {
    assert.equal(isOpencodeSessionId(VALID_SESSION), true);
  });

  it("rejects truncated, malformed and non-string values", () => {
    for (const value of [
      "ses_abc123",
      "ses_0123456789aAbCdEfGhIjKlMn", // 11 hex chars
      "ses_0123456789aBAbCdEfGhIjKlMn", // uppercase hex prefix
      "ses_0123456789abAbCdEfGhIjKlM", // 13 tail chars
      "sess_0123456789abAbCdEfGhIjKlMn",
      "",
      null,
      undefined,
      42,
    ]) {
      assert.equal(isOpencodeSessionId(value), false, `rejected: ${String(value)}`);
    }
  });
});

describe("isOpencodeZenFreeModel", () => {
  it("matches the last path segment case-insensitively", () => {
    for (const model of [
      "big-pickle",
      "opencode/big-pickle",
      "opencode-zen/BIG-PICKLE",
      "opencode-zen/deepseek-v4-flash-free",
      "opencode/mimo-v2.5-FREE",
    ]) {
      assert.equal(isOpencodeZenFreeModel(model), true, `free: ${model}`);
    }
  });

  it("does not match paid models, embedded suffixes or non-strings", () => {
    for (const model of [
      "openai/gpt-4o",
      "mimo-free-edition",
      "free",
      "opencode-zen/big-pickle-extra",
      "",
      null,
      undefined,
    ]) {
      assert.equal(isOpencodeZenFreeModel(model), false, `not free: ${String(model)}`);
    }
  });
});

describe("OpenCode identity policy (existing exports)", () => {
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

  it("recognises a strict session id on a plain object", () => {
    const headers = { "X-Opencode-Session": VALID_SESSION, "user-agent": "curl/8.0" };
    assert.equal(isOpencodeCaller(headers), true, "case-insensitive record lookup");
    assert.equal(shouldForwardRealOpencodeCaller(headers, enabled), true);
    assert.equal(shouldSkipFreeTierForNonOpencode(headers, enabled), false);
  });

  it("skips the free tier for non-OpenCode callers when enabled", () => {
    assert.equal(isOpencodeCaller(plainHeaders), false);
    assert.equal(shouldForwardRealOpencodeCaller(plainHeaders, enabled), false);
    assert.equal(shouldSkipFreeTierForNonOpencode(plainHeaders, enabled), true);
  });

  it("does not treat a malformed session id as OpenCode identity", () => {
    const headers = { "x-opencode-session": "ses_abc123" };
    assert.equal(isOpencodeCaller(headers), false);
    assert.equal(shouldForwardRealOpencodeCaller(headers, enabled), false);
    assert.equal(shouldSkipFreeTierForNonOpencode(headers, enabled), true);
  });
});
