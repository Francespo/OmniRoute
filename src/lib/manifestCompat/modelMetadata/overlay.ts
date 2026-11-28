/**
 * A6 — honest metadata for synthetic (router) tiers on the catalog response.
 *
 * Port of the Manifest `docs/glossary.md` contract "Synthetic model metadata
 * (auto-tier models)" and "Concrete model metadata on /v1/models", reduced to the
 * one projection OmniRoute owns: the `/v1/models` assembly tail. Discovery is not
 * touched, and this module never fetches anything.
 *
 * The rules that matter for callers:
 *  - aggregation is the MODE across the tier's route chain. Context ties break
 *    toward the SMALLER window (compaction must never over-trust a fallback);
 *    max-output ties break toward the LARGER value ("when known");
 *  - an unknown/absent/non-numeric member ABSTAINS instead of voting "no", and is
 *    counted in `unresolved_chain_members`. Coverage is `complete` only when
 *    every member resolved, `partial` otherwise. A resolved member that has no
 *    opinion on one field simply does not vote for that field;
 *  - a value nobody voted for is OMITTED unless the operator supplied a
 *    conservative config fallback — no fabricated discovery default (no 128k);
 *  - a tier is a MARKER, not a claim: `synthetic: true`, `features: ["router"]`,
 *    and no `input_modalities`. Both the top-level OmniRoute shape and the nested
 *    Manifest `capabilities` shape are published;
 *  - image/video tiers are media generation: no chat context window or max
 *    output tokens at all, in either shape.
 *
 * Fail-open by default: an empty/missing config changes nothing and returns the
 * input array untouched.
 */

import { loadManifestCompatConfig } from "@/lib/manifestCompat/config";
import type {
  ManifestCompatConfig,
  SyntheticTierMetadata,
} from "@/lib/manifestCompat/types";

/** Top-level OmniRoute catalog fields. */
const CONTEXT_FIELD = "context_length" as const;
const OUTPUT_FIELD = "max_output_tokens" as const;
/** Nested Manifest `capabilities` projection fields. */
const NESTED_CONTEXT_FIELD = "context_window" as const;
const NESTED_OUTPUT_FIELD = "max_output_tokens" as const;

type LimitKind = "context" | "output";

/** Only a real, positive, finite number is a claim we are willing to publish. */
function knownLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function fallbackFor(tier: SyntheticTierMetadata, kind: LimitKind): number | undefined {
  return knownLimit(kind === "context" ? tier.contextWindow : tier.maxOutput);
}

/** The most prevalent vote; equal counts break toward `tieBreak`. */
function mode(votes: number[], tieBreak: "smaller" | "larger"): number | undefined {
  if (votes.length === 0) return undefined;
  const counts = new Map<number, number>();
  for (const vote of votes) counts.set(vote, (counts.get(vote) ?? 0) + 1);

  let winner: number | undefined;
  let winnerCount = 0;
  for (const [value, count] of counts) {
    if (count > winnerCount) {
      winner = value;
      winnerCount = count;
    } else if (
      count === winnerCount &&
      winner !== undefined &&
      (tieBreak === "smaller" ? value < winner : value > winner)
    ) {
      winner = value;
    }
  }
  return winner;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Apply the honest-metadata overlay to configured synthetic tier rows via a
 * shallow copy. Rows are never reordered, removed or added; unconfigured rows
 * keep their original object identity.
 */
export function overlaySyntheticTierMetadata(
  rows: Array<Record<string, unknown>>,
  config: ManifestCompatConfig = loadManifestCompatConfig()
): Array<Record<string, unknown>> {
  const tiers = config.syntheticTiers;
  if (!tiers || Object.keys(tiers).length === 0) return rows;

  return rows.map((row) => {
    const id = typeof row.id === "string" ? row.id : undefined;
    const tier = id !== undefined ? tiers[id] : undefined;
    if (!tier) return row;

    const contextVotes: number[] = [];
    const outputVotes: number[] = [];
    let unresolved = 0;
    for (const memberId of tier.members ?? []) {
      const member = rows.find((candidate) => candidate.id === memberId);
      const context = member ? knownLimit(member[CONTEXT_FIELD]) : undefined;
      const output = member ? knownLimit(member[OUTPUT_FIELD]) : undefined;
      if (context === undefined && output === undefined) {
        // Absent, uncatalogued or non-numeric: abstain rather than vote "no".
        unresolved++;
        continue;
      }
      if (context !== undefined) contextVotes.push(context);
      if (output !== undefined) outputVotes.push(output);
    }
    const coverage = unresolved === 0 ? "complete" : "partial";

    // Media tiers have no chat context window / max output tokens in either shape.
    const isMedia = tier.outputModality === "image" || tier.outputModality === "video";
    const contextValue = isMedia
      ? undefined
      : mode(contextVotes, "smaller") ?? fallbackFor(tier, "context");
    const outputValue = isMedia
      ? undefined
      : mode(outputVotes, "larger") ?? fallbackFor(tier, "output");

    const overlay: Record<string, unknown> = { ...row };
    overlay.synthetic = true;
    overlay.features = ["router"];
    delete overlay.input_modalities;
    delete overlay.max_output; // legacy single-shape field; publish the OmniRoute shape instead

    if (contextValue === undefined) delete overlay[CONTEXT_FIELD];
    else overlay[CONTEXT_FIELD] = contextValue;
    if (outputValue === undefined) delete overlay[OUTPUT_FIELD];
    else overlay[OUTPUT_FIELD] = outputValue;
    overlay.capabilities_coverage = coverage;

    // Merge into any existing capabilities object so unrelated Manifest fields
    // (reasoning, supported_endpoints, …) survive the overlay.
    const capabilities: Record<string, unknown> = isRecord(row.capabilities)
      ? { ...row.capabilities }
      : {};
    if (contextValue === undefined) delete capabilities[NESTED_CONTEXT_FIELD];
    else capabilities[NESTED_CONTEXT_FIELD] = contextValue;
    if (outputValue === undefined) delete capabilities[NESTED_OUTPUT_FIELD];
    else capabilities[NESTED_OUTPUT_FIELD] = outputValue;
    capabilities.capabilities_coverage = coverage;
    capabilities.unresolved_chain_members = unresolved;
    capabilities.synthetic = true;
    capabilities.features = ["router"];
    delete capabilities.input_modalities; // a router cannot assert it has no image input
    overlay.capabilities = capabilities;

    return overlay;
  });
}
