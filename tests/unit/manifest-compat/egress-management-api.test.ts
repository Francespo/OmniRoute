/**
 * Focused tests for the A7 egress management surface: config round-trip,
 * fail-closed validation, auth gating and probe-free health derivation.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resetDbInstance } from "@/lib/db/core";
import {
  clearManifestCompatConfigCache,
  loadManifestCompatConfig,
} from "@/lib/manifestCompat/config";
import type { ModelCatalogOptions } from "@/lib/manifestCompat/catalogVariants/options";
import type { ManifestCompatConfig } from "@/lib/manifestCompat/types";
import {
  applyEgressModelPatch,
  deriveEgressModelRows,
  EgressPatchError,
  egressModelPatchSchema,
  egressModelsQuerySchema,
  saveEgressConfig,
} from "@/app/api/manifest-compat/egress/models/egressModels";
import { computeEgressHealth, safeTargetUrl } from "@/app/api/manifest-compat/egress/health/egressHealth";

// The management route modules pull the full authz graph (whose transitive
// native imports crash this runner in isolation), so mirror the repo's
// established route-auth tests by asserting the source ordering instead.
const MODELS_ROUTE_SOURCE = fs.readFileSync(
  "src/app/api/manifest-compat/egress/models/route.ts",
  "utf8"
);
const HEALTH_ROUTE_SOURCE = fs.readFileSync(
  "src/app/api/manifest-compat/egress/health/route.ts",
  "utf8"
);

const OPTIONS: ModelCatalogOptions = {
  model_ids: ["openai/gpt-4o", "openai/gpt-4o-mini", "anthropic/claude-sonnet-4-6"],
  provider_ids: ["openai", "anthropic"],
};

const originalConfigPath = process.env.MANIFEST_COMPAT_CONFIG;
let tempDir = "";

function writeConfig(config: ManifestCompatConfig): void {
  fs.writeFileSync(
    process.env.MANIFEST_COMPAT_CONFIG!,
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8"
  );
  clearManifestCompatConfigCache();
}

test.before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-egress-test-"));
  process.env.MANIFEST_COMPAT_CONFIG = path.join(tempDir, "manifest-compat.json");
  writeConfig({
    version: 1,
    keyRotationRules: { default: ["primary"] },
    egressPolicies: [{ provider: "openai", region: "US", baseUrl: "https://us.example.test/v1" }],
    syntheticTiers: { "auto-coding": { members: ["openai/gpt-4o"] } },
  });
});

test.after(() => {
  clearManifestCompatConfigCache();
  if (originalConfigPath === undefined) delete process.env.MANIFEST_COMPAT_CONFIG;
  else process.env.MANIFEST_COMPAT_CONFIG = originalConfigPath;
  fs.rmSync(tempDir, { recursive: true, force: true });
  resetDbInstance();
});

test("PATCH round-trips only egressPolicies and preserves every other config section", () => {
  const parsed = egressModelPatchSchema.safeParse({
    provider: "openai",
    model: "gpt-4o",
    egress: "us",
    authType: "api_key",
  });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;

  const next = applyEgressModelPatch(loadManifestCompatConfig(), parsed.data, OPTIONS);
  const saved = saveEgressConfig(next);
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.keyRotationRules, { default: ["primary"] });
  assert.deepEqual(saved.syntheticTiers, { "auto-coding": { members: ["openai/gpt-4o"] } });
  assert.equal(saved.egressPolicies?.length, 2);
  const exact = saved.egressPolicies?.find((policy) => policy.model === "gpt-4o");
  assert.equal(exact?.provider, "openai");
  assert.equal(exact?.region, "US");
  assert.equal(exact?.baseUrl, "https://us.example.test/v1");
  assert.equal("headers" in (exact ?? {}), false, "no credentials are copied into the new rule");
  assert.equal("authType" in (exact ?? {}), false, "authType is a selector, never persisted");

  const onDisk = JSON.parse(fs.readFileSync(process.env.MANIFEST_COMPAT_CONFIG!, "utf8"));
  assert.deepEqual(onDisk, saved);
  assert.equal(
    fs.readdirSync(tempDir).some((name) => name.endsWith(".tmp")),
    false,
    "atomic rename leaves no temp files"
  );

  const rows = deriveEgressModelRows(saved, OPTIONS);
  const row = rows.find((candidate) => candidate.model === "openai/gpt-4o");
  assert.deepEqual(row, {
    model: "openai/gpt-4o",
    display_name: "Gpt 4o",
    supports_us_egress: true,
    us_egress_available: true,
    egress: "us",
    explicit: true,
  });
});

test("PATCH direct removes the model rule and the provider-wide rule that would re-apply", () => {
  const parsed = egressModelPatchSchema.safeParse({
    provider: "openai",
    model: "gpt-4o",
    egress: "direct",
  });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  const saved = saveEgressConfig(applyEgressModelPatch(loadManifestCompatConfig(), parsed.data, OPTIONS));
  assert.equal(saved.egressPolicies?.length, 0);
  assert.equal(saved.keyRotationRules?.default?.[0], "primary");
  const row = deriveEgressModelRows(saved, OPTIONS).find((r) => r.model === "openai/gpt-4o");
  assert.equal(row?.egress, "direct");
  assert.equal(row?.supports_us_egress, false);
});

test("PATCH fails closed on unknown providers/models and on targets with no gateway", () => {
  assert.throws(
    () =>
      applyEgressModelPatch(
        {},
        { provider: "missing", model: "gpt-4o", egress: "us" },
        OPTIONS
      ),
    (error: unknown) => error instanceof EgressPatchError && error.status === 400
  );
  assert.throws(
    () =>
      applyEgressModelPatch(
        {},
        { provider: "openai", model: "not-a-model", egress: "us" },
        OPTIONS
      ),
    (error: unknown) => error instanceof EgressPatchError && error.status === 400
  );
  assert.throws(
    () =>
      applyEgressModelPatch(
        {},
        { provider: "openai", model: "gpt-4o", egress: "us" },
        OPTIONS
      ),
    (error: unknown) =>
      error instanceof EgressPatchError && /No US egress target/.test(error.message)
  );
});

test("query and body schemas reject unknown/invalid inputs", () => {
  assert.equal(egressModelsQuerySchema.safeParse({ provider: "openai", authType: "oauth" }).success, true);
  assert.equal(egressModelsQuerySchema.safeParse({ provider: "x".repeat(300) }).success, false);
  assert.equal(egressModelsQuerySchema.safeParse({ foo: "bar" }).success, false);
  assert.equal(egressModelPatchSchema.safeParse({ provider: "openai", model: "m", egress: "sideways" }).success, false);
  assert.equal(egressModelPatchSchema.safeParse({ provider: "openai", model: "m", egress: "us", apiKey: "secret" }).success, false);
});

test("health is derived from stored observations and never makes a network probe", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("health GET must not probe the network");
  }) as typeof fetch;
  try {
    assert.deepEqual(computeEgressHealth({}, [], []), {
      configured: false,
      reachable: false,
      status: "not_configured",
      target: null,
      latency_ms: null,
    });
    const missing = computeEgressHealth({ egressPolicies: [{ provider: "openai", region: "US", proxyId: "p1" }] }, [], []);
    assert.equal(missing.status, "missing_proxy");
    assert.equal(missing.reachable, false);

    const healthy = computeEgressHealth(
      { egressPolicies: [{ provider: "openai", region: "US", proxyId: "p1" }] },
      [{ id: "p1", host: "127.0.0.1", port: 8080, status: "active", type: "http" }],
      [{ proxyId: "p1", measured: true, transportRate: 98, avgLatencyMs: 120 }]
    );
    assert.equal(healthy.status, "healthy");
    assert.equal(healthy.reachable, true);
    assert.equal(healthy.latency_ms, 120);

    const baseUrl = computeEgressHealth(
      { egressPolicies: [{ provider: "openai", region: "US", baseUrl: "https://u:p@us.example.test/v1?token=s3cret" }] },
      [],
      []
    );
    assert.equal(baseUrl.status, "unknown");
    assert.equal(baseUrl.target, "https://us.example.test");
    assert.equal(baseUrl.latency_ms, null);
    assert.equal(safeTargetUrl("not-a-url"), "invalid-base-url");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("management routes gate auth before any state read or body parse", () => {
  for (const [name, source, operations] of [
    [
      "GET models",
      MODELS_ROUTE_SOURCE.slice(0, MODELS_ROUTE_SOURCE.indexOf("export async function PATCH(")),
      ["deriveModelCatalogOptions(", "loadManifestCompatConfig("],
    ],
    ["PATCH models", MODELS_ROUTE_SOURCE.slice(MODELS_ROUTE_SOURCE.indexOf("export async function PATCH(")), ["request.json()", "applyEgressModelPatch(", "saveEgressConfig("]],
    ["GET health", HEALTH_ROUTE_SOURCE, ["loadManifestCompatConfig(", "getProxyHealthStats("]],
  ] as const) {
    const auth = source.indexOf("requireManagementAuth(request)");
    const guard = source.indexOf("if (authError) return authError;", auth);
    assert.ok(auth >= 0, `${name} must call requireManagementAuth`);
    assert.ok(guard > auth, `${name} must reject before doing work`);
    for (const operation of operations) {
      const at = source.indexOf(operation, guard);
      assert.ok(at > guard, `${name} gates ${operation} behind auth`);
    }
  }
  assert.ok(MODELS_ROUTE_SOURCE.includes(".safeParse("), "PATCH body uses zod safeParse");
  assert.equal(/fetch\(/.test(HEALTH_ROUTE_SOURCE), false, "health GET performs no outbound probe");
});
