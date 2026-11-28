import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resetDbInstance } from "@/lib/db/core";
import {
  deleteManifestCatalogConfig,
  saveManifestCatalogConfig,
} from "@/lib/db/manifestCatalogConfig";
import { clearManifestCompatConfigCache } from "@/lib/manifestCompat/config";
import {
  filterCatalogByVariant,
  getVariantCatalogResponse,
  parseManifestVariant,
  type CatalogSelection,
} from "@/lib/manifestCompat/catalogVariants/variants";
import type { ManifestCompatConfig } from "@/lib/manifestCompat/types";

const originalConfigPath = process.env.MANIFEST_COMPAT_CONFIG;

test.afterEach(() => {
  if (originalConfigPath === undefined) delete process.env.MANIFEST_COMPAT_CONFIG;
  else process.env.MANIFEST_COMPAT_CONFIG = originalConfigPath;
  clearManifestCompatConfigCache();
  deleteManifestCatalogConfig();
});

test.after(() => {
  resetDbInstance();
});

/** Point the real (file-backed) config loader at a temporary config for one test. */
async function withConfig<T>(config: ManifestCompatConfig, run: () => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-variant-test-"));
  const file = path.join(dir, "manifest-compat.json");
  fs.writeFileSync(file, JSON.stringify(config));
  process.env.MANIFEST_COMPAT_CONFIG = file;
  clearManifestCompatConfigCache();
  try {
    return await run();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const rows = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];

test("parseManifestVariant trims and accepts a bounded lowercase slug", () => {
  assert.equal(
    parseManifestVariant(new URLSearchParams("manifest_variant=%20synthetic-pool%20")),
    "synthetic-pool"
  );
  assert.equal(
    parseManifestVariant(new URLSearchParams(`manifest_variant=${"a".repeat(64)}`)),
    "a".repeat(64)
  );
});

test("parseManifestVariant rejects missing, empty, malformed and overlong values", () => {
  assert.equal(parseManifestVariant(new URLSearchParams()), null);
  for (const value of ["", "   ", "Synthetic-Pool", "synthetic_pool", "a/b", "a".repeat(65)]) {
    assert.equal(
      parseManifestVariant(new URLSearchParams({ manifest_variant: value })),
      null,
      `unexpectedly accepted ${JSON.stringify(value)}`
    );
  }
});

test("filterCatalogByVariant applies include whitelist then exclude", () => {
  const config: ManifestCompatConfig = {
    catalogVariants: { "synthetic-pool": { include: ["a", "b", "c"], exclude: ["b"] } },
  };
  assert.deepEqual(filterCatalogByVariant(rows, "synthetic-pool", config), [
    { id: "a" },
    { id: "c" },
  ]);
});

test("filterCatalogByVariant only removes rows, never adds them", () => {
  const config: ManifestCompatConfig = {
    catalogVariants: { "synthetic-pool": { include: ["b"], exclude: ["missing-id"] } },
  };
  const result = filterCatalogByVariant(rows, "synthetic-pool", config);
  assert.deepEqual(result, [{ id: "b" }]);
  assert.ok(result.every((row) => rows.includes(row)));
  assert.ok(rows.every((row) => result.includes(row) || row.id !== "b"));
});

test("filterCatalogByVariant leaves unknown variants and empty rules untouched", () => {
  const config: ManifestCompatConfig = {
    catalogVariants: {
      "synthetic-pool": { include: ["a"] },
      "empty-variant": { include: [], exclude: [] },
    },
  };
  assert.strictEqual(filterCatalogByVariant(rows, "not-configured", config), rows);
  assert.strictEqual(filterCatalogByVariant(rows, "empty-variant", config), rows);
  assert.strictEqual(filterCatalogByVariant(rows, "synthetic-pool", {}), rows);
});

test("filterCatalogByVariant fails open when no config file exists", () => {
  process.env.MANIFEST_COMPAT_CONFIG = path.join(os.tmpdir(), `missing-${Date.now()}.json`);
  clearManifestCompatConfigCache();
  assert.strictEqual(filterCatalogByVariant(rows, "synthetic-pool"), rows);
});

test("getVariantCatalogResponse is a no-op without a valid variant", async () => {
  for (const url of [
    "https://gateway.local/v1/models",
    "https://gateway.local/v1/models?manifest_variant=Bad_Value",
    "https://gateway.local/v1/models?manifest_variant=%20%20",
  ]) {
    let calls = 0;
    const result = await getVariantCatalogResponse(new Request(url), async () => {
      calls += 1;
      return Response.json({ object: "list", data: rows });
    });
    assert.equal(result, null, url);
    assert.equal(calls, 0, `loader called for ${url}`);
  }
});

test("getVariantCatalogResponse strips variant/paging params, keeps auth and re-pages filtered rows", async () => {
  const config: ManifestCompatConfig = {
    catalogVariants: { "synthetic-pool": { include: ["a", "b", "c", "d"], exclude: ["b"] } },
  };
  await withConfig(config, async () => {
    const catalogUrl =
      "https://gateway.local/catalog/synthetic-pool/v1/models" +
      "?manifest_variant=%20synthetic-pool%20&limit=1&after=a";
    const request = new Request(catalogUrl, {
      headers: {
        authorization: "Bearer caller-token",
        "x-tenant-id": "tenant-1",
        "content-type": "application/json",
        "content-length": "0",
        "transfer-encoding": "chunked",
      },
    });

    let innerRequest: Request | null = null;
    const response = await getVariantCatalogResponse(request, async (catalogRequest) => {
      innerRequest = catalogRequest;
      return Response.json(
        { object: "list", data: rows },
        { headers: { "x-upstream-cache": "hit", etag: "stale-etag" } }
      );
    });
    assert.ok(response);

    assert.ok(innerRequest);
    const innerUrl = new URL(innerRequest!.url);
    assert.equal(innerUrl.pathname, "/catalog/synthetic-pool/v1/models");
    assert.equal(innerUrl.searchParams.has("manifest_variant"), false);
    assert.equal(innerUrl.searchParams.has("limit"), false);
    assert.equal(innerUrl.searchParams.has("after"), false);
    assert.equal(innerRequest!.headers.get("authorization"), "Bearer caller-token");
    assert.equal(innerRequest!.headers.get("x-tenant-id"), "tenant-1");
    for (const name of ["content-type", "content-length", "transfer-encoding"]) {
      assert.equal(innerRequest!.headers.has(name), false, `${name} leaked into the inner request`);
    }

    assert.equal(response!.headers.get("x-upstream-cache"), "hit");
    assert.equal(response!.headers.has("etag"), false);
    assert.equal(response!.headers.get("content-type"), "application/json");
    assert.equal(
      response!.headers.get("content-length"),
      String(Buffer.byteLength(await response!.clone().text()))
    );
    assert.deepEqual(await response!.json(), {
      object: "list",
      data: [{ id: "c" }],
      has_more: true,
      last_id: "c",
    });

    // Full list paging: still only the configured rows, in their original order.
    const unpaged = await getVariantCatalogResponse(
      new Request("https://gateway.local/v1/models?manifest_variant=synthetic-pool"),
      async () => Response.json({ object: "list", data: rows })
    );
    assert.deepEqual(await unpaged!.json(), {
      object: "list",
      data: [{ id: "a" }, { id: "c" }, { id: "d" }],
    });
  });
});

test("getVariantCatalogResponse leaves rows unchanged for an unknown variant and with no config", async () => {
  const config: ManifestCompatConfig = {
    catalogVariants: { "other-variant": { include: ["a"] } },
  };
  const load = async () => Response.json({ object: "list", data: rows });
  await withConfig(config, async () => {
    const response = await getVariantCatalogResponse(
      new Request("https://gateway.local/v1/models?manifest_variant=synthetic-pool&limit=2"),
      load
    );
    assert.deepEqual(await response!.json(), {
      object: "list",
      data: [{ id: "a" }, { id: "b" }],
      has_more: true,
      last_id: "b",
    });
  });

  process.env.MANIFEST_COMPAT_CONFIG = path.join(os.tmpdir(), `missing-${Date.now()}.json`);
  clearManifestCompatConfigCache();
  const noConfigResponse = await getVariantCatalogResponse(
    new Request("https://gateway.local/v1/models?manifest_variant=synthetic-pool"),
    load
  );
  assert.deepEqual(await noConfigResponse!.json(), { object: "list", data: rows });
});

test("getVariantCatalogResponse passes non-200 loader responses through", async () => {
  const response = await getVariantCatalogResponse(
    new Request("https://gateway.local/v1/models?manifest_variant=synthetic-pool"),
    async () => new Response("unauthorized", { status: 401 })
  );
  assert.equal(response!.status, 401);
  assert.equal(await response!.text(), "unauthorized");
});

test("getVariantCatalogResponse combines variant scope with discovery filters", async () => {
  const discoveryRows = [
    { id: "a", type: "chat", capabilities: { vision: true } },
    { id: "b", type: "image", capabilities: { vision: true } },
    { id: "c", type: "image", capabilities: { vision: false } },
    { id: "d", type: "image", capabilities: { vision: true } },
  ];
  const config: ManifestCompatConfig = {
    catalogVariants: { "synthetic-pool": { include: ["a", "b", "c", "d"], exclude: ["d"] } },
  };
  await withConfig(config, async () => {
    let innerRequest: Request | null = null;
    const response = await getVariantCatalogResponse(
      new Request(
        "https://gateway.local/v1/models?manifest_variant=synthetic-pool&capability=vision&kind=image&limit=1"
      ),
      async (catalogRequest) => {
        innerRequest = catalogRequest;
        return Response.json({ object: "list", data: discoveryRows });
      }
    );
    const body = (await response!.json()) as { data: unknown[] };
    // Variant excludes `d`, discovery keeps only vision images, paging takes the first.
    assert.deepEqual(body, {
      object: "list",
      data: [{ id: "b", type: "image", capabilities: { vision: true } }],
      has_more: false,
      last_id: "b",
    });
    assert.ok(
      body.data.every((row) =>
        discoveryRows.some((source) => JSON.stringify(source) === JSON.stringify(row))
      )
    );

    // Discovery params are consumed here only, never applied a second time downstream.
    const innerUrl = new URL(innerRequest!.url);
    for (const name of ["manifest_variant", "capability", "kind", "limit"]) {
      assert.equal(innerUrl.searchParams.has(name), false, `${name} leaked to the inner catalog`);
    }
  });
});

test("getVariantCatalogResponse returns 400 for an invalid discovery filter value", async () => {
  let calls = 0;
  const response = await getVariantCatalogResponse(
    new Request("https://gateway.local/v1/models?manifest_variant=synthetic-pool&kind=bogus"),
    async () => {
      calls += 1;
      return Response.json({ object: "list", data: rows });
    }
  );
  assert.equal(calls, 0);
  assert.equal(response!.status, 400);
  const body = (await response!.json()) as { error?: { message?: string } };
  assert.match(body.error!.message!, /kind/i);
});

test("getVariantCatalogResponse keeps the Codex CLI models envelope", async () => {
  const config: ManifestCompatConfig = {
    catalogVariants: { "synthetic-pool": { exclude: ["b"] } },
  };
  await withConfig(config, async () => {
    const load = async () => Response.json({ object: "list", data: rows });

    const codexUrl =
      "https://gateway.local/v1/models?client_version=0.137&manifest_variant=synthetic-pool";
    const codexResponse = await getVariantCatalogResponse(
      new Request(codexUrl, { headers: { originator: "codex_cli_rs" } }),
      load
    );
    const codexBody = (await codexResponse!.json()) as Record<string, unknown>;
    assert.deepEqual(codexBody.models, []);
    assert.deepEqual(codexBody.data, [{ id: "a" }, { id: "c" }, { id: "d" }]);

    const codexUaResponse = await getVariantCatalogResponse(
      new Request("https://gateway.local/v1/models?manifest_variant=synthetic-pool", {
        headers: { "user-agent": "codex/0.137" },
      }),
      load
    );
    assert.deepEqual(((await codexUaResponse!.json()) as Record<string, unknown>).models, []);

    const normalResponse = await getVariantCatalogResponse(
      new Request("https://gateway.local/v1/models?manifest_variant=synthetic-pool", {
        headers: { "user-agent": "openai-node/4.0" },
      }),
      load
    );
    assert.equal("models" in ((await normalResponse!.json()) as Record<string, unknown>), false);
  });
});

test("discovery params without a valid variant still bypass the variant path", async () => {
  let calls = 0;
  const result = await getVariantCatalogResponse(
    new Request("https://gateway.local/v1/models?capability=vision"),
    async () => {
      calls += 1;
      return Response.json({ object: "list", data: rows });
    }
  );
  assert.equal(result, null);
  assert.equal(calls, 0);
});

const storedPool: CatalogSelection = {
  stored: true,
  config: { pool_model_ids: ["c", "a", "missing-id"], custom_provider_ids: [] },
};

test("synthetic-pool injects stored pool ids as the include set without adding rows", () => {
  const config: ManifestCompatConfig = {
    catalogVariants: { "synthetic-pool": { include: ["a", "b", "c", "d"] } },
  };
  const result = filterCatalogByVariant(rows, "synthetic-pool", config, storedPool);
  assert.deepEqual(result, [{ id: "a" }, { id: "c" }]);
  assert.ok(result.every((row) => rows.includes(row)));
});

test("synthetic-providers keeps only rows matching a stored provider id", () => {
  const providerRows = [
    { id: "openai/gpt-5", provider: "openai" },
    { id: "anthropic/claude", owned_by: "anthropic" },
    { id: "custom-x/local-model" },
    { id: "unlisted" },
  ];
  const config: ManifestCompatConfig = { catalogVariants: {} };
  const selection: CatalogSelection = {
    stored: true,
    config: { pool_model_ids: [], custom_provider_ids: ["openai", "CUSTOM-X"] },
  };
  const result = filterCatalogByVariant(providerRows, "synthetic-providers", config, selection);
  assert.deepEqual(result, [providerRows[0], providerRows[2]]);
  assert.ok(result.every((row) => providerRows.includes(row)));
});

test("synthetic keeps its static-only behavior and ignores stored ids", () => {
  const config: ManifestCompatConfig = {
    catalogVariants: { synthetic: { include: ["a", "b"] } },
  };
  assert.deepEqual(filterCatalogByVariant(rows, "synthetic", config, storedPool), [
    { id: "a" },
    { id: "b" },
  ]);
});

test("without a stored selection the existing static variant rules remain the fallback", () => {
  const config: ManifestCompatConfig = {
    catalogVariants: { "synthetic-pool": { include: ["b"] } },
  };
  const selection: CatalogSelection = {
    stored: false,
    config: storedPool.config,
  };
  assert.deepEqual(filterCatalogByVariant(rows, "synthetic-pool", config, selection), [{ id: "b" }]);
});

test("catalog requests use the stored owner selection with discovery, Codex and paging intact", async () => {
  saveManifestCatalogConfig({ pool_model_ids: ["b", "c"] }, "team-a");
  const request = new Request(
    "https://gateway.local/v1/models?manifest_variant=synthetic-pool&limit=1",
    { headers: { "x-manifest-owner": "team-a", originator: "codex_cli_rs" } }
  );
  const response = await getVariantCatalogResponse(request, async () =>
    Response.json({ object: "list", data: rows })
  );
  assert.deepEqual(await response!.json(), {
    object: "list",
    data: [{ id: "b" }],
    has_more: true,
    last_id: "b",
    models: [],
  });
});
