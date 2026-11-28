import type { RegistryEntry } from "../../shared.ts";
import { buildOpenAiCompatibleRegistryEntry } from "../../shared.ts";

// Unsloth Studio exposes an OpenAI-compatible /v1 server on port 8888. It can
// run locally or on a Tailscale host — remote hosts are supplied through the
// connection's base URL and remain governed by the existing provider-node host
// policy (unchanged here). Models come from the running engine's /v1/models,
// so no static catalogue is declared.
export const unslothStudioProvider: RegistryEntry = buildOpenAiCompatibleRegistryEntry({
  id: "unsloth-studio",
  alias: "unsloth",
  baseUrl: "http://127.0.0.1:8888/v1",
  modelsUrl: "http://127.0.0.1:8888/v1/models",
  passthroughModels: true,
  defaultContextLength: 32768,
  models: [],
});
