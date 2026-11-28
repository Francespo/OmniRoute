import assert from "node:assert/strict";
import test from "node:test";

import {
  MANIFEST_CATALOG_REFRESH_CRON,
  MANIFEST_CATALOG_REFRESH_JOB_ID,
  isNativeCatalogConnection,
  registerManifestCatalogRefreshJob,
  run,
  type RefreshConnection,
  type RefreshDeps,
} from "@/lib/jobs/manifestCatalogRefreshJob";
import type { JobDefinition } from "@/lib/jobRegistry/core";
import type { JobRegistry } from "@/lib/jobRegistry/registry";

function captureRegistry(): { registry: JobRegistry; jobs: JobDefinition[] } {
  const jobs: JobDefinition[] = [];
  const registry = {
    register: (definition: JobDefinition) => {
      jobs.push(definition);
    },
  } as unknown as JobRegistry;
  return { registry, jobs };
}

test("refresh job uses the twice-daily UTC cron and the registry", () => {
  assert.equal(MANIFEST_CATALOG_REFRESH_CRON, "0 0,12 * * *");
  const { registry, jobs } = captureRegistry();
  registerManifestCatalogRefreshJob(registry);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, MANIFEST_CATALOG_REFRESH_JOB_ID);
  assert.equal(jobs[0].type, "cron");
  assert.equal(jobs[0].cron, MANIFEST_CATALOG_REFRESH_CRON);
  assert.deepEqual(jobs[0].config, { timezone: "UTC" });
  assert.equal(typeof jobs[0].handler, "function");
});

test("only native provider connections are refreshed", () => {
  const native: RefreshConnection = { id: "conn-1", provider: "openai" };
  assert.equal(isNativeCatalogConnection(native), true);
  assert.equal(
    isNativeCatalogConnection({ id: "conn-2", provider: "ollama-local" }),
    false,
    "local engines have no native catalog"
  );
  assert.equal(
    isNativeCatalogConnection({ id: "conn-3", provider: "openai", baseUrl: "http://localhost:11434/v1" }),
    false,
    "localhost base URLs are local engines"
  );
  assert.equal(
    isNativeCatalogConnection({
      id: "conn-4",
      provider: "openai",
      providerSpecificData: { apiType: "custom-json" },
    }),
    false,
    "custom JSON engines have no native catalog"
  );
  assert.equal(
    isNativeCatalogConnection({
      id: "conn-4b",
      provider: "openai",
      // Raw DB rows keep baseUrl inside the JSON blob.
      providerSpecificData: JSON.stringify({ baseUrl: "http://localhost:1234/v1" }),
    }),
    false,
    "a local base URL in provider_specific_data is also an engine skip"
  );
  assert.equal(
    isNativeCatalogConnection({ id: "conn-5", provider: "kimi-web" }),
    false,
    "curated-only providers have no native catalog"
  );
});

test("refresh is fail-soft across providers and invalidates once", async () => {
  const attempted: string[] = [];
  let invalidations = 0;
  const connections: RefreshConnection[] = [
    { id: "native-1", provider: "openai" },
    { id: "local", provider: "ollama-local" },
    { id: "custom", provider: "openai", providerSpecificData: { apiType: "custom-json" } },
    { id: "native-2", provider: "anthropic" },
  ];
  const deps: RefreshDeps = {
    listConnections: async () => connections,
    isNativeProvider: isNativeCatalogConnection,
    refreshProvider: async (connection) => {
      attempted.push(connection.id);
      if (connection.id === "native-1") throw new Error("upstream down");
      return true;
    },
    invalidate: () => {
      invalidations += 1;
    },
  };

  const result = await run(deps);
  assert.deepEqual(attempted, ["native-1", "native-2"]);
  assert.equal(invalidations, 1);
  assert.equal(result.recordsAffected, 1);
  assert.equal(result.success, false);
  assert.match(result.error ?? "", /failed/);
});

test("a refresh failure result still completes and the guard blocks overlap", async () => {
  let release: ((ok: boolean) => void) | null = null;
  let calls = 0;
  const deps: RefreshDeps = {
    listConnections: async () => [{ id: "native", provider: "openai" }],
    isNativeProvider: () => true,
    refreshProvider: () => {
      calls += 1;
      return new Promise<boolean>((resolve) => {
        release = resolve;
      });
    },
    invalidate: () => {},
  };

  const first = run(deps);
  const overlapping = await run(deps);
  assert.equal(overlapping.success, true);
  assert.equal(overlapping.recordsAffected, 0);
  assert.equal(calls, 1, "no second refresh started while one is in flight");

  release?.(true);
  const result = await first;
  assert.equal(result.success, true);
  assert.equal(result.recordsAffected, 1);
});
