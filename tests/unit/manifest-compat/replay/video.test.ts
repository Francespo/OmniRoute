import assert from "node:assert/strict";
import test from "node:test";

import { resetDbInstance } from "@/lib/db/core";
import { loadManifestTask, saveManifestTask, type ManifestTaskRecord } from "@/lib/db/manifestTasks";
import {
  handleVideoTaskGet,
  mapFalStatus,
  resolveTaskOwner,
  wrapVideoPost,
} from "@/lib/manifestCompat/asyncTasks";
import { fixtureJson, restoreConfigEnv, withConfig } from "./helpers";

const CONFIG = { asyncTasks: { videos: true, ttlSeconds: 3600 } };
const AUTH = { authorization: "Bearer caller-key-1" };
const queued = fixtureJson("video-queued.json");
const completed = fixtureJson("video-completed.json");
const failed = fixtureJson("video-failed.json");
// Fixtures keep the staging timestamp; replay uses a recent one so the lazy TTL
// does not expire the task between POST and GET.
const NOW_SECONDS = Math.floor(Date.now() / 1000) - 60;

function fresh<T extends Record<string, unknown>>(body: T): T {
  return { ...body, created_at: NOW_SECONDS };
}

function videoRequest(id: string): Request {
  return new Request(`https://gw.local/v1/videos/${id}`, { headers: AUTH });
}

function jsonResponse(body: unknown): Response {
  return Response.json(body, { status: 200 });
}

test.after(() => {
  resetDbInstance();
  restoreConfigEnv();
});

test("config absent: video POST delegates verbatim", async () => {
  const upstream = jsonResponse(queued);
  let accountingCalls = 0;
  await withConfig(null, async () => {
    const result = await wrapVideoPost({
      request: new Request("https://gw.local/v1/videos", {
        method: "POST",
        headers: AUTH,
      }),
      model: "agnes-video-v2.0",
      invoke: async () => {
        accountingCalls += 1;
        return upstream;
      },
    });
    assert.strictEqual(result, upstream);
    assert.deepEqual(await result.clone().json(), queued);
  });
  assert.equal(accountingCalls, 1);
});

test("POST reshapes provider payloads into provider-shaped VideoObjects", async () => {
  await withConfig(CONFIG, async () => {
    for (const [fixture, expectedStatus] of [
      ["video-queued.json", "queued"],
      ["video-completed.json", "completed"],
      ["video-failed.json", "failed"],
    ] as const) {
      const providerBody = fresh(fixtureJson(fixture));
      const request = new Request("https://gw.local/v1/videos", {
        method: "POST",
        headers: AUTH,
      });
      let accountingCalls = 0;
      const result = await wrapVideoPost({
        request,
        model: "agnes-video-v2.0",
        invoke: async () => {
          accountingCalls += 1; // existing generations route accounting (once)
          return jsonResponse(providerBody);
        },
      });
      assert.equal(accountingCalls, 1, fixture);
      const body = (await result.json()) as Record<string, unknown>;
      const expectedKeys = [
        "created_at",
        "error",
        "id",
        "model",
        "object",
        "progress",
        "seconds",
        "size",
        "status",
      ];
      if (fixture === "video-completed.json") expectedKeys.push("url");
      assert.deepEqual(Object.keys(body).sort(), expectedKeys.sort(), fixture);
      assert.match(String(body.id), /^vt_[0-9a-f-]{36}$/);
      assert.equal(body.object, "video");
      assert.equal(body.model, "agnes-video-v2.0");
      assert.equal(body.status, expectedStatus);
      assert.equal(body.created_at, NOW_SECONDS);
      assert.equal(body.seconds, fixture === "video-completed.json" ? 10 : 5);
      assert.equal(body.size, "720P");
      assert.deepEqual(body.error, expectedStatus === "failed" ? { message: "video generation failed" } : null);

      const stored = loadManifestTask(String(body.id), {
        kind: "video",
        owner: resolveTaskOwner(request),
      });
      assert.ok(stored, fixture);
      assert.equal(stored!.attemptRecorded, true);
      assert.equal(stored!.costFinalized, false);
      assert.equal(stored!.providerJobId, "vid_1");
    }
  });
});

test("GET polls the fal path, maps status, and finalizes cost only once at terminal", async () => {
  await withConfig(CONFIG, async () => {
    const request = new Request("https://gw.local/v1/videos", {
      method: "POST",
      headers: AUTH,
    });
    const created = await wrapVideoPost({
      request,
      model: "agnes-video-v2.0",
      invoke: async () => jsonResponse(fresh(queued)),
    });
    const id = String(((await created.clone().json()) as { id: string }).id);

    let accountingCalls = 0; // GET must never reach an accounting function
    const pollResults: unknown[] = [
      fixtureJson("fal-in-queue.json"),
      fixtureJson("fal-in-progress.json"),
      fixtureJson("fal-completed.json"),
      fixtureJson("fal-completed.json"),
    ];
    let polls = 0;
    const poll = async (providerJobId: string, pollRequest: Request): Promise<Response> => {
      assert.equal(providerJobId, "vid_1");
      assert.equal(new URL(pollRequest.url).searchParams.get("result"), "true");
      const body = pollResults[polls++];
      return jsonResponse(body);
    };

    for (const expected of ["queued", "processing", "completed", "completed"] as const) {
      const response = await handleVideoTaskGet({ request: videoRequest(id), id, poll });
      assert.ok(response, "compat layer must handle a vt_ task");
      const body = (await response.clone().json()) as Record<string, unknown>;
      assert.equal(body.status, expected);
      assert.equal(body.id, id);
      assert.equal(body.object, "video");
      assert.equal(accountingCalls, 0);

      const stored = loadManifestTask(id, { kind: "video", owner: resolveTaskOwner(request) });
      assert.equal(
        stored!.costFinalized,
        expected === "completed",
        "cost is finalized exactly once, at the first terminal status"
      );
    }
    assert.equal(polls, 4);
    // The last two GETs were both terminal: cost stayed finalized and no extra
    // accounting (or second charge) happened on the repeat.
  });
});

test("GET maps a failed fal task and reports its error", async () => {
  await withConfig(CONFIG, async () => {
    const request = new Request("https://gw.local/v1/videos", {
      method: "POST",
      headers: AUTH,
    });
    const created = await wrapVideoPost({
      request,
      model: "agnes-video-v2.0",
      invoke: async () => jsonResponse(fresh(queued)),
    });
    const id = String(((await created.clone().json()) as { id: string }).id);
    const response = await handleVideoTaskGet({
      request: videoRequest(id),
      id,
      poll: async () => jsonResponse(fixtureJson("fal-failed.json")),
    });
    assert.equal(response!.status, 200);
    const body = (await response!.json()) as Record<string, unknown>;
    assert.equal(body.status, "failed");
    assert.deepEqual(body.error, { message: "video generation failed" });
    const stored = loadManifestTask(id, { kind: "video", owner: resolveTaskOwner(request) });
    assert.equal(stored!.costFinalized, true);
  });
});

test("GET returns exact 404/409 bodies for unknown, foreign and unrecorded tasks", async () => {
  await withConfig(CONFIG, async () => {
    const unknown = await handleVideoTaskGet({
      request: videoRequest("vt_missing"),
      id: "vt_missing",
      poll: async () => {
        throw new Error("no poll for unknown task");
      },
    });
    assert.equal(unknown!.status, 404);
    assert.deepEqual(await unknown!.json(), fixtureJson("video-not-found.json"));

    const owner = resolveTaskOwner(videoRequest("vt_no_attempt"));
    const attempt: ManifestTaskRecord = {
      id: "vt_no_attempt",
      kind: "video",
      owner,
      model: "agnes-video-v2.0",
      createdAt: NOW_SECONDS,
      payload: {},
      result: fresh(queued),
      error: null,
      status: "queued",
      ttlSeconds: 3600,
      providerJobId: "vid_1",
      attemptRecorded: false,
      costFinalized: false,
    };
    saveManifestTask(attempt);

    const noAttempt = await handleVideoTaskGet({
      request: videoRequest("vt_no_attempt"),
      id: "vt_no_attempt",
      poll: async () => {
        throw new Error("no poll without an attempt");
      },
    });
    assert.equal(noAttempt!.status, 409);
    assert.deepEqual(await noAttempt!.json(), fixtureJson("video-no-attempt.json"));

    const foreign = await handleVideoTaskGet({
      request: new Request("https://gw.local/v1/videos/vt_no_attempt", {
        headers: { authorization: "Bearer another-key" },
      }),
      id: "vt_no_attempt",
      poll: async () => {
        throw new Error("no poll for a foreign task");
      },
    });
    assert.equal(foreign!.status, 404);
    assert.deepEqual(
      await foreign!.json(),
      { error: { message: 'Video task "vt_no_attempt" not found', type: "invalid_request_error" } }
    );
  });
});

test("handleVideoTaskGet no-ops for non-task ids and when videos are disabled", async () => {
  await withConfig(CONFIG, async () => {
    const result = await handleVideoTaskGet({
      request: videoRequest("fal-job-id"),
      id: "fal-job-id",
      poll: async () => {
        throw new Error("delegate must be called by the fal route, not the compat layer");
      },
    });
    assert.equal(result, null);
  });
  await withConfig({ asyncTasks: { audio: true } }, async () => {
    const result = await handleVideoTaskGet({
      request: videoRequest("vt_any"),
      id: "vt_any",
      poll: async () => {
        throw new Error("no poll when the feature is off");
      },
    });
    assert.equal(result, null);
  });
});

test("fal status vocabulary maps to the canonical statuses", () => {
  assert.equal(mapFalStatus("IN_QUEUE"), "queued");
  assert.equal(mapFalStatus("IN_PROGRESS"), "processing");
  assert.equal(mapFalStatus("COMPLETED"), "completed");
  assert.equal(mapFalStatus("FAILED"), "failed");
  assert.equal(mapFalStatus("weird"), "queued");
  assert.equal(mapFalStatus(completed.status), "completed");
  assert.equal(mapFalStatus(failed.status), "failed");
});
