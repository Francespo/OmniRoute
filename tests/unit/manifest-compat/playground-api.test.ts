/**
 * Focused tests for the Playground data/API surfaces: request validation,
 * single native delegation (no double accounting), and owner-scoped run store.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { resetDbInstance } from "@/lib/db/core";
import {
  deletePlaygroundRun,
  listPlaygroundRuns,
  loadPlaygroundRun,
  savePlaygroundRun,
  updatePlaygroundRun,
  type PlaygroundRunRecord,
} from "@/lib/db/playgroundRuns";
import {
  buildPlaygroundBody,
  playgroundRunSchema,
  streamPlaygroundRun,
  type PlaygroundDelegates,
} from "@/app/api/playground/run/dispatch";

const RUN_ROUTE_SOURCE = fs.readFileSync("src/app/api/playground/run/route.ts", "utf8");
const VIDEO_ROUTE_SOURCE = fs.readFileSync(
  "src/app/api/playground/videos/[taskId]/route.ts",
  "utf8"
);

test.after(() => {
  resetDbInstance();
});

test("playground run schema validates output kind, model/label and prompt/messages", () => {
  const minimal = playgroundRunSchema.safeParse({ model: "openai/gpt-4o", prompt: "hello" });
  assert.equal(minimal.success, true);
  assert.equal(minimal.success && minimal.data.outputKind, "text");

  assert.equal(playgroundRunSchema.safeParse({ prompt: "hello" }).success, false);
  assert.equal(playgroundRunSchema.safeParse({ model: "openai/gpt-4o" }).success, false);
  assert.equal(
    playgroundRunSchema.safeParse({ providerKeyLabel: "primary", messages: [{ role: "user", content: "hi" }] }).success,
    true
  );
  assert.equal(
    playgroundRunSchema.safeParse({ model: "m", prompt: "p", outputKind: "audio" }).success,
    false
  );
});

test("native body contains only model/prompt/messages and allowlisted primitive options", () => {
  const parsed = playgroundRunSchema.safeParse({
    model: "openai/gpt-4o",
    prompt: "draw",
    outputKind: "image",
    n: 2,
    size: "1024x1024",
    options: { temperature: 0.4, apiKey: "should-not-pass", quality: "hd" },
  });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  const body = buildPlaygroundBody(parsed.data, "openai/gpt-4o");
  assert.equal(body.model, "openai/gpt-4o");
  assert.equal(body.prompt, "draw");
  assert.equal(body.n, 2);
  assert.equal(body.quality, "hd");
  assert.equal(body.apiKey, undefined);
  assert.equal("apiKey" in body, false);

  const text = playgroundRunSchema.safeParse({
    model: "openai/gpt-4o",
    systemPrompt: "be brief",
    messages: [{ role: "user", content: "hi" }],
    options: { max_tokens: 64 },
  });
  assert.equal(text.success, true);
  if (!text.success) return;
  const textBody = buildPlaygroundBody(text.data, "openai/gpt-4o");
  assert.equal(textBody.stream, true);
  assert.deepEqual(textBody.messages, [{ role: "user", content: "hi" }]);
  assert.equal(textBody.max_tokens, 64);
  assert.equal(textBody.systemPrompt, undefined);
});

async function frames(response: Response): Promise<Array<{ type: string; [key: string]: unknown }>> {
  const raw = await response.text();
  if (response.headers.get("content-type")?.startsWith("application/x-ndjson")) {
    return raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
  return raw
    .split("\n\n")
    .filter((block) => block.startsWith("event:"))
    .map((block) => block.split("\n").map((line) => line.slice(line.indexOf(" ") + 1)))
    .map(([, data]) => JSON.parse(data));
}

test("text stream emits delta/progress/done and calls the native delegate exactly once", async () => {
  let calls = 0;
  const sse = [
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
    "data: [DONE]\n\n",
  ].join("");
  const delegates: PlaygroundDelegates = {
    text: () => {
      calls++;
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
    image: () => {
      throw new Error("image delegate must not run for a text run");
    },
    video: () => {
      throw new Error("video delegate must not run for a text run");
    },
  };
  const parsed = playgroundRunSchema.safeParse({ model: "openai/gpt-4o", prompt: "hi" });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  const response = streamPlaygroundRun({
    request: new Request("http://localhost/api/playground/run", { method: "POST" }),
    input: parsed.data,
    model: "openai/gpt-4o",
    delegates,
  });
  const events = await frames(response);
  assert.equal(calls, 1, "one native call only — no second accounting pass");
  assert.deepEqual(
    events.map((event) => event.type),
    ["progress", "delta", "delta", "done"]
  );
  assert.equal(events[1].text, "Hel");
  assert.equal(events[2].text, "lo");
  assert.equal(events[3].ok, true);
  assert.equal(events[3].text, "Hello");
});

test("image and video delegate once and stream progress/done in NDJSON", async () => {
  for (const outputKind of ["image", "video"] as const) {
    let calls = 0;
    const delegates: PlaygroundDelegates = {
      text: () => {
        throw new Error("text delegate must not run for a media run");
      },
      image: () => {
        calls++;
        return Response.json({ created: 1, data: [{ url: "https://example.test/i.png" }] });
      },
      video: () => {
        calls++;
        return Response.json({ id: "vt_1", status: "queued" });
      },
    };
    const parsed = playgroundRunSchema.safeParse({
      model: "provider/media",
      prompt: "make it",
      outputKind,
    });
    assert.equal(parsed.success, true);
    if (!parsed.success) return;
    const response = streamPlaygroundRun({
      request: new Request("http://localhost/api/playground/run", { method: "POST" }),
      input: parsed.data,
      model: "provider/media",
      delegates,
      format: "ndjson",
    });
    const events = await frames(response);
    assert.equal(calls, 1, `${outputKind} delegate called exactly once`);
    assert.deepEqual(
      events.map((event) => event.type),
      ["progress", "progress", "done"]
    );
    assert.equal(events[2].ok, true);
    assert.equal(events[2].outputKind, outputKind);
  }
});

test("a failed native response is surfaced once as a terminal done event", async () => {
  let calls = 0;
  const delegates: PlaygroundDelegates = {
    text: () => {
      calls++;
      return new Response("upstream detail", { status: 429 });
    },
    image: () => Response.json({}),
    video: () => Response.json({}),
  };
  const parsed = playgroundRunSchema.safeParse({ model: "m", prompt: "hi" });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  const response = streamPlaygroundRun({
    request: new Request("http://localhost/api/playground/run", { method: "POST" }),
    input: parsed.data,
    model: "m",
    delegates,
    format: "ndjson",
  });
  const events = await frames(response);
  assert.equal(calls, 1);
  assert.equal(events.at(-1)?.type, "done");
  assert.equal(events.at(-1)?.ok, false);
  assert.equal(events.at(-1)?.status, 429);
  assert.equal(String(events.at(-1)?.error).includes("upstream detail"), false);
});

function makeRecord(id: string, owner: string): PlaygroundRunRecord {
  const now = Math.floor(Date.now() / 1000);
  return {
    id,
    owner,
    createdAt: now,
    updatedAt: now,
    name: id,
    starred: false,
    outputKind: "text",
    model: "openai/gpt-4o",
    providerKeyLabel: null,
    prompt: "hello",
    status: "completed",
    result: { ok: true },
    error: null,
    metadata: {},
  };
}

test("run metadata round-trips in the dedicated namespace and stays owner-scoped", () => {
  savePlaygroundRun(makeRecord("run_a", "owner-a"), "owner-a");
  savePlaygroundRun(makeRecord("run_b", "owner-b"), "owner-b");
  savePlaygroundRun(makeRecord("run_g", "dashboard"), null);

  assert.equal(loadPlaygroundRun("run_a", "owner-a")?.name, "run_a");
  assert.equal(loadPlaygroundRun("run_a", "owner-b"), null, "other owner cannot read the row");
  assert.equal(loadPlaygroundRun("run_a"), null, "global list cannot read an owner row");
  assert.deepEqual(
    listPlaygroundRuns("owner-a").map((run) => run.id),
    ["run_a"]
  );
  assert.deepEqual(
    listPlaygroundRuns(null).map((run) => run.id),
    ["run_g"]
  );

  const updated = updatePlaygroundRun("run_a", { starred: true, name: "renamed" }, "owner-a");
  assert.equal(updated?.starred, true);
  assert.equal(updated?.name, "renamed");
  assert.equal(loadPlaygroundRun("run_a", "owner-a")?.name, "renamed");
  assert.equal(updatePlaygroundRun("run_a", { name: "stolen" }, "owner-b"), null);

  assert.equal(deletePlaygroundRun("run_a", "owner-b"), false);
  assert.equal(deletePlaygroundRun("run_a", "owner-a"), true);
  assert.equal(loadPlaygroundRun("run_a", "owner-a"), null);
});

test("run and video routes authenticate before delegation and guard the native call sites", () => {
  for (const [name, source] of [
    ["run", RUN_ROUTE_SOURCE],
    ["videos", VIDEO_ROUTE_SOURCE],
  ] as const) {
    const auth = source.indexOf("requireManagementAuth(request)");
    assert.ok(auth >= 0, `${name} must gate management auth`);
    const operations =
      name === "run"
        ? ["request.json()", "playgroundRunSchema.safeParse(", "streamPlaygroundRun("]
        : ["handleVideoTaskGet(", "getFalJob("];
    for (const operation of operations) {
      const at = source.indexOf(operation);
      assert.ok(at >= 0, `${name} must contain ${operation}`);
      assert.ok(at > auth, `${name} authenticates before ${operation}`);
    }
  }
  assert.equal(
    (RUN_ROUTE_SOURCE.match(/postChatCompletion\(nativeRequest\)|postImageGeneration\(nativeRequest|postVideoGeneration\(nativeRequest/g) ?? []).length,
    3,
    "exactly one delegate per output kind"
  );
  assert.ok(VIDEO_ROUTE_SOURCE.includes("handleVideoTaskGet("));
  assert.equal(/recordFalDispatch|imageRequestBill|runImageRequestWithAccounting/.test(VIDEO_ROUTE_SOURCE), false);
});
