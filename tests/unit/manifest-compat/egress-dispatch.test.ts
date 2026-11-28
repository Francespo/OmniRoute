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

test("a proxyId-only policy is refused instead of silently going direct", () => {
  configure({
    egressPolicies: [
      { provider: "openai", region: "US", proxyId: "us-gateway" },
    ],
  });
  assert.throws(
    () => assertManifestEgressAllowed("openai", "https://api.openai.com/v1/chat/completions", "any-model"),
    /proxyId-only is not enforced yet/
  );
});
