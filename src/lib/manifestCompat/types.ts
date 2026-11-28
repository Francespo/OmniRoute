/**
 * Types for the Manifest-staging compatibility layer.
 *
 * Every feature in this tree is opt-in: with an empty/missing config the hooks
 * installed in the upstream code are no-ops and OmniRoute behaves exactly as it
 * does without this fork.
 *
 * Key ids are OmniRoute connection key ids (`primary`, `extra_0`, …). Manifest's
 * human key labels do not exist in OmniRoute; map labels to these ids when you
 * migrate the rule configuration.
 */

export interface KeyRotationRules {
  /** Ordered key ids used when neither a provider nor a model rule matches. */
  default?: string[];
  /** Provider-scoped overrides (provider id or alias). */
  providers?: Record<string, string[]>;
  /** Model-scoped overrides; these win over provider and default rules. */
  models?: Record<string, string[]>;
}

export interface CatalogVariantConfig {
  /** Only these model ids may appear (empty means all). */
  include?: string[];
  /** These model ids are always removed, even when included. */
  exclude?: string[];
}

export interface EgressPolicy {
  /** Provider id or alias the policy applies to. */
  provider: string;
  /** Optional model id; when absent the policy applies to every model of the provider. */
  model?: string;
  /** Only US egress is modelled; the resolver is fail-closed for unknown regions. */
  region: "US";
  /** Proxy id in the OmniRoute proxy registry that must carry the traffic. */
  proxyId?: string;
  /** Fallback gateway base URL for installations that do not use the proxy registry. */
  baseUrl?: string;
  /** Extra headers the US gateway requires (e.g. x-opencode-key). */
  headers?: Record<string, string>;
}

export interface SyntheticTierMetadata {
  /** Concrete model ids the synthetic tier may route to. */
  members: string[];
  /** Conservative context window used when no member votes. */
  contextWindow?: number;
  /** Conservative max output used when no member votes. */
  maxOutput?: number;
  /**
   * Output modality of a tier routed to media generation. Image/video tiers
   * publish no chat context window or max output tokens (in either shape).
   */
  outputModality?: "text" | "image" | "video";
}

export interface OpencodeIdentityConfig {
  /** Forward a real caller's OpenCode identity instead of synthesising one. */
  forwardRealCaller?: boolean;
  /** Skip OpenCode free-tier routes for callers that are not OpenCode clients. */
  skipFreeTierForNonOpencode?: boolean;
}

export interface AsyncTasksConfig {
  /** Emit and accept Manifest-style audio task objects / poll endpoints. */
  audio?: boolean;
  /** Emit and accept Manifest-style video task objects / poll endpoints. */
  videos?: boolean;
  /** TTL for stored task objects (default 24h). */
  ttlSeconds?: number;
}

/**
 * A5 curated model pool. Stored in a dedicated `key_value` namespace (not in the
 * JSON compatibility config): the management API owns these lists, while the
 * static `catalogVariants` rules stay the fallback when no selection exists.
 */
export interface ModelCatalogConfig {
  /** Model ids injected as the include set of the `synthetic-pool` variant. */
  pool_model_ids: string[];
  /** Provider ids that keep rows in the `synthetic-providers` variant. */
  custom_provider_ids: string[];
}

/** Bounds shared by the zod route schema and the storage normalizer. */
export const MODEL_CATALOG_MAX_ENTRIES = 1000;
export const MODEL_CATALOG_MAX_ENTRY_CHARS = 512;

export interface ManifestCompatConfig {
  version?: 1;
  keyRotationRules?: KeyRotationRules;
  catalogVariants?: Record<string, CatalogVariantConfig>;
  egressPolicies?: EgressPolicy[];
  syntheticTiers?: Record<string, SyntheticTierMetadata>;
  opencodeIdentity?: OpencodeIdentityConfig;
  asyncTasks?: AsyncTasksConfig;
  /**
   * Optional curated selection mirrored from the management API. The JSON file
   * remains the fallback for variants that have no stored selection.
   */
  modelCatalog?: Partial<ModelCatalogConfig>;
}
