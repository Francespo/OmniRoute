/**
 * Focused tests for the A7 egress policy resolver and dispatch URL assertion.
 * No provider registry import and no upstream file edits are involved.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  assertEgressAllowed,
  resolveEgressPolicy,
  type EgressDecision,
} from "@/lib/manifestCompat/egressPolicy/policy";
import type { ManifestCompatConfig } from "@/lib/manifestCompat/types";

describe("resolveEgressPolicy", () => {
  it("prefers an exact model policy over a provider-only policy regardless of order", () => {
    const config: ManifestCompatConfig = {
      egressPolicies: [
        { provider: "p", model: "m", proxyId: "model-proxy", region: "US" },
        { provider: "p", proxyId: "provider-proxy", region: "US" },
      ],
    };
    assert.equal(
      resolveEgressPolicy(config, { provider: "p", model: "m" })?.proxyId,
      "model-proxy"
    );
    assert.equal(
      resolveEgressPolicy(config, { provider: "p", model: "other" })?.proxyId,
      "provider-proxy"
    );

    const reversed: ManifestCompatConfig = {
      egressPolicies: [...(config.egressPolicies ?? [])].reverse(),
    };
    assert.equal(
      resolveEgressPolicy(reversed, { provider: "p", model: "m" })?.proxyId,
      "model-proxy",
      "declaration order does not change precedence"
    );
  });

  it("matches the provider by plain id/alias string comparison", () => {
    const config: ManifestCompatConfig = {
      egressPolicies: [{ provider: "alias-x", baseUrl: "https://us.example/v1", region: "US" }],
    };
    assert.equal(
      resolveEgressPolicy(config, { provider: "alias-x", model: "m" })?.baseUrl,
      "https://us.example/v1"
    );
    assert.equal(
      resolveEgressPolicy(config, { provider: "different-alias", model: "m" }),
      null,
      "no registry lookup, no fuzzy match"
    );
  });

  it("returns null only when no policy matches", () => {
    assert.equal(resolveEgressPolicy({}, { provider: "p", model: "m" }), null);
    assert.equal(
      resolveEgressPolicy(
        { egressPolicies: [{ provider: "other", region: "US", proxyId: "x" }] },
        { provider: "p", model: "m" }
      ),
      null
    );
  });

  it("fails closed with a target-less US decision when a match has no proxy or base URL", () => {
    const decision = resolveEgressPolicy(
      {
        egressPolicies: [
          { provider: "p", region: "US", headers: { "x-opencode-key": "forwarded" } },
        ],
      },
      { provider: "p", model: "m" }
    );

    assert.notEqual(decision, null);
    assert.equal(decision?.region, "US");
    assert.equal("proxyId" in decision!, false, "no direct dispatch may be implied");
    assert.equal("baseUrl" in decision!, false);
    assert.deepEqual(decision?.headers, { "x-opencode-key": "forwarded" });
  });
});

describe("assertEgressAllowed", () => {
  const target: EgressDecision = { region: "US", baseUrl: "https://us-gateway.example/v1" };

  it("allows a URL under the policy base URL", () => {
    assert.doesNotThrow(() =>
      assertEgressAllowed(target, "https://us-gateway.example/v1/chat/completions")
    );
  });

  it("throws for a URL outside the policy base URL", () => {
    assert.throws(() =>
      assertEgressAllowed(target, "https://direct.example/v1/chat/completions")
    );
    assert.throws(() => assertEgressAllowed(target, "https://us-gateway.example.evil/v1"));
  });

  it("does not bless a target-less decision as a dispatch permission", () => {
    // No baseUrl means this helper has nothing to assert; the caller must still
    // refuse to dispatch the target-less decision on its own.
    assert.doesNotThrow(() =>
      assertEgressAllowed({ region: "US" }, "https://anywhere.example/v1")
    );
  });
});
