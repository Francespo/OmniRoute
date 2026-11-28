import assert from "node:assert/strict";
import test from "node:test";

import { resetDbInstance } from "@/lib/db/core";
import {
  deleteManifestTask,
  loadManifestTask,
  saveManifestTask,
  updateManifestTask,
  DEFAULT_MANIFEST_TASK_TTL_SECONDS,
  type ManifestTaskRecord,
} from "@/lib/db/manifestTasks";
import { asyncTaskFlags } from "@/lib/manifestCompat/asyncTasks/config";
import { isAsyncTaskTrigger, resolveTaskOwner } from "@/lib/manifestCompat/asyncTasks/owner";
import {
  extractAudioResult,
  formatAudioResult,
  subtitles,
} from "@/lib/manifestCompat/asyncTasks/formats";
import { mapFalStatus, normalizeVideoError, toVideoObject } from "@/lib/manifestCompat/asyncTasks/video";
import { fixtureJson, restoreConfigEnv, withConfig } from "./replay/helpers";

test.after(() => {
  resetDbInstance();
  restoreConfigEnv();
});

test("asyncTaskFlags is a strict no-op without an asyncTasks section", async () => {
  await withConfig(null, async () => {
    assert.deepEqual(asyncTaskFlags(), {
      audio: false,
      videos: false,
      ttlSeconds: DEFAULT_MANIFEST_TASK_TTL_SECONDS,
    });
  });
  await withConfig({ asyncTasks: { audio: true, ttlSeconds: 60 } }, async () => {
    assert.deepEqual(asyncTaskFlags(), { audio: true, videos: false, ttlSeconds: 60 });
  });
  await withConfig({ asyncTasks: { videos: true, ttlSeconds: 0 } }, async () => {
    assert.equal(asyncTaskFlags().ttlSeconds, DEFAULT_MANIFEST_TASK_TTL_SECONDS);
  });
});

test("isAsyncTaskTrigger requires the exact case-sensitive value", () => {
  const form = new FormData();
  form.append("model", "groq/whisper-large-v3");
  const base = new Request("https://gw.local/v1/audio/transcriptions", { method: "POST", body: form });
  assert.equal(isAsyncTaskTrigger(base, form), false);

  for (const value of ["true", "TRUE", "1", "false"]) {
    const request = new Request("https://gw.local/v1/audio/transcriptions", {
      method: "POST",
      headers: { "x-manifest-async": value },
    });
    assert.equal(isAsyncTaskTrigger(request, form), value === "true", value);
  }

  const asyncForm = new FormData();
  asyncForm.append("async", "true");
  const triggered = new Request("https://gw.local/v1/audio/transcriptions", {
    method: "POST",
    body: asyncForm,
  });
  assert.equal(isAsyncTaskTrigger(triggered, asyncForm), true);
});

const owner = resolveTaskOwner(new Request("https://gw.local/", {
  headers: { authorization: "Bearer unit-key" },
}));

function task(overrides: Partial<ManifestTaskRecord> = {}): ManifestTaskRecord {
  return {
    id: "atr_unit",
    kind: "audio",
    apiMode: "transcriptions",
    owner,
    model: "whisper-large-v3",
    createdAt: Math.floor(Date.now() / 1000),
    payload: {},
    result: { text: "hello" },
    error: null,
    status: "completed",
    ttlSeconds: 60,
    ...overrides,
  };
}

test("manifest task store binds kind and owner and applies TTL lazily", () => {
  saveManifestTask(task());
  assert.ok(loadManifestTask("atr_unit", { kind: "audio", owner }));
  assert.equal(loadManifestTask("atr_unit", { kind: "video", owner }), null);
  assert.equal(loadManifestTask("atr_unit", { owner: "another-owner" }), null);

  const updated = updateManifestTask("atr_unit", { status: "failed" });
  assert.equal(updated!.status, "failed");
  assert.equal(loadManifestTask("atr_unit", { owner })!.status, "failed");

  saveManifestTask(task({ id: "atr_expired", createdAt: 100, ttlSeconds: 10 }));
  assert.equal(loadManifestTask("atr_expired", { owner }), null, "expired task reads as missing");
  assert.equal(loadManifestTask("atr_expired", { owner, nowSeconds: 105 }), null);
  // With an explicit earlier clock the same row is still present before expiry.
  saveManifestTask(task({ id: "atr_fresh", createdAt: 1000, ttlSeconds: 60 }));
  assert.ok(loadManifestTask("atr_fresh", { owner, nowSeconds: 1001 }));

  deleteManifestTask("atr_unit");
  assert.equal(loadManifestTask("atr_unit", { owner }), null);
});

test("audio result extraction and subtitle projection match the staging fixtures", () => {
  const verbose = fixtureJson("audio-verbose.json");
  assert.deepEqual(extractAudioResult(verbose), verbose);
  assert.deepEqual(extractAudioResult("plain text"), { text: "plain text" });
  assert.equal(extractAudioResult({ language: "it" }), null);
  assert.equal(extractAudioResult(42), null);

  const srt = formatAudioResult(verbose as never, "srt");
  assert.equal(srt.contentType, "text/plain; charset=utf-8");
  assert.match(srt.body, /^1\n00:00:00,000 --> 00:00:02,500\nBuongiorno/);
  const vtt = formatAudioResult(verbose as never, "vtt");
  assert.match(vtt.body, /^WEBVTT\n\n00:00:00\.000 --> 00:00:02\.500/);

  const fallback = subtitles({ text: "hi", duration: 2.5 }, "srt");
  assert.equal(fallback, "1\n00:00:00,000 --> 00:00:02,500\nhi\n");
});

test("video object and error normalization keep the provider-shaped keys", () => {
  const video = toVideoObject(
    task({
      kind: "video",
      apiMode: undefined,
      status: "completed",
      result: {
        created_at: 1700000000,
        progress: 100,
        seconds: 10,
        size: "720P",
        url: "https://cdn.example.test/clip.mp4",
        error: null,
      },
    })
  );
  assert.deepEqual(Object.keys(video).sort(), [
    "created_at", "error", "id", "model", "object", "progress", "seconds", "size", "status", "url",
  ].sort());
  assert.equal(video.object, "video");
  assert.equal(video.id, "atr_unit");
  assert.equal(video.progress, 100);
  assert.equal(video.url, "https://cdn.example.test/clip.mp4");
  assert.equal(video.error, null);

  assert.deepEqual(normalizeVideoError("boom"), { message: "boom" });
  assert.deepEqual(normalizeVideoError({ message: "boom" }), { message: "boom" });
  assert.equal(normalizeVideoError(null), null);
  assert.equal(mapFalStatus("IN_PROGRESS"), "processing");
});
