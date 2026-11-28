import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { resetDbInstance } from "@/lib/db/core";
import {
  deleteManifestCatalogConfig,
  hasManifestCatalogConfig,
  loadManifestCatalogConfig,
  normalizeModelCatalogConfig,
  saveManifestCatalogConfig,
} from "@/lib/db/manifestCatalogConfig";
import {
  deriveModelCatalogOptions,
} from "@/lib/manifestCompat/catalogVariants/options";
import {
  applyModelCatalogPatch,
  modelCatalogPatchSchema,
} from "@/lib/manifestCompat/catalogVariants/selection";
import {
  MODEL_CATALOG_MAX_ENTRIES,
  MODEL_CATALOG_MAX_ENTRY_CHARS,
} from "@/lib/manifestCompat/types";

const ROUTE_SOURCE = fs.readFileSync(
  "src/app/api/manifest-compat/model-catalog/route.ts",
  "utf8"
);

test.after(() => {
  resetDbInstance();
});

test("model catalog store round-trips normalized lists", () => {
  deleteManifestCatalogConfig();
  assert.deepEqual(loadManifestCatalogConfig(), {
    pool_model_ids: [],
    custom_provider_ids: [],
  });
  assert.equal(hasManifestCatalogConfig(), false);

  const saved = saveManifestCatalogConfig({
    pool_model_ids: ["  auto-coding ", "auto-fast", "auto-coding", "", "   "],
    custom_provider_ids: [" openai ", "custom-1", "openai"],
  });
  assert.deepEqual(saved, {
    pool_model_ids: ["auto-coding", "auto-fast"],
    custom_provider_ids: ["openai", "custom-1"],
  });
  assert.deepEqual(loadManifestCatalogConfig(), saved);
  assert.equal(hasManifestCatalogConfig(), true);
});

test("normalizer caps entries and per-entry length, keeping first-seen order", () => {
  const long = "x".repeat(MODEL_CATALOG_MAX_ENTRY_CHARS + 100);
  const values = Array.from({ length: MODEL_CATALOG_MAX_ENTRIES + 50 }, (_, index) =>
    index === 0 ? `  ${long}  ` : `m${index}`
  );
  // A duplicate inside the bounded window must not push later ids past the cap.
  values[5] = values[1];
  const normalized = normalizeModelCatalogConfig({ pool_model_ids: values });
  assert.equal(normalized.pool_model_ids.length, MODEL_CATALOG_MAX_ENTRIES);
  assert.equal(normalized.pool_model_ids[0], "x".repeat(MODEL_CATALOG_MAX_ENTRY_CHARS));
  assert.equal(normalized.pool_model_ids[1], "m1");
  assert.equal(normalized.pool_model_ids[5], "m6", "the duplicate at index 5 was dropped");
  assert.equal(normalized.custom_provider_ids.length, 0);
  assert.deepEqual(normalizeModelCatalogConfig(null), {
    pool_model_ids: [],
    custom_provider_ids: [],
  });
});

test("owner-scoped selections are independent of the global row", () => {
  deleteManifestCatalogConfig();
  saveManifestCatalogConfig({ pool_model_ids: ["global"] }, null);
  saveManifestCatalogConfig({ pool_model_ids: ["owner-a"] }, "owner-a");
  assert.deepEqual(loadManifestCatalogConfig().pool_model_ids, ["global"]);
  assert.deepEqual(loadManifestCatalogConfig("owner-a").pool_model_ids, ["owner-a"]);
  assert.equal(hasManifestCatalogConfig("missing-owner"), false);

  deleteManifestCatalogConfig("owner-a");
  assert.deepEqual(loadManifestCatalogConfig("owner-a"), {
    pool_model_ids: [],
    custom_provider_ids: [],
  });
  assert.deepEqual(loadManifestCatalogConfig().pool_model_ids, ["global"]);
});

test("PATCH schema enforces both caps and rejects unknown keys", () => {
  assert.equal(
    modelCatalogPatchSchema.safeParse({}).success,
    true,
    "an empty patch is valid (both lists preserved)"
  );
  assert.equal(
    modelCatalogPatchSchema.safeParse({
      pool_model_ids: Array(MODEL_CATALOG_MAX_ENTRIES + 1).fill("a"),
    }).success,
    false
  );
  assert.equal(
    modelCatalogPatchSchema.safeParse({
      custom_provider_ids: ["x".repeat(MODEL_CATALOG_MAX_ENTRY_CHARS + 1)],
    }).success,
    false
  );
  assert.equal(modelCatalogPatchSchema.safeParse({ options: [] }).success, false);
});

test("PATCH merge preserves omitted lists and never carries derived options", () => {
  const current = { pool_model_ids: ["auto-coding"], custom_provider_ids: ["openai"] };
  const parsed = modelCatalogPatchSchema.safeParse({ custom_provider_ids: ["anthropic"] });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  const next = applyModelCatalogPatch(current, parsed.data);
  assert.deepEqual(next, {
    pool_model_ids: ["auto-coding"],
    custom_provider_ids: ["anthropic"],
  });
  assert.deepEqual(Object.keys(next).sort(), ["custom_provider_ids", "pool_model_ids"]);
});

test("derived options come from current catalog/provider data and are not persisted", async () => {
  const options = await deriveModelCatalogOptions();
  assert.ok(options.model_ids.length > 0);
  assert.ok(options.provider_ids.includes("openai"));

  deleteManifestCatalogConfig();
  const config = saveManifestCatalogConfig({ pool_model_ids: ["auto-coding"] });
  assert.deepEqual(loadManifestCatalogConfig(), config);
  assert.deepEqual(Object.keys(config).sort(), ["custom_provider_ids", "pool_model_ids"]);
  assert.equal("options" in config, false, "derived options are never part of the stored config");
});

test("management route authenticates both methods before any store access", () => {
  assert.ok(ROUTE_SOURCE.includes('from "@/lib/api/requireManagementAuth"'));
  assert.equal(ROUTE_SOURCE.match(/requireManagementAuth\(request\)/g)?.length, 2);
  assert.equal(ROUTE_SOURCE.match(/if \(authError\) return authError;/g)?.length, 2);
  assert.ok(ROUTE_SOURCE.includes("export async function GET("));
  assert.ok(ROUTE_SOURCE.includes("export async function PATCH("));
  assert.ok(ROUTE_SOURCE.includes(".safeParse("), "PATCH body must be validated with zod safeParse");

  const getBody = ROUTE_SOURCE.slice(ROUTE_SOURCE.indexOf("export async function GET("));
  const patchBody = ROUTE_SOURCE.slice(ROUTE_SOURCE.indexOf("export async function PATCH("));
  const getOnly = getBody.slice(0, getBody.indexOf("export async function PATCH("));
  for (const [name, body, operations] of [
    ["GET", getOnly, ["loadManifestCatalogConfig(", "deriveModelCatalogOptions("]],
    [
      "PATCH",
      patchBody,
      ["loadManifestCatalogConfig(", "saveManifestCatalogConfig(", "deriveModelCatalogOptions("],
    ],
  ] as const) {
    const auth = body.indexOf("requireManagementAuth(request)");
    assert.ok(auth >= 0, `${name} must call requireManagementAuth`);
    for (const operation of operations) {
      const at = body.indexOf(operation);
      assert.ok(at >= 0, `${name} must call ${operation}`);
      assert.ok(at > auth, `${name} must authenticate before ${operation}`);
    }
  }
  assert.equal(getOnly.includes("saveManifestCatalogConfig("), false);
  assert.ok(
    ROUTE_SOURCE.includes("saveManifestCatalogConfig(applyModelCatalogPatch(current, parsed.data), owner)"),
    "only the merged selection is persisted — never the derived options"
  );
});
