/**
 * Pure helpers for the A7 US-egress management surface.
 *
 * Rows are derived ONLY from the compatibility config plus data already in the
 * process (native catalog options, cached provider connections, proxy registry
 * metadata). Nothing here performs an outbound provider call. The PATCH writer
 * replaces just `egressPolicies` in the JSON config with an atomic rename and
 * drops the loader's mtime cache afterwards.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

import {
  clearManifestCompatConfigCache,
  loadManifestCompatConfig,
  manifestCompatConfigPath,
} from "@/lib/manifestCompat/config";
import type { EgressPolicy, ManifestCompatConfig } from "@/lib/manifestCompat/types";
import type { ModelCatalogOptions } from "@/lib/manifestCompat/catalogVariants/options";

export const egressModelsQuerySchema = z
  .object({
    provider: z.string().trim().min(1).max(256).optional(),
    authType: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

/**
 * `authType` is used only to narrow which provider connections are relevant;
 * it is never persisted. EgressPolicy has no auth-type field by design.
 */
export const egressModelPatchSchema = z
  .object({
    provider: z.string().trim().min(1).max(256),
    model: z.string().trim().min(1).max(512),
    egress: z.enum(["direct", "us"]),
    authType: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export type EgressModelPatch = z.infer<typeof egressModelPatchSchema>;

export type EgressModelRow = {
  model: string;
  display_name: string;
  /** The operator supplied an enforceable US target for this provider/model. */
  supports_us_egress: boolean;
  /** The named target exists in the registry (or is a configured base URL). */
  us_egress_available: boolean;
  egress: "direct" | "us";
  /** An exact model-scoped policy exists (as opposed to a provider-wide rule). */
  explicit: boolean;
};

export class EgressPatchError extends Error {
  constructor(
    readonly status: 400,
    message: string
  ) {
    super(message);
    this.name = "EgressPatchError";
  }
}

function qualified(provider: string, model: string): string {
  return model.includes("/") ? model : `${provider}/${model}`;
}

/** A policy's model can be bare or already qualified; match both spellings. */
function policyMatchesModel(policy: EgressPolicy, provider: string, bare: string): boolean {
  if (policy.model === undefined) return false;
  return (
    policy.model === bare ||
    policy.model === qualified(provider, bare) ||
    policy.model === `${provider}/${bare}`
  );
}

function hasTarget(policy: EgressPolicy | undefined): boolean {
  return Boolean(
    policy && (policy.baseUrl?.trim() || policy.proxyId?.trim())
  );
}

export type EgressRowOptions = {
  /** Registry proxy ids that exist and are active — never proxy credentials. */
  availableProxyIds?: ReadonlySet<string>;
  /** Provider ids whose cached connections match the `authType` query filter. */
  providers?: ReadonlySet<string>;
};

function providersForModel(model: string, config: ManifestCompatConfig): string[] {
  const slash = model.indexOf("/");
  const idProvider = slash > 0 ? model.slice(0, slash) : null;
  const bare = slash > 0 ? model.slice(slash + 1) : model;
  const configured = (config.egressPolicies ?? []).flatMap((policy) => {
    if (policy.provider === model || policy.provider === idProvider) return [policy.provider];
    if (policyMatchesModel(policy, policy.provider, bare) || policy.model === model) {
      return [policy.provider];
    }
    return [];
  });
  return [...new Set([...(idProvider ? [idProvider] : []), ...configured])];
}

function displayName(model: string): string {
  const slash = model.lastIndexOf("/");
  const bare = slash > 0 ? model.slice(slash + 1) : model;
  return bare.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Build one row per visible model. Provider-wide policies expand to the native
 * catalog rows of that provider; explicitly configured models stay visible even
 * when the native catalog does not list them (operator migration case).
 */
export function deriveEgressModelRows(
  config: ManifestCompatConfig,
  options: ModelCatalogOptions,
  filters: EgressRowOptions = {}
): EgressModelRow[] {
  const catalog = new Set(options.model_ids);
  const candidates = new Set<string>(catalog);
  for (const policy of config.egressPolicies ?? []) {
    if (policy.model !== undefined) {
      candidates.add(qualified(policy.provider, policy.model));
    } else {
      for (const model of catalog) {
        if (model.startsWith(`${policy.provider}/`) || model === policy.provider) {
          candidates.add(model);
        }
      }
    }
  }

  const rows: EgressModelRow[] = [];
  for (const model of candidates) {
    const providers = providersForModel(model, config);
    const provider = providers[0];
    if (filters.providers && !providers.some((p) => filters.providers!.has(p))) continue;
    let matched: EgressPolicy | undefined;
    let explicit = false;
    for (const candidateProvider of providers) {
      const bare = model.slice(model.indexOf("/") + 1);
      const exact = (config.egressPolicies ?? []).find(
        (policy) =>
          policy.provider === candidateProvider && policyMatchesModel(policy, candidateProvider, bare)
      );
      if (exact) {
        explicit = true;
        matched = exact;
        break;
      }
      matched ??= (config.egressPolicies ?? []).find(
        (policy) => policy.provider === candidateProvider && policy.model === undefined
      );
    }

    const supportsUsEgress = hasTarget(matched);
    const available = supportsUsEgress
      ? Boolean(
          matched!.baseUrl?.trim() ||
            (matched!.proxyId && filters.availableProxyIds?.has(matched!.proxyId))
        )
      : false;
    rows.push({
      model,
      display_name: displayName(model),
      supports_us_egress: supportsUsEgress,
      us_egress_available: available,
      egress: matched && available ? "us" : "direct",
      explicit,
    });
  }

  return rows.sort((a, b) => a.model.localeCompare(b.model));
}

/** Resolve an operator-supplied provider/model against native catalog data. */
export function resolvePatchTarget(
  patch: EgressModelPatch,
  options: ModelCatalogOptions
): { provider: string; bareModel: string; model: string } {
  const wantedProvider = patch.provider.trim().toLowerCase();
  const canonicalProvider =
    options.provider_ids.find((id) => id.toLowerCase() === wantedProvider) ?? wantedProvider;
  if (!options.provider_ids.some((id) => id.toLowerCase() === wantedProvider)) {
    throw new EgressPatchError(400, `Unknown provider: ${patch.provider}`);
  }

  const rawModel = patch.model.trim();
  const slash = rawModel.indexOf("/");
  const bareModel = slash > 0 ? rawModel.slice(slash + 1) : rawModel;
  if (slash > 0 && rawModel.slice(0, slash).toLowerCase() !== canonicalProvider.toLowerCase()) {
    throw new EgressPatchError(400, `Model ${patch.model} does not belong to provider ${patch.provider}`);
  }
  const canonicalModel = options.model_ids.find(
    (id) => id.toLowerCase() === qualified(canonicalProvider, bareModel).toLowerCase()
  );
  if (!canonicalModel) {
    throw new EgressPatchError(400, `Unknown model for provider ${patch.provider}: ${patch.model}`);
  }
  return { provider: canonicalProvider, bareModel, model: canonicalModel };
}

/**
 * Apply a direct/us toggle. `us` reuses an existing enforceable policy target
 * (exact rule first, then the provider-wide rule); it never invents one.
 * `direct` removes the exact and the provider-wide rules so the resolver cannot
 * inherit a US policy for the toggled model.
 */
export function applyEgressModelPatch(
  config: ManifestCompatConfig,
  patch: EgressModelPatch,
  options: ModelCatalogOptions
): ManifestCompatConfig {
  const { provider, bareModel, model } = resolvePatchTarget(patch, options);
  const policies = config.egressPolicies ?? [];
  const exact = policies.find(
    (policy) => policy.provider === provider && policyMatchesModel(policy, provider, bareModel)
  );
  const providerWide = policies.find(
    (policy) => policy.provider === provider && policy.model === undefined
  );

  let next: EgressPolicy[];
  if (patch.egress === "direct") {
    next = policies.filter(
      (policy) =>
        !(
          policy.provider === provider &&
          (policy.model === undefined || policyMatchesModel(policy, provider, bareModel))
        )
    );
  } else {
    const source = hasTarget(exact) ? exact : providerWide;
    if (!hasTarget(source)) {
      // Fail closed: a US egress row needs a configured baseUrl/proxyId.
      // The request body never carries a target, so there is nothing to invent.
      throw new EgressPatchError(
        400,
        `No US egress target is configured for ${model}; set baseUrl or proxyId in the compatibility config first`
      );
    }
    const target = source!;
    const updated: EgressPolicy = {
      provider,
      model: bareModel,
      region: "US",
      ...(target.proxyId ? { proxyId: target.proxyId } : {}),
      ...(target.baseUrl ? { baseUrl: target.baseUrl } : {}),
      // Target headers are deliberately NOT copied: the PATCH body carries no
      // credentials and this writer must never persist a secret.
    };
    next = policies.some((policy) => policy === exact)
      ? policies.map((policy) => (policy === exact ? { ...updated } : policy))
      : [...policies, updated];
  }

  return { ...config, egressPolicies: next };
}

/** Atomic config write: temp file in the same directory + rename, then cache drop. */
export function saveEgressConfig(config: ManifestCompatConfig): ManifestCompatConfig {
  const file = manifestCompatConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // Nothing to clean up (rename already succeeded or the file was never made).
    }
    throw error;
  }
  clearManifestCompatConfigCache();
  return loadManifestCompatConfig();
}
