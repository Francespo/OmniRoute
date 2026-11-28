import type { RegistryEntry } from "../../shared.ts";
import { buildOpenAiCompatibleRegistryEntry } from "../../shared.ts";

// PrismML is an OpenAI-compatible llama.cpp fork (default port 8080) that
// serves bonsai models (bonsai, bonsai-27b). It can run locally or on a
// Tailscale/remote host: remote hosts are supplied through the connection's
// base URL and remain governed by the existing provider-node host policy —
// this entry does not change that policy.
//
// No static catalogue: the running engine's /v1/models is the source of truth.
export const prismmlProvider: RegistryEntry = buildOpenAiCompatibleRegistryEntry({
  id: "prismml",
  alias: "prismml",
  baseUrl: "http://127.0.0.1:8080/v1",
  modelsUrl: "http://127.0.0.1:8080/v1/models",
  passthroughModels: true,
  defaultContextLength: 32768,
  models: [],
});
