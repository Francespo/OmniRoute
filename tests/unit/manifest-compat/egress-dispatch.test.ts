/**
 * A7 integration: the US egress policy must be enforced at the runtime dispatch
 * guard, and must be completely inert when no policy is configured.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { assertManifestEgressAllowed } from "@/lib/manifestCompat/egressPolicy/enforce";
import {
  clearManifestCompatConfigCache,
  manifestCompatConfigPath,
} from "@/lib/manifestCompat/config";
import { runWithAppliedProxyCapture } from "../../../open-sse/utils/appliedProxyContext.ts";

const previous = process.env.MANIFEST_COMPAT_CONFIG;
const file = path.join(os.tmpdir(), `omniroute-egress-dispatch-${process.pid}.json`);

function configure(config: unknown): void {
  fs.writeFileSync(file, JSON.stringify(config), "utf8");
  process.env.MANIFEST_COMPAT_CONFIG = file;
  clearManifestCompatConfigCache();
  assert.equal(manifestCompatConfigPath(), file);
}

after(() => {
  if (previous === undefined) delete process.env.MANIFEST_COMPAT_CONFIG;
  else process.env.MANIFEST_COMPAT_CONFIG = previous;
  fs.rmSync(file, { force: true });
  clearManifestCompatConfigCache();
});

test("no compatibility config leaves the dispatch guard unchanged", () => {
  configure({});
  assert.doesNotThrow(() =>
    assertManifestEgressAllowed("openai", "https://api.openai.com/v1/chat/completions", "gpt-4o")
  );
});

test("a model-scoped US gateway pins the dispatch URL", () => {
  configure({
    version: 1,
    egressPolicies: [
      {
        provider: "openai",
        model: "gpt-4o",
        region: "US",
        baseUrl: "https://us-gateway.example.com/v1",
      },
    ],
  });
  assert.doesNotThrow(() =>
    assertManifestEgressAllowed("openai", "https://us-gateway.example.com/v1/chat/completions", "gpt-4o")
  );
  assert.throws(
    () => assertManifestEgressAllowed("openai", "https://api.openai.com/v1/chat/completions", "gpt-4o"),
    /Egress URL is not allowed/
  );
  // A different model is not covered by this policy.
  assert.doesNotThrow(() =>
    assertManifestEgressAllowed("openai", "https://api.openai.com/v1/chat/completions", "gpt-4o-mini")
  );
});

test("a provider-only policy covers every model", () => {
  configure({
    egressPolicies: [
      { provider: "openai", region: "US", baseUrl: "https://us-gateway.example.com/v1" },
    ],
  });
  assert.throws(() =>
    assertManifestEgressAllowed("openai", "https://api.openai.com/v1/chat/completions", "any-model")
  );
});

test("a matching policy without an enforceable target fails closed", () => {
  configure({ egressPolicies: [{ provider: "openai", model: "gpt-4o", region: "US" }] });
  assert.throws(
    () => assertManifestEgressAllowed("openai", "https://api.openai.com/v1/chat/completions", "gpt-4o"),
    /needs baseUrl/
  );
});

function proxyPolicy(extra: Record<string, unknown> = {}): void {
  configure({
    version: 1,
    egressPolicies: [{ provider: "openai", region: "US", proxyId: "us-gateway", ...extra }],
  });
}

test("a proxyId-only policy refuses dispatch with no applied proxy context", () => {
  proxyPolicy();
  assert.throws(
    () => assertManifestEgressAllowed("openai", "https://api.openai.com/v1/chat/completions", "any-model"),
    /requires applied proxy us-gateway/
  );
});

test("a proxyId-only policy passes when the applied proxy id matches", () => {
  proxyPolicy();
  runWithAppliedProxyCapture({ proxy: { proxyId: "us-gateway" } }, () => {
    assert.doesNotThrow(() =>
      assertManifestEgressAllowed("openai", "https://api.openai.com/v1/chat/completions", "any-model")
    );
  });
});

test("a mismatched or differently-shaped applied proxy still fails closed", () => {
  proxyPolicy();
  for (const proxy of [{ proxyId: "other-gateway" }, { name: "us-gateway" }, null, "us-gateway"]) {
    runWithAppliedProxyCapture({ proxy }, () => {
      assert.throws(() =>
        assertManifestEgressAllowed("openai", "https://api.openai.com/v1/chat/completions", "any-model")
      );
    });
  }
});

test("PROXY_FAIL_OPEN cannot bypass a matching compatibility policy", () => {
  proxyPolicy();
  const previous = process.env.PROXY_FAIL_OPEN;
  process.env.PROXY_FAIL_OPEN = "true";
  try {
    assert.throws(() =>
      assertManifestEgressAllowed("openai", "https://api.openai.com/v1/chat/completions", "any-model")
    );
  } finally {
    if (previous === undefined) delete process.env.PROXY_FAIL_OPEN;
    else process.env.PROXY_FAIL_OPEN = previous;
  }
});

test("a proxyId policy still enforces its baseUrl prefix when both are configured", () => {
  proxyPolicy({ baseUrl: "https://us-gateway.example.com/v1" });
  runWithAppliedProxyCapture({ proxy: { proxyId: "us-gateway" } }, () => {
    assert.doesNotThrow(() =>
      assertManifestEgressAllowed("openai", "https://us-gateway.example.com/v1/chat/completions", "any-model")
    );
    assert.throws(
      () => assertManifestEgressAllowed("openai", "https://direct.example/v1/chat/completions", "any-model"),
      /Egress URL is not allowed/
    );
  });
});
