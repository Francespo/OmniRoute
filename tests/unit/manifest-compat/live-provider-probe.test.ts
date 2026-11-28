/**
 * A12 — probe URL construction, transport safety, timeout and cache behaviour
 * for the opt-in live provider metadata overlay.
 *
 * All probes are stubbed at globalThis.fetch; every assertion goes through the
 * real safeOutboundFetch/URL-guard path so the security invariants are exercised.
 */

import assert from "node:assert/strict";
import Module from "node:module";
import { after, before, beforeEach, test } from "node:test";

import type { LiveProviderCompatibleConfig } from "@/lib/manifestCompat/modelMetadata/liveProviderConfig";

// The optional wreq-js native runtime is loaded at import time by the proxy
// transport graph behind safeOutboundFetch, and SIGBUSes on some Node builds.
// These tests never use TLS fingerprinting, so stub only that optional runtime
// before loading the real transport (guards, timeout and redirect still run).
const originalLoad = (Module as unknown as { _load: (...args: unknown[]) => unknown })._load;
(Module as unknown as { _load: (...args: unknown[]) => unknown })._load = function (
  request: string,
  ...rest: unknown[]
) {
  if (request === "wreq-js") return { createSession: async () => ({}) };
  return originalLoad.call(this, request, ...rest);
};

const {
  buildLiveProbeUrls,
  clearLiveProviderProbeCache,
  overlayLiveProviderMetadata,
} = await import("@/lib/manifestCompat/modelMetadata/propsOverlay");

const originalFetch = globalThis.fetch;
let calls: Array<{ url: string; init?: RequestInit }> = [];

before(() => clearLiveProviderProbeCache());
beforeEach(() => {
  calls = [];
  clearLiveProviderProbeCache();
});
after(() => {
  globalThis.fetch = originalFetch;
  clearLiveProviderProbeCache();
});

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof globalThis.fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function emptyProbeResponse(): Response {
  return json({ data: [], models: [] });
}

function config(
  baseUrl: string,
  extra: Record<string, unknown> = {}
): LiveProviderCompatibleConfig {
  return {
    version: 1,
    liveProviderMetadata: { enabled: true, baseUrl, timeoutMs: 60, ...extra },
  };
}

function answerBoth(models: Response, props: Response) {
  stubFetch((url) => (url.includes("/models") ? models : props));
}

const rows = (): Array<Record<string, unknown>> => [
  { id: "engine-model", context_length: 4096 },
  { id: "unrelated", context_length: 8192 },
];

test("URL construction: /v1 suffix, path prefixes and a single /v1 strip for /props", () => {
  assert.deepEqual(buildLiveProbeUrls("http://127.0.0.1:8101"), {
    modelsUrl: "http://127.0.0.1:8101/v1/models",
    propsUrl: "http://127.0.0.1:8101/props",
  });
  assert.deepEqual(buildLiveProbeUrls("http://127.0.0.1:8101/engine"), {
    modelsUrl: "http://127.0.0.1:8101/engine/v1/models",
    propsUrl: "http://127.0.0.1:8101/engine/props",
  });
  assert.deepEqual(buildLiveProbeUrls("http://127.0.0.1:8101/engine/v1"), {
    modelsUrl: "http://127.0.0.1:8101/engine/v1/models",
    propsUrl: "http://127.0.0.1:8101/engine/props",
  });
  assert.deepEqual(buildLiveProbeUrls("http://127.0.0.1:8101/engine/v1/v1/"), {
    modelsUrl: "http://127.0.0.1:8101/engine/v1/v1/models",
    propsUrl: "http://127.0.0.1:8101/engine/v1/props",
  });
});

test("the two probes are issued in parallel with redirect:error and headers-only credentials", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  stubFetch(async () => {
    await gate;
    return emptyProbeResponse();
  });
  const input = rows();
  const pending = overlayLiveProviderMetadata(
    input,
    config("http://127.0.0.1:8102", {
      apiKey: "local-secret",
      headers: { "x-local": "1" },
    })
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2, "both endpoints are probed without waiting for the first");
  assert.deepEqual(
    calls.map((c) => c.url).sort(),
    ["http://127.0.0.1:8102/props", "http://127.0.0.1:8102/v1/models"]
  );
  for (const call of calls) {
    assert.equal(call.init?.redirect, "error");
    assert.equal(call.init?.method, "GET");
    const headers = call.init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer local-secret");
    assert.equal(headers["x-local"], "1");
    assert.equal(String(call.url).includes("local-secret"), false);
  }
  release?.();
  await pending;
});

test("a timeout fails soft and leaves stored values untouched", async () => {
  stubFetch(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      })
  );
  const input = rows();
  const result = await overlayLiveProviderMetadata(
    input,
    config("http://127.0.0.1:8103", { timeoutMs: 20 })
  );
  assert.equal(result, input);
  assert.equal(result[0].context_length, 4096);
  assert.equal(calls.length, 2);
});

test("a redirect is refused with no follow-up request and no metadata change", async () => {
  stubFetch(async () => new Response(null, { status: 302, headers: { location: "http://elsewhere/" } }));
  const input = rows();
  const result = await overlayLiveProviderMetadata(input, config("http://127.0.0.1:8104"));
  assert.equal(result, input);
  assert.equal(calls.length, 2, "no redirect target was probed");
  for (const call of calls) assert.equal(call.init?.redirect, "error");
});

test("non-JSON and non-OK responses fail soft", async () => {
  answerBoth(new Response("not json", { status: 200 }), json({}));
  const input = rows();
  assert.equal(await overlayLiveProviderMetadata(input, config("http://127.0.0.1:8105")), input);

  clearLiveProviderProbeCache();
  calls = [];
  answerBoth(json({ data: [] }), json({ default_generation_settings: { n_ctx: 999999 } }, 500));
  const second = rows();
  assert.equal(await overlayLiveProviderMetadata(second, config("http://127.0.0.1:8106")), second);
  assert.equal(second[0].context_length, 4096);
});

test("IMDS and embedded-credential targets are blocked before any fetch", async () => {
  stubFetch(() => emptyProbeResponse());
  for (const baseUrl of [
    "http://169.254.169.254/latest", // AWS/GCP IMDS
    "http://metadata.google.internal/v1",
    "http://[fd00:ec2::254]/v1",
    "http://user:pass@127.0.0.1:8107/v1", // credentials belong in headers only
    "file:///etc/passwd",
  ]) {
    const input = rows();
    assert.equal(await overlayLiveProviderMetadata(input, config(baseUrl)), input, baseUrl);
    assert.equal(
      await overlayLiveProviderMetadata(input, {}, { baseUrls: [baseUrl] }),
      input,
      `${baseUrl} (explicit override)`
    );
  }
  assert.equal(calls.length, 0, "no blocked target reached the transport");
});

test("config-off is a strict no-op returning the same array identity", async () => {
  stubFetch(() => emptyProbeResponse());
  const input = rows();
  assert.equal(await overlayLiveProviderMetadata(input, {}), input);
  assert.equal(
    await overlayLiveProviderMetadata(
      input,
      config("http://127.0.0.1:8108", { enabled: false })
    ),
    input
  );
  assert.equal(
    await overlayLiveProviderMetadata(input, { liveProviderMetadata: { enabled: true } }),
    input,
    "enabled without a base URL cannot probe"
  );
  assert.equal(calls.length, 0);
});

test("lazy TTL cache, in-flight de-dup and negative cache", async () => {
  let clock = 1000;
  const deps = { now: () => clock };
  answerBoth(json({ data: [{ id: "engine-model", context_length: 32768 }] }), json({}));
  const input = rows();

  assert.equal(calls.length, 0, "cache is lazy");
  const first = await overlayLiveProviderMetadata(
    input,
    config("http://127.0.0.1:8109"),
    deps
  );
  assert.equal(first[0].context_length, 32768);
  assert.equal(calls.length, 2);

  await overlayLiveProviderMetadata(input, config("http://127.0.0.1:8109"), deps);
  assert.equal(calls.length, 2, "cached within the 15s TTL");
  clock += 15_000;
  await overlayLiveProviderMetadata(input, config("http://127.0.0.1:8109"), deps);
  assert.equal(calls.length, 4, "refetched after the TTL");

  // Concurrent callers while a refresh is in flight share one probe pair.
  clearLiveProviderProbeCache();
  calls = [];
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  stubFetch(async () => {
    await gate;
    return emptyProbeResponse();
  });
  const concurrent = Promise.all([
    overlayLiveProviderMetadata(input, config("http://127.0.0.1:8110"), deps),
    overlayLiveProviderMetadata(input, config("http://127.0.0.1:8110"), deps),
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2, "one models + one props request, not four");
  release?.();
  await concurrent;

  // Negative cache: failures are cached for the TTL, then retried.
  clearLiveProviderProbeCache();
  calls = [];
  answerBoth(json({}, 503), json({}));
  await overlayLiveProviderMetadata(input, config("http://127.0.0.1:8111"), deps);
  await overlayLiveProviderMetadata(input, config("http://127.0.0.1:8111"), deps);
  assert.equal(calls.length, 2, "failure cached within TTL");
  clock += 15_000;
  await overlayLiveProviderMetadata(input, config("http://127.0.0.1:8111"), deps);
  assert.equal(calls.length, 4, "retried after negative TTL");
});
