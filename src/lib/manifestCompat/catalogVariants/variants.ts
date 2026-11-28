/**
 * Scoped catalog variants for the Manifest compatibility layer.
 *
 * A caller asks for a variant with `?manifest_variant=<name>`. The full catalog
 * is still built by the normal `/v1/models` loader (auth, per-key filtering and
 * caching unchanged); this module only narrows the resulting rows. Operators
 * opt in per variant through `catalogVariants` in the compatibility config —
 * with no config every variant is a no-op.
 */

import {
  CATALOG_DISCOVERY_PARAMS,
  filterCatalogModels,
  hasCatalogDiscoveryParams,
  parseCatalogDiscoveryQuery,
  type CatalogDiscoveryFilters,
} from "@/app/api/v1/models/catalogFilters";
import {
  applyCatalogPage,
  catalogJsonResponse,
  parseCatalogPage,
} from "@/app/api/v1/models/catalogPagination";
import {
  loadManifestCompatConfig,
  resolveCatalogOwner,
  resolveModelCatalogSelection,
} from "@/lib/manifestCompat/config";
import type {
  CatalogVariantConfig,
  ManifestCompatConfig,
  ModelCatalogConfig,
} from "@/lib/manifestCompat/types";

import { buildErrorBody } from "@omniroute/open-sse/utils/error";

const VARIANT_PARAM = "manifest_variant";
const VARIANT_PATTERN = /^[a-z0-9-]{1,64}$/;

/** Headers derived from the body we are replacing; they must not be copied over. */
const RECOMPUTED_HEADERS = new Set(["content-length", "content-type", "content-encoding", "etag"]);

/** Headers describing the caller's request framing, not its identity/auth. */
const REQUEST_FRAMING_HEADERS = ["content-length", "content-type", "transfer-encoding"];

/**
 * Mirrors `isCodexModelCatalogClient` in src/app/api/v1/models/catalogRequest.ts
 * (the rule applied by catalogResponse.ts when it adds `models: []`). Kept local
 * so this pure module does not import the auth/DB graph behind that helper.
 */
function isCodexModelCatalogClient(request: Request): boolean {
  const headers = request.headers;
  const originator = headers.get("originator")?.toLowerCase() ?? "";
  if (originator.startsWith("codex")) return true;
  const userAgent = headers.get("user-agent")?.toLowerCase() ?? "";
  return userAgent.startsWith("codex");
}

export function parseManifestVariant(searchParams: URLSearchParams): string | null {
  const raw = searchParams.get(VARIANT_PARAM);
  if (raw == null) return null;
  const value = raw.trim();
  return VARIANT_PATTERN.test(value) ? value : null;
}

/** Curated selection injected by the management API (never persisted as rows). */
export type CatalogSelection = { config: ModelCatalogConfig; stored: boolean };

/** Provider ids a catalog row can answer to, used by `synthetic-providers`. */
function rowProviderIds(row: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim()) ids.push(value.trim().toLowerCase());
  };
  for (const key of ["provider", "provider_id", "providerId", "owned_by", "ownedBy"]) {
    push(row?.[key]);
  }
  if (typeof row?.id === "string") {
    const slash = row.id.indexOf("/");
    if (slash > 0) push(row.id.slice(0, slash));
  }
  return [...new Set(ids)];
}

/**
 * Narrow catalog rows for a configured variant. `include` is a whitelist of
 * model ids (empty means every id), `exclude` always wins. A stored A5 selection
 * injects ids for `synthetic-pool` (as the include set) and `synthetic-providers`
 * (as a provider predicate); `synthetic` keeps its static-only behaviour.
 * Every stage only removes rows — ids are never invented or added.
 */
export function filterCatalogByVariant(
  rows: Array<Record<string, unknown>>,
  variant: string,
  config: ManifestCompatConfig = loadManifestCompatConfig(),
  selection: CatalogSelection | null = null
): Array<Record<string, unknown>> {
  const variants = config?.catalogVariants;
  const rawRule = variants && typeof variants === "object" ? variants[variant] : undefined;
  const rule: CatalogVariantConfig | undefined =
    rawRule && typeof rawRule === "object" ? rawRule : undefined;

  const include = new Set<string>(Array.isArray(rule?.include) ? rule!.include : []);
  const exclude = new Set<string>(Array.isArray(rule?.exclude) ? rule!.exclude : []);

  // A stored row is the authoritative selection; with no row the existing static
  // `catalogVariants` rules remain the fallback. An empty stored list is treated
  // as "no selection" so it can never blank a catalog by accident.
  const stored = selection?.stored === true;
  if (stored && variant === "synthetic-pool" && selection!.config.pool_model_ids.length > 0) {
    include.clear();
    for (const id of selection!.config.pool_model_ids) include.add(id);
  }
  const providers = new Set<string>();
  if (stored && variant === "synthetic-providers") {
    for (const id of selection!.config.custom_provider_ids) providers.add(id.toLowerCase());
  }

  if (include.size === 0 && exclude.size === 0 && providers.size === 0) return rows;

  return rows.filter((row) => {
    const id = row && typeof row.id === "string" ? row.id : null;
    if (id !== null && exclude.has(id)) return false;
    if (include.size > 0 && (id === null || !include.has(id))) return false;
    if (providers.size > 0 && !rowProviderIds(row).some((provider) => providers.has(provider))) {
      return false;
    }
    return true;
  });
}

/** Load the catalog without the variant/paging params, keeping the caller's headers. */
function buildVariantCatalogRequest(request: Request): Request {
  const url = new URL(request.url);
  for (const name of [VARIANT_PARAM, "limit", "after", ...CATALOG_DISCOVERY_PARAMS]) {
    url.searchParams.delete(name);
  }
  const headers = new Headers(request.headers);
  for (const name of REQUEST_FRAMING_HEADERS) headers.delete(name);
  return new Request(url.toString(), { method: "GET", headers });
}

function nonRecomputedHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    if (!RECOMPUTED_HEADERS.has(key.toLowerCase())) headers[key] = value;
  });
  return headers;
}

/**
 * GET /v1/models with `?manifest_variant=…`: load the unpaged catalog through
 * the normal loader, apply the variant filter, then re-apply the caller's paging.
 * Returns null (no side effects) when the request has no usable variant, so the
 * normal route behaviour is untouched for every other caller.
 */
export async function getVariantCatalogResponse(
  request: Request,
  loadCatalog: (r: Request) => Promise<Response>
): Promise<Response | null> {
  const searchParams = new URL(request.url).searchParams;
  const variant = parseManifestVariant(searchParams);
  if (!variant) return null;

  // Validate discovery params before loading the catalog, exactly like the
  // normal filtered route: a bad value is a 400 for both paths.
  let discovery: CatalogDiscoveryFilters | null = null;
  if (hasCatalogDiscoveryParams(searchParams)) {
    const parsed = parseCatalogDiscoveryQuery(searchParams);
    if (parsed.ok === false) {
      return Response.json(buildErrorBody(400, parsed.message), { status: 400 });
    }
    discovery = parsed.value;
  }

  const response = await loadCatalog(buildVariantCatalogRequest(request));
  if (response.status !== 200) return response;

  const body = (await response.json()) as { data?: unknown } & Record<string, unknown>;
  const rows = Array.isArray(body?.data) ? (body.data as Array<Record<string, unknown>>) : [];
  // Variant scope first (static rules + any stored curated selection), then the
  // same discovery predicates the normal filtered route uses. Each stage can
  // only remove rows.
  let narrowed = filterCatalogByVariant(
    rows,
    variant,
    loadManifestCompatConfig(),
    resolveModelCatalogSelection(resolveCatalogOwner(request))
  );
  if (discovery) narrowed = filterCatalogModels(narrowed, discovery);

  const page = parseCatalogPage(request);
  const paged = applyCatalogPage(narrowed, page);

  const filtered: Record<string, unknown> = { object: "list", data: paged.models };
  if (page.limit != null || page.after) {
    filtered.has_more = paged.hasMore;
    if (paged.lastId) filtered.last_id = paged.lastId;
  }
  // Same Codex CLI envelope rule as catalogResponse.ts: its catalog refresh
  // requires a top-level `models` array; keep it empty so codex retains its
  // built-in per-model agent instructions.
  if (isCodexModelCatalogClient(request)) filtered.models = [];
  return catalogJsonResponse(filtered, nonRecomputedHeaders(response));
}
