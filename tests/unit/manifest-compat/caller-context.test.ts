/**
 * A8 — caller identity travels with the request async context (all combo legs),
 * and the snapshot never carries credentials.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  getCallerIdentity,
  isOpencodeCaller,
  runWithCallerIdentity,
} from "@/lib/manifestCompat/opencodeIdentity/callerContext";

describe("caller identity async context", () => {
  it("is unknown outside a request and never fabricates an OpenCode caller", () => {
    assert.equal(getCallerIdentity(), undefined);
    assert.equal(isOpencodeCaller(), false);
  });

  it("propagates the caller kind through nested async combo-like legs", async () => {
    const value = await runWithCallerIdentity(new Headers({ "user-agent": "opencode/1.2.3" }), async () => {
      assert.equal(isOpencodeCaller(), true);
      await Promise.resolve();
      assert.equal(isOpencodeCaller(), true, "inner promise keeps the caller kind");
      return await Promise.resolve(
        runWithCallerIdentity({ "user-agent": "curl/8.0" }, async () => {
          await Promise.resolve();
          assert.equal(isOpencodeCaller(), false, "a nested leg can hold a different caller");
          return "inner";
        })
      );
    });
    assert.equal(value, "inner");
    assert.equal(isOpencodeCaller(), false, "scope is restored after the request");
  });

  it("accepts a strict session id as an OpenCode caller", () => {
    runWithCallerIdentity(
      { "x-opencode-session": "ses_0123456789abAbCdEfGhIjKlMn" },
      () => {
        assert.equal(getCallerIdentity()?.hasOpencodeSessionId, true);
        assert.equal(isOpencodeCaller(), true);
      }
    );
    runWithCallerIdentity({ "x-opencode-session": "ses_abc123" }, () => {
      assert.equal(getCallerIdentity()?.hasOpencodeSessionId, false);
      assert.equal(isOpencodeCaller(), false);
    });
  });

  it("stores only identity headers and derived booleans — never credentials", () => {
    const secret = "sk-should-never-be-copied-12345";
    runWithCallerIdentity(
      {
        "x-opencode-client": "opencode-desktop",
        "user-agent": "opencode/1.2.3",
        authorization: `Bearer ${secret}`,
        "x-api-key": secret,
      },
      () => {
        const snapshot = getCallerIdentity();
        assert.equal(snapshot?.opencodeClient, "opencode-desktop");
        assert.equal(snapshot?.userAgent, "opencode/1.2.3");
        assert.equal(snapshot?.hasOpencodeIdentity, true);
        assert.equal(snapshot?.isOpencode, true);
        assert.equal(JSON.stringify(snapshot).includes(secret), false);
      }
    );
  });

  it("returns the callback value unchanged", () => {
    assert.equal(
      runWithCallerIdentity({}, () => "result"),
      "result"
    );
  });
});
