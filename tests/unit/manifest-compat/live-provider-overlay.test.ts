/**
 * A12 — merge contract for the opt-in live provider metadata overlay:
 * context precedence, props alias gating, process-level tool union, modalities,
 * row identity/order and the nested Manifest capabilities merge.
 */

import assert from "node:assert/strict";
import Module from "node:module";
import { after, before, beforeEach, test } from "node:test";

import type { LiveProviderCompatibleConfig } from "@/lib/manifestCompat/modelMetadata/liveProviderConfig";

// The optional wreq-js native runtime is loaded at import time by the proxy
// transport graph behind safeOutboundFetch, and SIGBUSes on some Node builds.
// These tests never use TLS fingerprinting, so stub only that optional runtime
// before loading the real transport.
const originalLoad = (Module as unknown as { _load: (...args: unknown[]) => unknown })._load;
(Module as unknown as { _load: (...args: unknown[]) => unknown })._load = function (
  request: string,
  ...rest: unknown[]
) {
  if (request === "wreq-js") return { createSession: async () => ({}) };
  return originalLoad.call(this, request, ...rest);
};

const { clearLiveProviderProbeCache, overlayLiveProviderMetadata } = await import(
  "@/lib/manifestCompat/modelMetadata/propsOverlay"
);

const originalFetch = globalThis.fetch;

before(() => clearLiveProviderProbeCache());
beforeEach(() => clearLiveProviderProbeCache());
after(() => {
  globalThis.fetch = originalFetch;
  clearLiveProviderProbeCache();
});

function payload(models: unknown, props: unknown): void {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.includes("/models") ? models : props;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
}

function config(baseUrl: string): LiveProviderCompatibleConfig {
  return {
    version: 1,
    liveProviderMetadata: { enabled: true, baseUrl, timeoutMs: 100 },
  };
}

const BASE = "http://127.0.0.1:8201";

test("context precedence: context_length > loaded_context_length > meta.n_ctx > max_context_length", async () => {
  payload(
    {
      data: [
        {
          id: "all-fields",
          context_length: 111111,
          loaded_context_length: 222222,
          meta: { n_ctx: 333333 },
          max_context_length: 444444,
        },
        { id: "loaded", loaded_context_length: 222222, meta: { n_ctx: 333333 } },
        { id: "meta", meta: { n_ctx: 333333 }, max_context_length: 444444 },
        { id: "max", max_context_length: 444444 },
      ],
    },
    {}
  );
  const input = ["all-fields", "loaded", "meta", "max"].map((id) => ({ id }));
  const result = await overlayLiveProviderMetadata(input, config(BASE));
  assert.deepEqual(
    result.map((row) => row.context_length),
    [111111, 222222, 333333, 444444]
  );
  assert.deepEqual(
    result.map((row) => (row.capabilities as Record<string, unknown>).context_window),
    [111111, 222222, 333333, 444444]
  );
});

test("rows are keyed by lowercased id and aliases, with /models facts winning over props", async () => {
  payload(
    {
      data: [
        {
          id: "Engine/Model",
          context_length: 65536,
          architecture: { input_modalities: ["Text"] },
        },
        { id: "other-model" },
      ],
    },
    {
      default_generation_settings: {
        n_ctx: 999999,
        model_alias: "alias-one",
        modalities: { vision: true, video: true },
      },
    }
  );
  const input = [
    { id: "engine/model" },
    { id: "Different", aliases: ["alias-one"] },
    { id: "another" },
  ];
  const result = await overlayLiveProviderMetadata(input, config(BASE));
  assert.equal(result[0].context_length, 65536, "per-model /models context beats props n_ctx");
  assert.deepEqual(result[0].input_modalities, ["text"], "/models modalities beat props");
  assert.equal(result[1].context_length, 999999, "alias-matched row receives props context");
  assert.deepEqual(result[1].input_modalities, ["text", "image", "video"]);
  assert.equal(result[2].context_length, undefined, "unmatched row keeps no live context");
});

test("props context is gated to a single model or an alias-matched entry", async () => {
  payload(
    { data: [{ id: "one" }, { id: "two" }] },
    {
      default_generation_settings: {
        n_ctx: 777777,
        model_alias: "two",
      },
    }
  );
  const input = [{ id: "one" }, { id: "two" }, { id: "other" }];
  const result = await overlayLiveProviderMetadata(input, config(BASE));
  assert.equal(result[0].context_length, undefined, "two models reported: no blanket props context");
  assert.equal(result[1].context_length, 777777, "alias match still receives props context");
  assert.equal((result[1].capabilities as Record<string, unknown>).model_alias, "two");
  assert.equal(result[2].context_length, undefined);

  // With exactly one model, props context applies to that model without an alias.
  payload({ data: [{ id: "one" }] }, { default_generation_settings: { n_ctx: 123456 } });
  clearLiveProviderProbeCache();
  const single = await overlayLiveProviderMetadata([{ id: "one" }], config(BASE));
  assert.equal(single[0].context_length, 123456);
});

test("tools are a process-level union across /models entries and props", async () => {
  payload(
    {
      data: [
        { id: "a", capability: "tools" },
        { id: "b", capability: ["function_calling"] },
        { id: "c" },
      ],
    },
    { default_generation_settings: { chat_template_caps: { supports_tools: true } } }
  );
  const input = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const result = await overlayLiveProviderMetadata(input, config(BASE));
  for (const row of result) {
    const capabilities = row.capabilities as Record<string, unknown>;
    assert.equal(capabilities.tool_calling, true, "tool capability is unioned process-wide");
    assert.equal(capabilities.supports_tools, true);
  }

  // Even without props, one model's capability marks the other matched models.
  payload({ data: [{ id: "a", capabilities: { tool_calls: true } }, { id: "b" }] }, {});
  clearLiveProviderProbeCache();
  const noProps = await overlayLiveProviderMetadata([{ id: "a" }, { id: "b" }], config(BASE));
  assert.equal((noProps[1].capabilities as Record<string, unknown>).tool_calling, true);
});

test("modalities from /models architecture and from props modalities", async () => {
  payload(
    {
      data: [
        {
          id: "rich",
          architecture: { input_modalities: ["text", "image", "AUDIO"] },
        },
        { id: "plain" },
      ],
    },
    {
      default_generation_settings: {
        modalities: { vision: true, audio: false, video: false },
      },
    }
  );
  const input = [{ id: "rich" }, { id: "plain" }, { id: "unmatched" }];
  const result = await overlayLiveProviderMetadata(input, config(BASE));
  assert.deepEqual(result[0].input_modalities, ["text", "image", "audio"]);
  assert.deepEqual((result[0].capabilities as Record<string, unknown>).input_modalities, [
    "text",
    "image",
    "audio",
  ]);
  assert.deepEqual(result[1].input_modalities, undefined, "two models: no blanket props modalities");
  assert.deepEqual(result[2].input_modalities, undefined);
});

test("stream is always advertised on matched rows", async () => {
  payload({ data: [{ id: "a" }, { id: "b" }] }, {});
  const input = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const result = await overlayLiveProviderMetadata(input, config(BASE));
  assert.equal((result[0].capabilities as Record<string, unknown>).stream, true);
  assert.equal((result[1].capabilities as Record<string, unknown>).stream, true);
  assert.equal("capabilities" in result[2], false, "unmatched row is untouched");
});

test("map-only: no added/reordered rows, unmatched rows keep identity, nested capabilities merge", async () => {
  payload(
    { data: [{ id: "matched", capability: "tools" }] },
    { default_generation_settings: { chat_template_caps: { supports_tools: false } } }
  );
  const input: Array<Record<string, unknown>> = [
    {
      id: "matched",
      context_length: 4096,
      note: "keep-me-row",
      capabilities: { reasoning: true, tool_calling: false, extra: "keep-me" },
    },
    { id: "untouched", capabilities: { reasoning: false } },
    { id: "third" },
  ];
  const result = await overlayLiveProviderMetadata(input, config(BASE));

  assert.equal(result.length, 3);
  assert.deepEqual(
    result.map((row) => row.id),
    ["matched", "untouched", "third"]
  );
  assert.notEqual(result[0], input[0], "matched row is copied, not mutated");
  assert.equal(result[1], input[1], "unmatched row keeps identity");
  assert.equal(result[2], input[2]);
  assert.equal(result[0].note, "keep-me-row", "unrelated row fields survive");

  const nested = result[0].capabilities as Record<string, unknown>;
  assert.equal(nested.reasoning, true, "unrelated capabilities survive");
  assert.equal(nested.extra, "keep-me");
  assert.equal(nested.tool_calling, true, "nested tool flag is updated in place");
  assert.equal(nested.stream, true);
  assert.equal(input[0].capabilities, input[0].capabilities, "input capabilities object unchanged");
  assert.equal(
    (input[0].capabilities as Record<string, unknown>).tool_calling,
    false,
    "original nested object was not mutated"
  );
});
