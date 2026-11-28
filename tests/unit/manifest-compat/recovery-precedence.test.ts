// A1 — request-level Manifest recovery category: precedence, propagation and
// success-only call-log publish. No module mocks: the real ALS store and the
// real call-log sink are used (isolated DATA_DIR from tests/_setup).
import test from "node:test";
import assert from "node:assert/strict";

const {
  runWithManifestRecovery,
  noteManifestRecovery,
  getManifestRecovery,
} = await import("../../../src/lib/manifestCompat/recovery/recoveryContext.ts");
const { runWithResilienceActionsContext, noteResilienceAction } = await import(
  "../../../src/lib/usage/resilienceActionsContext.ts"
);
const { getDbInstance, resetDbInstance } = await import("../../../src/lib/db/core.ts");
const { saveCallLog, parseResilienceActions } = await import(
  "../../../src/lib/usage/callLogs.ts"
);

const INSERTED_IDS: string[] = [];

function entry(id: string, status: number) {
  INSERTED_IDS.push(id);
  return {
    id,
    timestamp: new Date().toISOString(),
    method: "POST",
    path: "/v1/chat/completions",
    status,
    model: "model-x",
    provider: "provider-x",
    duration: 1,
    tokens: { input: 11, output: 7 },
    requestBody: null,
    responseBody: null,
  };
}

function rowFor(id: string): Record<string, unknown> | undefined {
  return getDbInstance()
    .prepare("SELECT resilience_actions, tokens_in, tokens_out FROM call_logs WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;
}

test.after(() => {
  const db = getDbInstance();
  const del = db.prepare("DELETE FROM call_logs WHERE id = ?");
  for (const id of INSERTED_IDS) del.run(id);
  resetDbInstance();
});

// ---------------------------------------------------------------------------
// Precedence / rank
// ---------------------------------------------------------------------------

test("precedence: fallback -> rotation -> autofix, monotone, invalid ignored", () => {
  assert.equal(getManifestRecovery(), undefined, "no store outside a request");
  noteManifestRecovery("autofix"); // outside a store: no-op, must not throw

  runWithManifestRecovery(() => {
    assert.equal(getManifestRecovery(), undefined);
    noteManifestRecovery("fallback");
    assert.equal(getManifestRecovery(), "fallback");
    noteManifestRecovery("rotation");
    assert.equal(getManifestRecovery(), "rotation");
    noteManifestRecovery("autofix");
    assert.equal(getManifestRecovery(), "autofix");

    // A lower rank never downgrades a higher one.
    noteManifestRecovery("rotation");
    noteManifestRecovery("fallback");
    assert.equal(getManifestRecovery(), "autofix");

    // Unknown values are ignored without throwing.
    for (const bad of ["bogus", "", null, undefined, 1, {}, []]) noteManifestRecovery(bad);
    assert.equal(getManifestRecovery(), "autofix");
  });
  assert.equal(getManifestRecovery(), undefined, "slot does not leak out of the request");
});

test("precedence: an already-higher note wins regardless of arrival order", () => {
  runWithManifestRecovery(() => {
    noteManifestRecovery("autofix");
    noteManifestRecovery("rotation");
    assert.equal(getManifestRecovery(), "autofix");
  });
  runWithManifestRecovery(() => {
    noteManifestRecovery("rotation");
    noteManifestRecovery("fallback");
    assert.equal(getManifestRecovery(), "rotation");
  });
});

// ---------------------------------------------------------------------------
// Request scope
// ---------------------------------------------------------------------------

test("request scope: nested async notes reach the same slot; requests stay isolated", async () => {
  await Promise.all([
    runWithManifestRecovery(async () => {
      await Promise.resolve();
      noteManifestRecovery("rotation");
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(getManifestRecovery(), "rotation");
      await (async () => {
        noteManifestRecovery("autofix");
      })();
      assert.equal(getManifestRecovery(), "autofix");
    }),
    runWithManifestRecovery(async () => {
      await Promise.resolve();
      assert.equal(getManifestRecovery(), undefined, "sibling request is unaffected");
      noteManifestRecovery("fallback");
      assert.equal(getManifestRecovery(), "fallback");
    }),
  ]);
});

// ---------------------------------------------------------------------------
// Success-only call-log publish
// ---------------------------------------------------------------------------

test("call log: manifest_recovery publishes on 2xx, not on non-2xx", async () => {
  const okId = "manifest-recovery-2xx";
  const failId = "manifest-recovery-5xx";
  await runWithManifestRecovery(async () => {
    noteManifestRecovery("rotation");
    await saveCallLog(entry(okId, 200));
    await saveCallLog(entry(failId, 500));
  });

  const ok = rowFor(okId);
  const fail = rowFor(failId);
  assert.ok(ok);
  assert.ok(fail);
  assert.deepEqual(parseResilienceActions(ok.resilience_actions), {
    manifest_recovery: "rotation",
  });
  assert.equal(fail.resilience_actions, null, "a failed row never publishes the category");
});

test("call log: no note (config off) and metadata-only rows stay null on 2xx", async () => {
  const offId = "manifest-recovery-off";
  const metaId = "manifest-recovery-metadata";
  await runWithManifestRecovery(async () => {
    await saveCallLog(entry(offId, 200)); // no note at all
    noteManifestRecovery("autofix");
    await saveCallLog(entry(metaId, 200), true);
  });
  assert.equal(rowFor(offId)?.resilience_actions, null);
  assert.equal(rowFor(metaId)?.resilience_actions, null);
});

test("call log: merges into the existing per-attempt snapshot without double rows", async () => {
  const id = "manifest-recovery-merge";
  await runWithManifestRecovery(() =>
    runWithResilienceActionsContext(async () => {
      noteResilienceAction({ rotations: 2 });
      noteManifestRecovery("rotation");
      await saveCallLog(entry(id, 200));
    })
  );
  assert.deepEqual(parseResilienceActions(rowFor(id)?.resilience_actions), {
    rotations: 2,
    manifest_recovery: "rotation",
  });
  const count = getDbInstance()
    .prepare("SELECT COUNT(*) AS n FROM call_logs WHERE id = ?")
    .get(id) as { n: number };
  assert.equal(count.n, 1, "no second call-log row was created");
});

test("call log: token/cost columns are unchanged by the recovery merge", async () => {
  const withId = "manifest-recovery-costs-with";
  const withoutId = "manifest-recovery-costs-without";
  const tokens = { input: 100, output: 40, cache_read: 12 };
  await runWithManifestRecovery(async () => {
    noteManifestRecovery("autofix");
    await saveCallLog({ ...entry(withId, 200), tokens });
  });
  await saveCallLog({ ...entry(withoutId, 200), tokens });

  const cols =
    "tokens_in, tokens_out, tokens_cache_read, tokens_cache_creation, cache_write_cost_usd, cache_write_priced_tokens";
  const db = getDbInstance();
  const withRow = db.prepare(`SELECT ${cols} FROM call_logs WHERE id = ?`).get(withId);
  const withoutRow = db.prepare(`SELECT ${cols} FROM call_logs WHERE id = ?`).get(withoutId);
  assert.deepEqual(withRow, withoutRow, "recovery publish touched no token or cost column");
});
