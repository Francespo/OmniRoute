/**
 * A7 — proxyId actually selects the registry proxy, and an unresolvable id
 * fails closed. DB-backed with the test runner's isolated DATA_DIR.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { applyManifestEgressProxy } from "@/lib/manifestCompat/egressPolicy/override";
import {
  clearManifestCompatConfigCache,
  manifestCompatConfigPath,
} from "@/lib/manifestCompat/config";

const core = await import("../../../src/lib/db/core.ts");
const proxiesDb = await import("../../../src/lib/db/proxies.ts");

const previousConfig = process.env.MANIFEST_COMPAT_CONFIG;
const file = path.join(os.tmpdir(), `omniroute-egress-override-${process.pid}.json`);

function configure(config: unknown): void {
  fs.writeFileSync(file, JSON.stringify(config), "utf8");
  process.env.MANIFEST_COMPAT_CONFIG = file;
  clearManifestCompatConfigCache();
  assert.equal(manifestCompatConfigPath(), file);
}

after(() => {
  if (previousConfig === undefined) delete process.env.MANIFEST_COMPAT_CONFIG;
  else process.env.MANIFEST_COMPAT_CONFIG = previousConfig;
  fs.rmSync(file, { force: true });
  clearManifestCompatConfigCache();
  core.resetDbInstance();
});

test("no compatibility config is a strict identity passthrough", async () => {
  configure({});
  const info = Object.freeze({ proxy: { host: "original" }, level: "account" as const });
  assert.equal(await applyManifestEgressProxy(info, { provider: "openai", model: "gpt-4o" }), info);
  assert.equal(await applyManifestEgressProxy(null, { provider: "openai" }), null);
});

test("a baseUrl-only policy does not override the resolved proxy", async () => {
  configure({
    egressPolicies: [
      { provider: "openai", region: "US", baseUrl: "https://us.example/v1" },
    ],
  });
  const info = { proxy: { host: "original" }, level: "account" as const };
  assert.equal(await applyManifestEgressProxy(info, { provider: "openai" }), info);
});

test("a proxyId policy maps the registry row onto a provider-level resolution", async () => {
  const created = await proxiesDb.createProxy({
    name: "us-gateway",
    type: "http",
    host: "gw.example",
    port: 8080,
    username: "user",
    password: "test-only-secret",
  });
  assert.ok(created?.id);
  configure({
    version: 1,
    egressPolicies: [{ provider: "openai", region: "US", proxyId: created.id }],
  });

  const base = {
    proxy: null,
    level: "direct" as const,
    levelId: null as string | null,
    source: "manual",
    extra: "kept",
  };
  const resolved = await applyManifestEgressProxy(base, { provider: "openai", model: "gpt-4o" });
  assert.ok(resolved);
  assert.equal(resolved.extra, "kept");
  assert.equal(resolved.level, "provider");
  assert.equal(resolved.levelId, "openai");
  assert.equal(resolved.source, "registry");
  assert.deepEqual(resolved.proxy, {
    proxyId: created.id,
    type: "http",
    host: "gw.example",
    port: 8080,
    username: "user",
    password: "test-only-secret",
    family: "auto",
    name: "us-gateway",
  });
});

test("a missing registry row throws instead of leaving direct egress", async () => {
  configure({
    egressPolicies: [
      { provider: "openai", model: "gpt-4o", region: "US", proxyId: "missing-proxy-id" },
    ],
  });
  await assert.rejects(
    applyManifestEgressProxy({ proxy: null }, { provider: "openai", model: "gpt-4o" }),
    /not in the proxy registry: missing-proxy-id/
  );
});

test("an exact model policy overrides the provider-level proxy", async () => {
  const providerProxy = await proxiesDb.createProxy({
    name: "provider-gw",
    type: "http",
    host: "provider.example",
    port: 8080,
  });
  const modelProxy = await proxiesDb.createProxy({
    name: "model-gw",
    type: "http",
    host: "model.example",
    port: 8080,
  });
  configure({
    egressPolicies: [
      { provider: "openai", region: "US", proxyId: providerProxy.id },
      { provider: "openai", model: "gpt-4o", region: "US", proxyId: modelProxy.id },
    ],
  });

  const shape = { proxy: null, level: "direct" as const, levelId: null as string | null, source: "manual" };
  const forModel = await applyManifestEgressProxy(shape, { provider: "openai", model: "gpt-4o" });
  const forOther = await applyManifestEgressProxy(shape, { provider: "openai", model: "gpt-4o-mini" });
  assert.equal((forModel?.proxy as { proxyId?: string } | null)?.proxyId, modelProxy.id);
  assert.equal((forOther?.proxy as { proxyId?: string } | null)?.proxyId, providerProxy.id);
});
