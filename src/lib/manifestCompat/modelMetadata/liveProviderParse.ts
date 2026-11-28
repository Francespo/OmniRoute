/**
 * A12 — pure parsers for the Manifest custom-provider live metadata contract.
 *
 * Nothing here fetches or mutates catalog rows. `/models` facts are per-model
 * and keyed by lowercased id + aliases; `/props` is a process-level settings
 * object and is only parsed when `default_generation_settings` really is an
 * object. Unknown/absent fields abstain — no fabricated defaults.
 */

const TOOL_CAPABILITY_TOKENS = new Set(["tools", "tool_calls", "function_calling"]);

export interface LiveModelFacts {
  /** Lowercased id + aliases. */
  keys: string[];
  context?: number;
  inputModalities?: string[];
  /** `true` only when the model explicitly advertises a tool capability. */
  tools?: boolean;
}

export interface LivePropsFacts {
  context?: number;
  supportsTools?: boolean;
  inputModalities?: string[];
  modelAlias?: string;
}

export interface LiveEngineSnapshot {
  models: LiveModelFacts[];
  props: LivePropsFacts | null;
  /** Process-level union: any /models tool fact OR props.supports_tools. */
  processTools: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Only a real, positive, finite number is a window we are willing to publish. */
function knownLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function firstLimit(...values: unknown[]): number | undefined {
  for (const value of values) {
    const limit = knownLimit(value);
    if (limit !== undefined) return limit;
  }
  return undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") continue;
    const normalized = item.trim().toLowerCase();
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function readToolCapability(entry: Record<string, unknown>): boolean | undefined {
  const sources: unknown[] = [entry.capability, entry.capabilities, entry.features];
  for (const source of sources) {
    if (typeof source === "string") {
      if (TOOL_CAPABILITY_TOKENS.has(source.trim().toLowerCase())) return true;
      continue;
    }
    if (Array.isArray(source)) {
      if (
        source.some(
          (item) => typeof item === "string" && TOOL_CAPABILITY_TOKENS.has(item.trim().toLowerCase())
        )
      ) {
        return true;
      }
      continue;
    }
    if (isRecord(source)) {
      for (const token of TOOL_CAPABILITY_TOKENS) {
        if (source[token] === true || source[token.replace("_", "")] === true) return true;
      }
      if (source.tool_calling === true || source.supports_tools === true) return true;
    }
  }
  if (
    entry.tools === true ||
    entry.tool_calling === true ||
    entry.toolCalls === true ||
    entry.supports_tools === true
  ) {
    return true;
  }
  return undefined;
}

/**
 * Parse an OpenAI-style `/models` (or `{base}/v1/models`) payload. Accepts both
 * `data` and `models` arrays; a non-object payload, or one without an array, is
 * a parse failure (null) so the caller leaves stored values untouched.
 */
export function parseLiveModels(payload: unknown): LiveModelFacts[] | null {
  if (!isRecord(payload)) return null;
  const raw = Array.isArray(payload.data) ? payload.data : payload.models;
  if (!Array.isArray(raw)) return null;

  const facts: LiveModelFacts[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    const keys = [id, ...stringList(item.aliases), ...stringList([item.alias])].map((key) =>
      key.toLowerCase()
    );
    const architecture = isRecord(item.architecture) ? item.architecture : null;
    const meta = isRecord(item.meta) ? item.meta : null;
    const fact: LiveModelFacts = {
      keys: [...new Set(keys.filter(Boolean))],
      context: firstLimit(
        item.context_length,
        item.loaded_context_length,
        meta?.n_ctx,
        item.max_context_length
      ),
      inputModalities: stringList(architecture?.input_modalities),
      tools: readToolCapability(item),
    };
    facts.push(fact);
  }
  return facts;
}

/**
 * Parse `/props`. ONLY `default_generation_settings` being an object makes the
 * payload meaningful; a well-formed JSON response without it simply contributes
 * no props facts (null), while a fetch/JSON failure is detected by the caller.
 */
export function parseLiveProps(payload: unknown): LivePropsFacts | null {
  if (!isRecord(payload)) return null;
  const settings = payload.default_generation_settings;
  if (!isRecord(settings)) return null;

  const caps = isRecord(settings.chat_template_caps) ? settings.chat_template_caps : null;
  const modalities = isRecord(settings.modalities) ? settings.modalities : null;
  const inputModalities: string[] = ["text"];
  if (modalities?.vision === true && !inputModalities.includes("image")) {
    inputModalities.push("image");
  }
  if (modalities?.audio === true) inputModalities.push("audio");
  if (modalities?.video === true) inputModalities.push("video");

  return {
    context: knownLimit(settings.n_ctx),
    supportsTools: typeof caps?.supports_tools === "boolean" ? caps.supports_tools : undefined,
    inputModalities,
    modelAlias:
      typeof settings.model_alias === "string" && settings.model_alias.trim() !== ""
        ? settings.model_alias.trim().toLowerCase()
        : undefined,
  };
}

export function buildEngineSnapshot(
  models: LiveModelFacts[] | null,
  props: LivePropsFacts | null
): LiveEngineSnapshot | null {
  // A failed/invalid `/models` payload invalidates the whole snapshot: fail-soft
  // leaves the catalog rows untouched rather than half-applying a contract.
  // A valid `/props` response with no `default_generation_settings` is not a
  // failure — it simply contributes no props facts.
  if (models === null) return null;
  return {
    models,
    props,
    processTools: models.some((model) => model.tools === true) || props?.supportsTools === true,
  };
}
