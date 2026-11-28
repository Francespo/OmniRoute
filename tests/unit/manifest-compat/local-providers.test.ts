/**
 * A12 declarative parity for Manifest staging's local/remote engine nodes.
 *
 * Unsloth Studio (local / Tailscale, port 8888) and PrismML (an OpenAI-compatible
 * llama.cpp fork, port 8080, serving bonsai models) must exist in BOTH provider
 * catalogs with matching ids, aliases and loopback defaults. This is a purely
 * declarative addition: no executor code and no new icon asset.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  AI_PROVIDERS,
  getProviderAlias,
  getProviderByAlias,
  resolveProviderId,
} from "@/shared/constants/providers";
import { REGISTRY, getRegistryEntry } from "@omniroute/open-sse/config/providerRegistry.ts";

const EXPECTATIONS = [
  {
    id: "unsloth-studio",
    alias: "unsloth",
    localDefault: "http://127.0.0.1:8888/v1",
    modelsUrl: "http://127.0.0.1:8888/v1/models",
  },
  {
    id: "prismml",
    alias: "prismml",
    localDefault: "http://127.0.0.1:8080/v1",
    modelsUrl: "http://127.0.0.1:8080/v1/models",
  },
] as const;

test("both A12 ids resolve in the canonical catalog and in the runtime registry", () => {
  for (const expected of EXPECTATIONS) {
    const catalog = AI_PROVIDERS[expected.id];
    assert.ok(catalog, `${expected.id} missing from AI_PROVIDERS`);
    assert.equal(catalog.id, expected.id);
    assert.equal(catalog.alias, expected.alias);

    assert.ok(Object.hasOwn(REGISTRY, expected.id), `${expected.id} missing from REGISTRY`);
    const entry = REGISTRY[expected.id];
    assert.equal(entry.id, expected.id);
    assert.equal(entry.alias, expected.alias);
    assert.equal(getRegistryEntry(expected.id), entry);
  }
});

test("aliases resolve in both catalogs", () => {
  for (const expected of EXPECTATIONS) {
    assert.equal(resolveProviderId(expected.alias), expected.id);
    assert.equal(getProviderByAlias(expected.alias)?.id, expected.id);
    assert.equal(getProviderAlias(expected.id), expected.alias);
    assert.equal(getRegistryEntry(expected.alias)?.id, expected.id);
  }
});

test("both entries are OpenAI-compatible passthrough providers on the documented ports", () => {
  for (const expected of EXPECTATIONS) {
    const catalog = AI_PROVIDERS[expected.id];
    assert.equal(catalog.localDefault, expected.localDefault);
    assert.equal(catalog.passthroughModels, true);

    const entry = REGISTRY[expected.id];
    assert.equal(entry.format, "openai");
    assert.equal(entry.executor, "default");
    assert.equal(entry.authType, "apikey");
    assert.equal(entry.baseUrl, expected.localDefault);
    assert.equal(entry.modelsUrl, expected.modelsUrl);
    assert.equal(entry.passthroughModels, true);
    assert.ok(
      typeof entry.defaultContextLength === "number" && entry.defaultContextLength > 0,
      `${expected.id} needs a sensible default context length`
    );
    // Live /v1/models stays the source of truth: no invented static model list.
    assert.deepEqual(entry.models, []);
  }

  // The PrismML bonsai names are documented default aliases, not a static catalog.
  assert.match(AI_PROVIDERS.prismml.authHint, /bonsai/);
  assert.match(AI_PROVIDERS.prismml.authHint, /bonsai-27b/);
});

test("no specialized executor map entry is needed for either provider", () => {
  for (const expected of EXPECTATIONS) {
    assert.equal(REGISTRY[expected.id].executor, "default");
  }

  // Mirror the golden test's source walk so an accidental lazyExecutors addition
  // for these local nodes would fail this focused guard too.
  const sourcePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../open-sse/executors/index.ts"
  );
  const src = fs.readFileSync(sourcePath, "utf8");
  const mapMatch = src.match(/const lazyExecutors[^\n]*= \{([\s\S]*?)\n\};/);
  assert.ok(mapMatch, "lazyExecutors map literal not found in open-sse/executors/index.ts");
  const keys = new Set<string>();
  for (const line of mapMatch![1].split("\n")) {
    const m = line.match(/^\s*(?:"([^"]+)"|([A-Za-z0-9_$-]+)):\s*(?:async )?\(\)\s*=>/);
    if (m) keys.add(m[1] ?? m[2]);
  }
  for (const forbidden of ["unsloth-studio", "unsloth", "prismml", "bonsai"]) {
    assert.equal(keys.has(forbidden), false, `${forbidden} must not get a specialized executor`);
  }
});
