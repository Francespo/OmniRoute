/**
 * Focused tests for the A6 honest synthetic-tier metadata overlay.
 * Contract source: Manifest docs/glossary.md lines 180-241 "Synthetic model
 * metadata" — mode aggregation with conservative/lenient tie-breaks, abstention,
 * coverage/unresolved counts, and the bare-router markers.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { overlaySyntheticTierMetadata } from "@/lib/manifestCompat/modelMetadata/overlay";
import { clearManifestCompatConfigCache } from "@/lib/manifestCompat/config";
import type { ManifestCompatConfig } from "@/lib/manifestCompat/types";

describe("overlaySyntheticTierMetadata", () => {
  it("aggregates by MODE, not by MIN/MAX", () => {
    const rows: Array<Record<string, unknown>> = [
      { id: "auto" },
      { id: "a", context_length: 200000, max_output_tokens: 8192 },
      { id: "b", context_length: 200000, max_output_tokens: 8192 },
      { id: "c", context_length: 128000, max_output_tokens: 16384 },
    ];
    const config: ManifestCompatConfig = {
      syntheticTiers: { auto: { members: ["a", "b", "c"] } },
    };

    const [tier, a] = overlaySyntheticTierMetadata(rows, config);

    assert.equal(tier.context_length, 200000, "mode beats the smaller 128k outlier");
    assert.equal(tier.max_output_tokens, 8192, "mode beats the larger 16384 outlier");
    assert.equal(tier.capabilities_coverage, "complete");
    assert.equal((tier.capabilities as Record<string, unknown>).unresolved_chain_members, 0);
    assert.equal(a, rows[1], "member rows keep their identity");
  });

  it("breaks context ties toward SMALLER and max-output ties toward LARGER", () => {
    const rows: Array<Record<string, unknown>> = [
      { id: "auto" },
      { id: "a", context_length: 200000, max_output_tokens: 8192 },
      { id: "b", context_length: 128000, max_output_tokens: 16384 },
    ];

    const [tier] = overlaySyntheticTierMetadata(rows, {
      syntheticTiers: { auto: { members: ["a", "b"] } },
    });

    assert.equal(tier.context_length, 128000);
    assert.equal(tier.max_output_tokens, 16384);
    const nested = tier.capabilities as Record<string, unknown>;
    assert.equal(nested.context_window, 128000);
    assert.equal(nested.max_output_tokens, 16384);
  });

  it("an abstaining member downgrades coverage and increments unresolved_chain_members", () => {
    const rows: Array<Record<string, unknown>> = [
      { id: "auto" },
      { id: "a", context_length: 200000, max_output_tokens: 8192 },
      { id: "b", context_length: 200000, max_output_tokens: 8192 },
    ];

    const [tier] = overlaySyntheticTierMetadata(rows, {
      syntheticTiers: { auto: { members: ["a", "b", "ghost"] } },
    });

    assert.equal(tier.capabilities_coverage, "partial");
    const nested = tier.capabilities as Record<string, unknown>;
    assert.equal(nested.capabilities_coverage, "partial");
    assert.equal(nested.unresolved_chain_members, 1);
    assert.equal(tier.context_length, 200000, "an abstainer does not suppress known votes");
    assert.equal(tier.max_output_tokens, 8192);
  });

  it("a non-numeric/uncatalogued member abstains; a known member need not vote on every field", () => {
    const rows: Array<Record<string, unknown>> = [
      { id: "auto" },
      { id: "a", context_length: 200000 },
      { id: "b", context_length: 200000 },
      { id: "c", max_output_tokens: 8192 },
    ];
    const [tier] = overlaySyntheticTierMetadata(rows, {
      syntheticTiers: { auto: { members: ["a", "b", "c", "d"] } },
    });
    assert.equal(tier.capabilities_coverage, "partial");
    assert.equal((tier.capabilities as Record<string, unknown>).unresolved_chain_members, 1, "d is absent");
    assert.equal(tier.context_length, 200000, "c has no context opinion and does not vote");
    assert.equal(tier.max_output_tokens, 8192, "a/b have no output opinion and do not vote");

    const nonNumericRows: Array<Record<string, unknown>> = [
      { id: "auto" },
      { id: "a", context_length: 200000, max_output_tokens: 8192 },
      { id: "bad", context_length: "128k", max_output_tokens: "unknown" },
    ];
    const [nonNumeric] = overlaySyntheticTierMetadata(nonNumericRows, {
      syntheticTiers: { auto: { members: ["a", "bad"] } },
    });
    assert.equal((nonNumeric.capabilities as Record<string, unknown>).unresolved_chain_members, 1);
    assert.equal(nonNumeric.capabilities_coverage, "partial");
  });

  it("falls back to the config value when nobody votes, and omits when there is no fallback", () => {
    const withFallback: Array<Record<string, unknown>> = [{ id: "auto" }, { id: "ghost" }];
    const [tier] = overlaySyntheticTierMetadata(withFallback, {
      syntheticTiers: {
        auto: {
          members: ["ghost"],
          contextWindow: 32000,
          maxOutput: 4096,
        },
      },
    });
    assert.equal(tier.context_length, 32000);
    assert.equal(tier.max_output_tokens, 4096);
    const nested = tier.capabilities as Record<string, unknown>;
    assert.equal(nested.context_window, 32000);
    assert.equal(nested.max_output_tokens, 4096);

    const noFallback: Array<Record<string, unknown>> = [
      { id: "auto", context_length: 128000, max_output_tokens: 99999 },
    ];
    const [omitted] = overlaySyntheticTierMetadata(noFallback, {
      syntheticTiers: { auto: { members: ["ghost"] } },
    });
    assert.equal("context_length" in omitted, false, "no fabricated 128k discovery default");
    assert.equal("max_output_tokens" in omitted, false);
    assert.equal("context_window" in (omitted.capabilities as Record<string, unknown>), false);
    assert.equal("max_output_tokens" in (omitted.capabilities as Record<string, unknown>), false);
    assert.equal(omitted.capabilities_coverage, "partial");
  });

  it("publishes no context/output fields for image or video tiers", () => {
    for (const outputModality of ["image", "video"] as const) {
      const rows: Array<Record<string, unknown>> = [
        {
          id: "auto-media",
          context_length: 128000,
          max_output_tokens: 99999,
          max_output: 99999,
          input_modalities: ["text"],
        },
        { id: "a", context_length: 200000, max_output_tokens: 8192 },
        { id: "b", context_length: 128000, max_output_tokens: 16384 },
      ];
      const [tier] = overlaySyntheticTierMetadata(rows, {
        syntheticTiers: {
          "auto-media": {
            members: ["a", "b"],
            contextWindow: 32000,
            maxOutput: 4096,
            outputModality,
          },
        },
      });

      assert.equal("context_length" in tier, false);
      assert.equal("max_output_tokens" in tier, false);
      assert.equal("max_output" in tier, false);
      assert.equal("input_modalities" in tier, false);
      assert.equal(tier.synthetic, true);
      assert.deepEqual(tier.features, ["router"]);
      assert.equal(tier.capabilities_coverage, "complete", "voting is still tracked for media tiers");
      const nested = tier.capabilities as Record<string, unknown>;
      assert.equal("context_window" in nested, false);
      assert.equal("max_output_tokens" in nested, false);
      assert.equal(nested.unresolved_chain_members, 0);
      assert.equal(nested.synthetic, true);
      assert.deepEqual(nested.features, ["router"]);
    }
  });

  it("merges the nested Manifest capabilities shape and clears router-invalid modalities", () => {
    const rows: Array<Record<string, unknown>> = [
      {
        id: "auto",
        context_length: 128000,
        input_modalities: ["text"],
        capabilities: {
          reasoning: true,
          input_modalities: ["text"],
          context_window: 999999,
        },
      },
      { id: "a", context_length: 200000, max_output_tokens: 8192 },
      { id: "b", context_length: 200000, max_output_tokens: 8192 },
    ];

    const [tier] = overlaySyntheticTierMetadata(rows, {
      syntheticTiers: { auto: { members: ["a", "b"] } },
    });

    assert.equal(tier.synthetic, true);
    assert.deepEqual(tier.features, ["router"]);
    assert.equal(tier.capabilities_coverage, "complete");
    assert.equal("input_modalities" in tier, false);
    const nested = tier.capabilities as Record<string, unknown>;
    assert.equal(nested.reasoning, true, "unrelated capabilities survive the merge");
    assert.equal(nested.context_window, 200000);
    assert.equal(nested.max_output_tokens, 8192);
    assert.equal(nested.capabilities_coverage, "complete");
    assert.equal(nested.unresolved_chain_members, 0);
    assert.equal(nested.synthetic, true);
    assert.deepEqual(nested.features, ["router"]);
    assert.equal("input_modalities" in nested, false);
  });

  it("is a no-op with no configured tiers (both default and explicit empty config)", () => {
    const previous = process.env.MANIFEST_COMPAT_CONFIG;
    process.env.MANIFEST_COMPAT_CONFIG = join(tmpdir(), `manifest-compat-absent-${process.pid}.json`);
    clearManifestCompatConfigCache();
    try {
      const rows: Array<Record<string, unknown>> = [
        { id: "auto", context_length: 1, input_modalities: ["text"] },
      ];
      assert.equal(overlaySyntheticTierMetadata(rows), rows, "default config returns the input");
      assert.equal(overlaySyntheticTierMetadata(rows, {}), rows, "empty config returns the input");
      assert.equal(rows[0].input_modalities !== undefined, true, "input rows were not mutated");
    } finally {
      if (previous === undefined) delete process.env.MANIFEST_COMPAT_CONFIG;
      else process.env.MANIFEST_COMPAT_CONFIG = previous;
      clearManifestCompatConfigCache();
    }
  });

  it("never reorders, deletes or adds rows and leaves unconfigured rows untouched", () => {
    const rows: Array<Record<string, unknown>> = [
      { id: "auto", input_modalities: ["text"] },
      { id: "plain", context_length: 4096 },
    ];
    const config: ManifestCompatConfig = {
      syntheticTiers: {
        auto: { members: ["a"] },
        "never-listed": { members: ["plain"] },
      },
    };

    const result = overlaySyntheticTierMetadata(rows, config);

    assert.equal(result.length, 2);
    assert.deepEqual(
      result.map((row) => row.id),
      ["auto", "plain"]
    );
    assert.notEqual(result[0], rows[0], "configured tier row is replaced, not mutated");
    assert.equal(result[1], rows[1], "unconfigured row keeps its identity");
    assert.equal("input_modalities" in result[0], false);
    assert.equal(result[1].context_length, 4096);
  });
});
