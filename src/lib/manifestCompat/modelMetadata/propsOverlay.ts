/**
 * A12 — opt-in live `/props` metadata overlay on the `/v1/models` tail.
 *
 * Port of Manifest staging's custom-provider live metadata contract. When the
 * operator config field `liveProviderMetadata` is absent/disabled (or has no
 * safe base URL) this is a strict no-op: the input array is returned as-is.
 * The shared `ManifestCompatConfig` type is owned by another lane, so the field
 * is read through a local `unknown` guard in `liveProviderConfig.ts`; nothing
 * here depends on whether that type has been updated yet.
 *
 * Merge rules:
 *  - rows are only copied, never added, removed or reordered;
 *  - `/models` is per-model and keyed by lowercased id + aliases; those facts
 *    beat `/props` facts for the same model;
 *  - `/props` context/modalities apply only to that single reported model or
 *    to a row matching `default_generation_settings.model_alias`;
 *  - tools are a process-level union (any `/models` tool capability or props
 *    `supports_tools` marks every matched row `capabilities.tool_calling`);
 *  - streaming is always advertised on matched rows;
 *  - the top-level OmniRoute fields and the nested Manifest `capabilities`
 *    shape are both updated, preserving unrelated capability fields.
 */

import { loadManifestCompatConfig } from "@/lib/manifestCompat/config";
import type { ManifestCompatConfig } from "@/lib/manifestCompat/types";

import {
  buildLiveProbeUrls,
  readLiveProviderConfig,
  type LiveProbeUrls,
  type LiveProviderCompatibleConfig,
} from "./liveProviderConfig";
import { getLiveEngineSnapshot } from "./liveProviderFetch";
import type { LiveEngineSnapshot, LiveModelFacts, LivePropsFacts } from "./liveProviderParse";

export { clearLiveProviderProbeCache } from "./liveProviderFetch";
export { buildLiveProbeUrls } from "./liveProviderConfig";

export interface LiveOverlayDeps {
  /** Injectable clock for deterministic TTL tests. */
  now?: () => number;
  /**
   * Optional operator/connection-derived base URL override. A future catalog
   * caller that has provider-node data can pass it here; every URL is still
   * validated by `buildLiveProbeUrls`. Never derived from the request Host.
   */
  baseUrls?: string[];
}

interface RowPatch {
  context?: number;
  inputModalities?: string[];
  tools: boolean;
  modelAlias?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Lowercased id + aliases, matching how /models entries are keyed. */
function catalogRowKeys(row: Record<string, unknown>): Set<string> {
  const keys = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string" || value.trim() === "") return;
    keys.add(value.trim().toLowerCase());
  };
  add(row.id);
  if (Array.isArray(row.aliases)) row.aliases.forEach(add);
  add(row.alias);
  return keys;
}

function matchModelFacts(
  snapshot: LiveEngineSnapshot,
  keys: Set<string>
): LiveModelFacts | undefined {
  return snapshot.models.find((model) => model.keys.some((key) => keys.has(key)));
}

function propsApplies(
  snapshot: LiveEngineSnapshot,
  keys: Set<string>,
  modelMatched: boolean
): LivePropsFacts | undefined {
  const props = snapshot.props;
  if (!props) return undefined;
  // An explicit alias targets exactly that catalog row, even when it is not
  // among the /models entries. Otherwise props may only enrich the one model
  // the engine reported — never every row in the catalog.
  if (props.modelAlias !== undefined) return keys.has(props.modelAlias) ? props : undefined;
  return snapshot.models.length === 1 && modelMatched ? props : undefined;
}

/** Copy a row with the overlay; unmatched rows keep their object identity. */
function withLiveFacts(row: Record<string, unknown>, patch: RowPatch): Record<string, unknown> {
  const next: Record<string, unknown> = { ...row };
  if (patch.context !== undefined) next.context_length = patch.context;
  if (patch.inputModalities && patch.inputModalities.length > 0) {
    next.input_modalities = [...patch.inputModalities];
  }

  const capabilities: Record<string, unknown> = isRecord(row.capabilities)
    ? { ...row.capabilities }
    : {};
  if (patch.context !== undefined) capabilities.context_window = patch.context;
  if (patch.tools) {
    capabilities.tool_calling = true;
    capabilities.supports_tools = true;
  }
  // Manifest contract: streaming is always advertised for a live-matched model.
  capabilities.stream = true;
  if (patch.inputModalities && patch.inputModalities.length > 0) {
    capabilities.input_modalities = [...patch.inputModalities];
  }
  if (patch.modelAlias !== undefined) capabilities.model_alias = patch.modelAlias;
  next.capabilities = capabilities;
  return next;
}

/**
 * Apply the live overlay. Called once in `catalogResponse.ts` after enrichment
 * and before the page is cut, so paged and unpaged responses agree.
 */
export async function overlayLiveProviderMetadata(
  rows: Array<Record<string, unknown>>,
  config: LiveProviderCompatibleConfig | ManifestCompatConfig = loadManifestCompatConfig(),
  deps: LiveOverlayDeps = {}
): Promise<Array<Record<string, unknown>>> {
  const live = readLiveProviderConfig(config as LiveProviderCompatibleConfig);
  if (!live || rows.length === 0) return rows;

  let probes: LiveProbeUrls[] = live.probes;
  if (deps.baseUrls?.length) {
    probes = [];
    for (const baseUrl of deps.baseUrls) {
      try {
        probes.push(buildLiveProbeUrls(baseUrl));
      } catch {
        // An invalid/unverifiable override target is skipped, never probed.
      }
    }
    if (probes.length === 0) return rows;
  }

  const snapshots = (
    await Promise.all(probes.map((probe) => getLiveEngineSnapshot(probe, live, deps.now)))
  ).filter((snapshot): snapshot is LiveEngineSnapshot => snapshot !== null);
  if (snapshots.length === 0) return rows;

  // Tools are a process-level union across every configured engine.
  const processTools = snapshots.some((snapshot) => snapshot.processTools);

  return rows.map((row) => {
    const keys = catalogRowKeys(row);
    if (keys.size === 0) return row;

    const patch: RowPatch = { tools: processTools };
    let matched = false;
    for (const snapshot of snapshots) {
      const model = matchModelFacts(snapshot, keys);
      const props = propsApplies(snapshot, keys, model !== undefined);
      if (!model && !props) continue;
      matched = true;

      // First matching engine wins; /models facts beat /props facts.
      if (patch.context === undefined) {
        patch.context = model?.context ?? props?.context;
      }
      if (patch.inputModalities === undefined) {
        const modalities =
          model?.inputModalities?.length ? model.inputModalities : props?.inputModalities;
        if (modalities && modalities.length > 0) patch.inputModalities = [...modalities];
      }
      if (patch.modelAlias === undefined && props?.modelAlias !== undefined) {
        patch.modelAlias = props.modelAlias;
      }
      if (model?.tools === true || props?.supportsTools === true) patch.tools = true;
    }
    return matched ? withLiveFacts(row, patch) : row;
  });
}
