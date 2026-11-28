// A1 — per-model/provider ordered key rotation. The config is injected the way
// an operator would inject it (MANIFEST_COMPAT_CONFIG + a temp JSON file), not
// by mocking modules, so the loader/cache behaviour is exercised too.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-key-rotation-"));
const CONFIG_FILE = path.join(TMP_DIR, "manifest-compat.json");
const PREV_CONFIG = process.env.MANIFEST_COMPAT_CONFIG;

process.env.MANIFEST_COMPAT_CONFIG = CONFIG_FILE;
fs.writeFileSync(CONFIG_FILE, "{}", "utf8");

const { clearManifestCompatConfigCache } = await import(
  "../../../src/lib/manifestCompat/config.ts"
);
const { runWithResilienceActionsContext, readResilienceActions } = await import(
  "../../../src/lib/usage/resilienceActionsContext.ts"
);
const { runWithManifestRecovery, getManifestRecovery, noteManifestRecovery } = await import(
  "../../../src/lib/manifestCompat/recovery/recoveryContext.ts"
);
const {
  resolveKeyOrder,
  createRotationState,
  keyRotationStateKey,
  markKeyLabelUsed,
  nextUnusedKeyLabel,
  selectManifestKeyId,
} = await import("../../../src/lib/manifestCompat/keyRotationRules/selector.ts");
const {
  resolveKeyForRequest,
  removeConnectionHealth,
  isManifestKeyIdEligible,
  recordKeyCooldown,
  recordKeyFailure,
  recordKeySuccess,
  getAllKeyHealth,
} = await import("../../../open-sse/services/apiKeyRotator.ts");

function writeConfig(config: unknown): void {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config), "utf8");
  clearManifestCompatConfigCache();
}

test.after(() => {
  if (PREV_CONFIG === undefined) delete process.env.MANIFEST_COMPAT_CONFIG;
  else process.env.MANIFEST_COMPAT_CONFIG = PREV_CONFIG;
  clearManifestCompatConfigCache();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ---------------------------------------------------------------------------
// Pure selector
// ---------------------------------------------------------------------------

test("resolveKeyOrder: model exact match wins over provider and default", () => {
  const rules = {
    default: ["primary", "extra_0"],
    providers: { openai: ["extra_1", "primary"] },
    models: { "gpt-4o": ["extra_2"] },
  };
  assert.deepEqual(resolveKeyOrder(rules, "openai", "gpt-4o"), ["extra_2"]);
});

test("resolveKeyOrder: provider wins over default when no model rule matches", () => {
  const rules = {
    default: ["primary", "extra_0"],
    providers: { openai: ["extra_1", "primary"] },
    models: { "gpt-4o": ["extra_2"] },
  };
  assert.deepEqual(resolveKeyOrder(rules, "openai", "other-model"), ["extra_1", "primary"]);
  assert.deepEqual(resolveKeyOrder(rules, "openai"), ["extra_1", "primary"]);
});

test("resolveKeyOrder: unknown provider/model falls back to default; no rules yields []", () => {
  const rules = {
    default: ["primary", "extra_0"],
    providers: { openai: ["extra_1"] },
    models: { "gpt-4o": ["extra_2"] },
  };
  assert.deepEqual(resolveKeyOrder(rules, "unknown-provider", "unknown-model"), [
    "primary",
    "extra_0",
  ]);
  assert.deepEqual(resolveKeyOrder(rules), ["primary", "extra_0"]);
  assert.deepEqual(resolveKeyOrder({ providers: { openai: ["extra_0"] } }, "anthropic"), []);
  assert.deepEqual(resolveKeyOrder(undefined, "openai", "gpt-4o"), []);
});

test("resolveKeyOrder: deduplicates and returns an ordered copy", () => {
  const configured = ["primary", "extra_0", "primary", "extra_1", "extra_0"];
  const result = resolveKeyOrder({ default: configured });
  assert.deepEqual(result, ["primary", "extra_0", "extra_1"]);
  assert.notEqual(result, configured, "must be a copy, not the configured array");
  configured.push("extra_9");
  assert.deepEqual(result, ["primary", "extra_0", "extra_1"]);
});

test("rotation state: stable key, mark used, next unused and exhaustion", () => {
  const state = createRotationState();
  assert.deepEqual(state, { usedKeyIds: [] });
  assert.equal(keyRotationStateKey("openai", "gpt-4o"), keyRotationStateKey("openai", "gpt-4o"));
  assert.notEqual(keyRotationStateKey("openai", "gpt-4o"), keyRotationStateKey("openai", "gpt-4"));
  // Structural encoding cannot collide for different (provider, model) pairs.
  assert.notEqual(keyRotationStateKey("openai: gpt", "4o"), keyRotationStateKey("openai", "gpt: 4o"));

  markKeyLabelUsed(state, "primary");
  markKeyLabelUsed(state, "primary"); // idempotent
  assert.deepEqual(state.usedKeyIds, ["primary"]);
  assert.equal(nextUnusedKeyLabel(state, ["primary", "extra_0"]), "extra_0");
  markKeyLabelUsed(state, "extra_0");
  assert.equal(nextUnusedKeyLabel(state, ["primary", "extra_0"]), null, "exhausted -> null");
});

test("selectManifestKeyId: intersects the order with available keys, then advances state", () => {
  writeConfig({
    keyRotationRules: {
      // "missing" must never be returned; the repeated extra_0 is deduped.
      default: ["missing", "extra_0", "primary", "extra_1", "extra_0"],
    },
  });
  const state = createRotationState();
  const input = {
    provider: "openai",
    model: "gpt-4o",
    primaryKey: "sk-primary",
    extraKeys: ["sk-extra-0", "sk-extra-1", ""],
    state,
  };
  assert.deepEqual(selectManifestKeyId(input), { keyId: "extra_0", key: "sk-extra-0" });
  assert.deepEqual(selectManifestKeyId(input), { keyId: "primary", key: "sk-primary" });
  assert.deepEqual(selectManifestKeyId(input), { keyId: "extra_1", key: "sk-extra-1" });
  assert.equal(selectManifestKeyId(input), null, "all available keys used -> null");
  assert.deepEqual(state.usedKeyIds, ["extra_0", "primary", "extra_1"]);
});

test("selectManifestKeyId: blank primary and blank extras are not available", () => {
  writeConfig({ keyRotationRules: { default: ["primary", "extra_0", "extra_1"] } });
  const state = createRotationState();
  const result = selectManifestKeyId({
    primaryKey: "",
    extraKeys: ["", "  ", "sk-extra-2"],
    state,
  });
  // Extras are filtered before indexing, so the sole valid extra is extra_0.
  assert.deepEqual(result, { keyId: "extra_0", key: "sk-extra-2" });
  assert.deepEqual(state.usedKeyIds, ["extra_0"]);
});

// ---------------------------------------------------------------------------
// Optional hook in resolveKeyForRequest
// ---------------------------------------------------------------------------

test("hook: a matching model rule overrides sticky and advances per (connection, model)", () => {
  writeConfig({
    keyRotationRules: {
      default: ["primary", "extra_0"],
      providers: { openai: ["extra_0", "primary"] },
      models: { "gpt-4o": ["extra_1", "primary"] },
    },
  });
  const id = "manifest-hook-model-rule";
  const context = { provider: "openai", model: "gpt-4o" };
  // Sticky points at "primary"; the model rule must win.
  assert.deepEqual(resolveKeyForRequest(id, "P", ["E0", "E1"], "primary", context), {
    keyId: "extra_1",
    key: "E1",
  });
  assert.deepEqual(resolveKeyForRequest(id, "P", ["E0", "E1"], "primary", context), {
    keyId: "primary",
    key: "P",
  });
  removeConnectionHealth(id);
});

test("hook: provider then default rules apply when no model rule matches", () => {
  writeConfig({
    keyRotationRules: {
      default: ["primary", "extra_0"],
      providers: { openai: ["extra_0", "primary"] },
      models: { "gpt-4o": ["extra_1"] },
    },
  });
  assert.deepEqual(
    resolveKeyForRequest(
      "manifest-hook-provider-rule",
      "P",
      ["E0", "E1"],
      "primary",
      { provider: "openai", model: "other-model" }
    ),
    { keyId: "extra_0", key: "E0" }
  );
  assert.deepEqual(
    resolveKeyForRequest(
      "manifest-hook-default-rule",
      "P",
      ["E0", "E1"],
      "primary",
      { provider: "anthropic", model: "other-model" }
    ),
    { keyId: "primary", key: "P" }
  );
  removeConnectionHealth("manifest-hook-provider-rule");
  removeConnectionHealth("manifest-hook-default-rule");
});

test("hook: no matching rule leaves upstream sticky + round-robin unchanged", () => {
  writeConfig({
    keyRotationRules: { providers: { openai: ["extra_0"] }, models: { "gpt-4o": ["extra_1"] } },
  });
  // Config exists but no rule matches this provider/model -> upstream path.
  assert.deepEqual(
    resolveKeyForRequest(
      "manifest-hook-no-match",
      "P",
      ["E0", "E1"],
      "extra_1",
      { provider: "anthropic", model: "other-model" }
    ),
    { keyId: "extra_1", key: "E1" }
  );

  // Empty config -> sticky still returned, with and without the new context arg.
  writeConfig({});
  assert.deepEqual(resolveKeyForRequest("manifest-hook-sticky-a", "P", ["E0"], "primary"), {
    keyId: "primary",
    key: "P",
  });
  assert.deepEqual(
    resolveKeyForRequest("manifest-hook-sticky-b", "P", ["E0"], "extra_0", {
      provider: "openai",
      model: "gpt-4o",
    }),
    { keyId: "extra_0", key: "E0" }
  );

  // Round-robin order is untouched when no rule matches.
  assert.deepEqual(
    resolveKeyForRequest("manifest-hook-rr", "P", ["E0"], null, {
      provider: "openai",
      model: "gpt-4o",
    }),
    { keyId: "primary", key: "P" }
  );
  assert.deepEqual(
    resolveKeyForRequest("manifest-hook-rr", "P", ["E0"], null, {
      provider: "openai",
      model: "gpt-4o",
    }),
    { keyId: "extra_0", key: "E0" }
  );

  for (const id of [
    "manifest-hook-no-match",
    "manifest-hook-sticky-a",
    "manifest-hook-sticky-b",
    "manifest-hook-rr",
  ]) {
    removeConnectionHealth(id);
  }
});

// ---------------------------------------------------------------------------
// Health / cooldown gate (money correctness)
// ---------------------------------------------------------------------------

test("isManifestKeyIdEligible: mirrors upstream health gates without mutating state", () => {
  const id = "manifest-eligibility-predicate";
  assert.equal(isManifestKeyIdEligible(id, "primary"), true);
  assert.equal(
    getAllKeyHealth()[`${id}:primary`],
    undefined,
    "a pure predicate must not create health state"
  );

  recordKeyCooldown(id, "primary", 60_000);
  assert.equal(isManifestKeyIdEligible(id, "primary"), false);
  assert.equal(isManifestKeyIdEligible(id, "extra_0"), true, "sibling keys are unaffected");

  recordKeyFailure(id, "extra_0"); // warning: still eligible
  assert.equal(isManifestKeyIdEligible(id, "extra_0"), true);
  recordKeyFailure(id, "extra_0"); // second failure -> invalid
  assert.equal(isManifestKeyIdEligible(id, "extra_0"), false);
  removeConnectionHealth(id);
});

test("selectManifestKeyId: injected eligibility predicate skips ineligible ids", () => {
  writeConfig({ keyRotationRules: { default: ["primary", "extra_0", "extra_1"] } });
  const state = createRotationState();
  const eligible = new Set(["extra_1"]);
  const input = {
    primaryKey: "P",
    extraKeys: ["E0", "E1"],
    state,
    isKeyEligible: (keyId: string) => eligible.has(keyId),
  };
  assert.deepEqual(selectManifestKeyId(input), { keyId: "extra_1", key: "E1" });
  assert.deepEqual(state.usedKeyIds, ["extra_1"], "ineligible ids are not marked used");

  const exhaustedState = createRotationState();
  assert.equal(
    selectManifestKeyId({ ...input, state: exhaustedState, isKeyEligible: () => false }),
    null
  );
  assert.deepEqual(exhaustedState.usedKeyIds, []);
});

test("hook: a cooling first key is skipped for the next eligible ordered key", () => {
  writeConfig({ keyRotationRules: { default: ["primary", "extra_0"] } });
  const id = "manifest-hook-cooling-first";
  recordKeyCooldown(id, "primary", 60_000);
  const context = { provider: "openai", model: "gpt-4o" };

  assert.deepEqual(resolveKeyForRequest(id, "P", ["E0"], "primary", context), {
    keyId: "extra_0",
    key: "E0",
  });

  // The cooling key was skipped, not marked used: once recovered it is first.
  recordKeySuccess(id, "primary");
  assert.deepEqual(resolveKeyForRequest(id, "P", ["E0"], "primary", context), {
    keyId: "primary",
    key: "P",
  });
  removeConnectionHealth(id);
});

test("hook: an invalid first key is skipped for the next eligible ordered key", () => {
  writeConfig({ keyRotationRules: { default: ["primary", "extra_0"] } });
  const id = "manifest-hook-invalid-first";
  recordKeyFailure(id, "primary");
  recordKeyFailure(id, "primary"); // threshold reached -> invalid
  assert.equal(isManifestKeyIdEligible(id, "primary"), false);

  assert.deepEqual(
    resolveKeyForRequest(id, "P", ["E0"], "primary", {
      provider: "openai",
      model: "gpt-4o",
    }),
    { keyId: "extra_0", key: "E0" }
  );
  removeConnectionHealth(id);
});

test("hook: when all ordered keys are ineligible, the upstream sticky path is used", () => {
  writeConfig({ keyRotationRules: { default: ["primary", "extra_0"] } });
  const id = "manifest-hook-all-ineligible";
  recordKeyCooldown(id, "primary", 60_000);
  recordKeyFailure(id, "extra_0");
  recordKeyFailure(id, "extra_0");
  const context = { provider: "openai", model: "gpt-4o" };

  // "extra_1" is outside the configured rule and eligible: upstream sticky wins.
  assert.deepEqual(resolveKeyForRequest(id, "P", ["E0", "E1"], "extra_1", context), {
    keyId: "extra_1",
    key: "E1",
  });

  // Falling through did not consume rotation state: recovered keys are first again.
  recordKeySuccess(id, "primary");
  recordKeySuccess(id, "extra_0");
  assert.deepEqual(resolveKeyForRequest(id, "P", ["E0", "E1"], "extra_1", context), {
    keyId: "primary",
    key: "P",
  });
  removeConnectionHealth(id);
});

// ---------------------------------------------------------------------------
// Recovery attribution via the existing per-attempt resilience ledger
// ---------------------------------------------------------------------------

test("ordered-rule selection notes one rotation in the attempt ledger", () => {
  writeConfig({ keyRotationRules: { default: ["primary", "extra_0"] } });
  const id = "manifest-attribution-selected";
  const context = { provider: "openai", model: "gpt-4o" };

  const snapshot = runWithResilienceActionsContext(() => {
    assert.deepEqual(resolveKeyForRequest(id, "P", ["E0"], "primary", context), {
      keyId: "primary",
      key: "P",
    });
    return readResilienceActions();
  });
  assert.deepEqual(snapshot?.rotations, 1);
  removeConnectionHealth(id);
});

test("no-config and no-match paths leave the attempt ledger snapshot null", () => {
  const context = { provider: "openai", model: "gpt-4o" };

  // No matching rule at all (file exists but rules target something else).
  writeConfig({ keyRotationRules: { providers: { anthropic: ["extra_0"] } } });
  const noMatch = runWithResilienceActionsContext(() => {
    assert.deepEqual(resolveKeyForRequest("manifest-attribution-no-match", "P", ["E0"], "primary", {
      provider: "x",
      model: "y",
    }), { keyId: "primary", key: "P" });
    return readResilienceActions();
  });
  assert.equal(noMatch, null);

  // Empty config — even with provider/model context supplied.
  writeConfig({});
  const noConfig = runWithResilienceActionsContext(() => {
    assert.deepEqual(resolveKeyForRequest("manifest-attribution-no-config", "P", ["E0"], "primary", context), {
      keyId: "primary",
      key: "P",
    });
    return readResilienceActions();
  });
  assert.equal(noConfig, null);

  for (const key of ["manifest-attribution-no-match", "manifest-attribution-no-config"]) {
    removeConnectionHealth(key);
  }
});

// ---------------------------------------------------------------------------
// A1: request-level recovery is success-only — key selection never publishes
// it. A rotated key may still fail, so `rotation` is derived only from a 2xx
// call-log row's per-attempt snapshot (see recovery-precedence.test.ts).
// ---------------------------------------------------------------------------

test("A1: an ordered-rule selection never publishes a request-level recovery note", () => {
  writeConfig({ keyRotationRules: { default: ["primary", "extra_0"] } });
  const id = "manifest-recovery-rotation-hook";
  const context = { provider: "openai", model: "gpt-4o" };

  const seen = runWithManifestRecovery(() => {
    assert.deepEqual(resolveKeyForRequest(id, "P", ["E0"], "primary", context), {
      keyId: "primary",
      key: "P",
    });
    return getManifestRecovery();
  });
  assert.equal(seen, undefined, "selection alone does not prove a successful rotation");
  assert.equal(getManifestRecovery(), undefined, "outside the request there is no slot");
  removeConnectionHealth(id);
});

test("A1: upstream sticky/fallback path and config-off never publish recovery", () => {
  const context = { provider: "openai", model: "gpt-4o" };

  // No matching rule -> upstream sticky path, no recovery note.
  writeConfig({ keyRotationRules: { providers: { anthropic: ["extra_0"] } } });
  const noMatch = runWithManifestRecovery(() => {
    assert.deepEqual(resolveKeyForRequest("manifest-recovery-no-match", "P", ["E0"], "primary", {
      provider: "x",
      model: "y",
    }), { keyId: "primary", key: "P" });
    return getManifestRecovery();
  });
  assert.equal(noMatch, undefined);

  // Config off (empty) -> no note even with provider/model context supplied.
  writeConfig({});
  const noConfig = runWithManifestRecovery(() => {
    assert.deepEqual(
      resolveKeyForRequest("manifest-recovery-no-config", "P", ["E0"], "primary", context),
      { keyId: "primary", key: "P" }
    );
    return getManifestRecovery();
  });
  assert.equal(noConfig, undefined);

  for (const key of ["manifest-recovery-no-match", "manifest-recovery-no-config"]) {
    removeConnectionHealth(key);
  }
});

test("A1: key selection never downgrades an already-higher recovery note", () => {
  writeConfig({ keyRotationRules: { default: ["primary", "extra_0"] } });
  const id = "manifest-recovery-precedence-hook";
  const seen = runWithManifestRecovery(() => {
    noteManifestRecovery("autofix");
    resolveKeyForRequest(id, "P", ["E0"], "primary", {
      provider: "openai",
      model: "gpt-4o",
    });
    return getManifestRecovery();
  });
  assert.equal(seen, "autofix", "an ordered selection leaves an existing note untouched");
  removeConnectionHealth(id);
});
