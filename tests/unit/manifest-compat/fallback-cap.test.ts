/** A13: fallback chains accept at most 15 entries without changing the data shape. */

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { MAX_FALLBACKS } from "@/shared/constants/fallbackLimits";
import {
  fallbackChainEntrySchema,
  registerFallbackSchema,
} from "@/shared/validation/schemas/routing";

const ROUTE_SOURCE = fs.readFileSync("src/app/api/fallback/chains/route.ts", "utf8");

test("MAX_FALLBACKS is 15 and the register schema enforces it", () => {
  assert.equal(MAX_FALLBACKS, 15);
  const chain = Array.from({ length: MAX_FALLBACKS }, (_, index) => ({
    provider: `provider-${index}`,
    priority: index + 1,
    enabled: true,
  }));
  assert.equal(registerFallbackSchema.safeParse({ model: "gpt-4o", chain }).success, true);

  const tooLong = registerFallbackSchema.safeParse({
    model: "gpt-4o",
    chain: [...chain, { provider: "one-too-many" }],
  });
  assert.equal(tooLong.success, false);
  assert.match(tooLong.success ? "" : tooLong.error.issues[0].message, /at most 15 providers/);

  assert.equal(registerFallbackSchema.safeParse({ model: "gpt-4o", chain: [] }).success, false);
});

test("chain entry shape is unchanged", () => {
  const parsed = fallbackChainEntrySchema.safeParse({
    provider: "provider-a",
    priority: 1,
    enabled: true,
    extra: "preserved",
  });
  assert.equal(parsed.success, true);
  assert.deepEqual(Object.keys(parsed.success ? parsed.data : {}).sort(), [
    "enabled",
    "extra",
    "priority",
    "provider",
  ]);
});

test("fallback-chains route validates with the capped schema before registering", () => {
  assert.ok(ROUTE_SOURCE.includes("registerFallbackSchema"));
  assert.ok(ROUTE_SOURCE.includes("validateBody("));
  const validationAt = ROUTE_SOURCE.indexOf("validateBody(registerFallbackSchema, rawBody)");
  const registerAt = ROUTE_SOURCE.indexOf("registerFallback(");
  assert.ok(validationAt > 0);
  assert.ok(registerAt > validationAt, "an oversized chain must be rejected before registration");
});
