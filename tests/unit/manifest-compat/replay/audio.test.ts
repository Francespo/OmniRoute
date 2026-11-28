import assert from "node:assert/strict";
import test from "node:test";

import { resetDbInstance } from "@/lib/db/core";
import {
  loadManifestTask,
  saveManifestTask,
  type ManifestTaskRecord,
} from "@/lib/db/manifestTasks";
import {
  getAudioTaskResponse,
  resolveTaskOwner,
  wrapAudioPost,
} from "@/lib/manifestCompat/asyncTasks";
import {
  fixtureJson,
  fixtureText,
  multipartRequest,
  providerResponse,
  restoreConfigEnv,
  withConfig,
} from "./helpers";

const CONFIG = { asyncTasks: { audio: true, ttlSeconds: 3600 } };
const AUTH = { authorization: "Bearer caller-key-1" };
const verbose = fixtureJson<{ text: string; duration: number; language: string }>("audio-verbose.json");

test.after(() => {
  resetDbInstance();
  restoreConfigEnv();
});

test("config absent: POST delegates verbatim and never stores a task", async () => {
  const { request, formData } = multipartRequest("https://gw.local/v1/audio/transcriptions", {
    model: "groq/whisper-large-v3",
  }, { ...AUTH, "x-manifest-async": "true" });
  const upstream = providerResponse(verbose);
  let delegateCalls = 0;
  let accountingCalls = 0;

  await withConfig(null, async () => {
    const result = await wrapAudioPost({
      request,
      formData,
      apiMode: "transcriptions",
      model: "groq/whisper-large-v3",
      invoke: async () => {
        delegateCalls += 1;
        accountingCalls += 1; // stands in for price/record/call-log in the real route
        return upstream;
      },
    });
    assert.strictEqual(result, upstream, "response must be byte-identical with config off");
    assert.deepEqual(await result.clone().json(), verbose);
  });
  assert.equal(delegateCalls, 1);
  assert.equal(accountingCalls, 1);
});

test("X-Manifest-Async POST stores one task and reshapes a provider-shaped response", async () => {
  await withConfig(CONFIG, async () => {
    const { request, formData } = multipartRequest(
      "https://gw.local/v1/audio/transcriptions",
      { model: "groq/whisper-large-v3", response_format: "verbose_json" },
      { ...AUTH, "x-manifest-async": "true" }
    );
    const startTimeMs = Date.now();
    let delegateCalls = 0;
    let accountingCalls = 0;
    const result = await wrapAudioPost({
      request,
      formData,
      apiMode: "transcriptions",
      model: "groq/whisper-large-v3",
      startTimeMs,
      invoke: async () => {
        delegateCalls += 1;
        accountingCalls += 1;
        return providerResponse(verbose);
      },
    });

    assert.equal(result.status, 200);
    assert.equal(delegateCalls, 1);
    assert.equal(accountingCalls, 1);
    const body = (await result.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body), [
      "id",
      "object",
      "status",
      "created_at",
      "model",
      "api_mode",
      "result",
      "error",
    ]);
    assert.match(String(body.id), /^atr_[0-9a-f-]{36}$/);
    assert.equal(body.object, "audio.transcription");
    assert.equal(body.status, "completed");
    assert.equal(body.created_at, Math.floor(startTimeMs / 1000));
    assert.equal(body.model, "whisper-large-v3");
    assert.equal(body.api_mode, "transcriptions");
    assert.deepEqual(body.result, verbose);
    assert.equal(body.error, null);

    const stored = loadManifestTask(String(body.id), {
      kind: "audio",
      owner: resolveTaskOwner(request),
    });
    assert.ok(stored, "task must be persisted under the caller's owner");
    assert.equal(stored!.status, "completed");
    assert.equal(stored!.ttlSeconds, 3600);
    assert.deepEqual(stored!.result, verbose);
  });
});

test("multipart async=true triggers; async=TRUE does not", async () => {
  await withConfig(CONFIG, async () => {
    for (const [fieldValue, expected] of [
      ["true", true],
      ["TRUE", false],
    ] as const) {
      const { request, formData } = multipartRequest("https://gw.local/v1/audio/translations", {
        model: "groq/whisper-large-v3",
        async: fieldValue,
      }, AUTH);
      let calls = 0;
      const result = await wrapAudioPost({
        request,
        formData,
        apiMode: "translations",
        model: "groq/whisper-large-v3",
        invoke: async () => {
          calls += 1;
          return providerResponse(verbose);
        },
      });
      assert.equal(calls, 1);
      const body = (await result.clone().json()) as Record<string, unknown>;
      assert.equal(body.object === "audio.translation", expected, `async=${fieldValue}`);
      if (expected) {
        assert.equal(body.api_mode, "translations");
        assert.match(String(body.id), /^atr_/);
      } else {
        assert.deepEqual(body, verbose);
      }
    }
  });
});

test("GET reads only the local store and projects every Manifest format", async () => {
  await withConfig(CONFIG, async () => {
    const { request: postRequest, formData } = multipartRequest(
      "https://gw.local/v1/audio/transcriptions",
      { model: "groq/whisper-large-v3" },
      { ...AUTH, "x-manifest-async": "true" }
    );
    const created = await wrapAudioPost({
      request: postRequest,
      formData,
      apiMode: "transcriptions",
      model: "groq/whisper-large-v3",
      invoke: async () => providerResponse(verbose),
    });
    const id = String(((await created.clone().json()) as { id: string }).id);

    const originalFetch = globalThis.fetch;
    let providerCalls = 0;
    globalThis.fetch = (async () => {
      providerCalls += 1;
      throw new Error("GET must never call a provider");
    }) as typeof fetch;
    try {
      const taskResponse = await getAudioTaskResponse({
        request: new Request(`https://gw.local/v1/audio/transcriptions/${id}`, { headers: AUTH }),
        id,
        apiMode: "transcriptions",
      });
      assert.equal(taskResponse.status, 200);
      const task = (await taskResponse.clone().json()) as Record<string, unknown>;
      assert.equal(task.id, id);
      assert.deepEqual(task.result, verbose);

      for (const [format, expected] of [
        ["text", verbose.text],
        ["json", JSON.stringify({ text: verbose.text })],
        ["srt", fixtureText("audio-srt.txt")],
        ["vtt", fixtureText("audio-vtt.txt")],
        ["verbose_json", JSON.stringify(verbose)],
      ] as const) {
        const response = await getAudioTaskResponse({
          request: new Request(
            `https://gw.local/v1/audio/transcriptions/${id}?format=${format}`,
            { headers: AUTH }
          ),
          id,
          apiMode: "transcriptions",
        });
        assert.equal(response.status, 200, format);
        assert.equal(await response.text(), expected, format);
      }
      assert.equal(providerCalls, 0, "no provider poll for a completed audio task");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("GET returns exact 404/409 bodies and binds tasks to one owner", async () => {
  await withConfig(CONFIG, async () => {
    const missing = await getAudioTaskResponse({
      request: new Request("https://gw.local/v1/audio/transcriptions/atr_missing", {
        headers: AUTH,
      }),
      id: "atr_missing",
      apiMode: "transcriptions",
    });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), fixtureJson("audio-not-found.json"));

    const noTranscript: ManifestTaskRecord = {
      id: "atr_empty",
      kind: "audio",
      apiMode: "transcriptions",
      owner: resolveTaskOwner(new Request("https://gw.local/", { headers: AUTH })),
      model: "whisper-large-v3",
      createdAt: Math.floor(Date.now() / 1000),
      payload: {},
      result: null,
      error: null,
      status: "completed",
      ttlSeconds: 3600,
    };
    saveManifestTask(noTranscript);
    const empty = await getAudioTaskResponse({
      request: new Request("https://gw.local/v1/audio/translations/atr_empty", { headers: AUTH }),
      id: "atr_empty",
      apiMode: "translations",
    });
    assert.equal(empty.status, 409);
    assert.deepEqual(await empty.json(), fixtureJson("audio-no-transcript.json"));

    const otherCaller = await getAudioTaskResponse({
      request: new Request("https://gw.local/v1/audio/transcriptions/atr_empty", {
        headers: { authorization: "Bearer another-key" },
      }),
      id: "atr_empty",
      apiMode: "transcriptions",
    });
    assert.equal(otherCaller.status, 404);
    assert.deepEqual(
      await otherCaller.json(),
      { error: { message: 'Audio task "atr_empty" not found', type: "invalid_request_error" } }
    );
  });
});

test("provider failure passes through untouched and stores no task", async () => {
  await withConfig(CONFIG, async () => {
    const { request, formData } = multipartRequest(
      "https://gw.local/v1/audio/transcriptions",
      { model: "groq/whisper-large-v3" },
      { ...AUTH, "x-manifest-async": "true" }
    );
    const failure = new Response(JSON.stringify({ error: { message: "rate limited" } }), {
      status: 429,
      headers: { "Content-Type": "application/json" },
    });
    let calls = 0;
    const result = await wrapAudioPost({
      request,
      formData,
      apiMode: "transcriptions",
      model: "groq/whisper-large-v3",
      invoke: async () => {
        calls += 1;
        return failure;
      },
    });
    assert.strictEqual(result, failure);
    assert.equal(result.status, 429);
    assert.equal(calls, 1);
  });
});
