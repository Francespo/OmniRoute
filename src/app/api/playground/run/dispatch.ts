/**
 * Playground run stream: one native delegate call, pure event translation.
 *
 * Accounting, policy checks and provider execution stay in the native handler
 * (`/v1/chat/completions`, `/v1/images/generations`, `/v1/videos/generations`).
 * This layer only validates the playground request, forwards it ONCE and turns
 * the native response into `delta | progress | done` frames. It never invokes
 * a second inference or accounting path.
 */

import { z } from "zod";

import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";
import * as log from "@/sse/utils/logger";

export const playgroundRunSchema = z
  .object({
    model: z.string().trim().min(1).max(512).optional(),
    providerKeyLabel: z.string().trim().min(1).max(256).optional(),
    outputKind: z.enum(["text", "image", "video"]).default("text"),
    prompt: z.string().max(100_000).optional(),
    systemPrompt: z.string().max(100_000).optional(),
    messages: z
      .array(
        z.object({
          role: z.enum(["system", "user", "assistant", "tool", "developer"]),
          content: z.unknown(),
        })
      )
      .max(200)
      .optional(),
    options: z.record(z.string(), z.unknown()).optional(),
    // Common media options are also accepted at the top level for parity with
    // the native image/video request shape.
    n: z.number().int().min(1).max(10).optional(),
    size: z.string().max(64).optional(),
    quality: z.string().max(64).optional(),
    duration: z.union([z.number().min(1).max(120), z.string().max(32)]).optional(),
    aspect_ratio: z.string().max(32).optional(),
    resolution: z.string().max(32).optional(),
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (!value.model && !value.providerKeyLabel) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "model or providerKeyLabel is required" });
    }
    if (!value.prompt && (!value.messages || value.messages.length === 0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "prompt or messages is required" });
    }
  });

export type PlaygroundRunInput = z.infer<typeof playgroundRunSchema>;
export type PlaygroundOutputKind = PlaygroundRunInput["outputKind"];

export type NativeDelegate = (request: Request) => Promise<Response> | Response;
export type PlaygroundDelegates = Record<PlaygroundOutputKind, NativeDelegate>;

export type PlaygroundEvent =
  | { type: "delta"; text: string }
  | { type: "progress"; stage: string; percent: number; chunks?: number }
  | {
      type: "done";
      ok: boolean;
      status: number;
      outputKind: PlaygroundOutputKind;
      model: string;
      result?: unknown;
      text?: string;
      error?: string;
    };

/** Only primitive, known inference knobs are forwarded — never credentials. */
const FORWARDABLE_OPTIONS = new Set([
  "temperature",
  "top_p",
  "max_tokens",
  "max_completion_tokens",
  "presence_penalty",
  "frequency_penalty",
  "seed",
  "n",
  "size",
  "image_size",
  "quality",
  "style",
  "duration",
  "seconds",
  "aspect_ratio",
  "ratio",
  "resolution",
  "response_format",
  "image_url",
  "input_image",
  "audio_url",
  "guidance_scale",
  "steps",
  "watermark",
]);

function primitiveFields(input: PlaygroundRunInput): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(input.options ?? {}) };
  for (const [key, value] of Object.entries(input)) {
    if (FORWARDABLE_OPTIONS.has(key) && value !== undefined) merged[key] = value;
  }
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (!FORWARDABLE_OPTIONS.has(key)) continue;
    const kind = typeof value;
    if (kind === "string" || kind === "number" || kind === "boolean") {
      if (typeof value === "string" && value.length > 1024) continue;
      safe[key] = value;
    }
  }
  return safe;
}

export function buildPlaygroundBody(input: PlaygroundRunInput, model: string): Record<string, unknown> {
  const options = primitiveFields(input);
  if (input.outputKind === "text") {
    const messages =
      input.messages && input.messages.length > 0
        ? input.messages
        : [
            ...(input.systemPrompt ? [{ role: "system", content: input.systemPrompt }] : []),
            { role: "user", content: input.prompt ?? "" },
          ];
    return { model, stream: true, messages, ...options };
  }
  const base = { model, prompt: input.prompt ?? "", ...options };
  return input.outputKind === "image" ? { ...base, n: options.n ?? input.n ?? 1 } : base;
}

const NATIVE_PATH: Record<PlaygroundOutputKind, string> = {
  text: "/v1/chat/completions",
  image: "/v1/images/generations",
  video: "/v1/videos/generations",
};

export function buildNativeRequest(
  original: Request,
  input: PlaygroundRunInput,
  model: string
): Request {
  const url = new URL(NATIVE_PATH[input.outputKind], original.url);
  const headers = new Headers(original.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  return new Request(url, {
    method: "POST",
    headers,
    body: JSON.stringify(buildPlaygroundBody(input, model)),
    signal: original.signal,
  });
}

function frame(event: PlaygroundEvent, format: "sse" | "ndjson"): string {
  const json = JSON.stringify(event);
  return format === "ndjson" ? `${json}\n` : `event: ${event.type}\ndata: ${json}\n\n`;
}

function deltaFromChunk(raw: string): string | null {
  const line = raw.trim();
  if (!line || !line.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(line) as {
      choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>;
    };
    const choice = parsed.choices?.[0];
    const content = choice?.delta?.content ?? choice?.message?.content;
    return typeof content === "string" && content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

export type StreamPlaygroundRunOptions = {
  request: Request;
  input: PlaygroundRunInput;
  model: string;
  delegates: PlaygroundDelegates;
  format?: "sse" | "ndjson";
};

/**
 * Stream the native delegate's answer. The delegate is invoked exactly once;
 * every subsequent operation is local response translation.
 */
export function streamPlaygroundRun({
  request,
  input,
  model,
  delegates,
  format = "sse",
}: StreamPlaygroundRunOptions): Response {
  const encoder = new TextEncoder();
  let cancelled = false;
  let abortNative: (() => void) | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const emit = (event: PlaygroundEvent) => {
        if (!closed) controller.enqueue(encoder.encode(frame(event, format)));
      };
      const finish = () => {
        if (closed) return;
        closed = true;
        request.signal.removeEventListener("abort", onAbort);
        try {
          controller.close();
        } catch {
          // The consumer already cancelled the stream.
        }
      };
      const onAbort = () => {
        if (!abortNative?.()) reader?.cancel().catch(() => undefined);
        finish();
      };
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) {
        onAbort();
        return;
      }

      emit({ type: "progress", stage: "dispatch", percent: 0 });
      const nativeRequest = buildNativeRequest(request, input, model);
      abortNative = () => {
        // The delegate receives the caller's signal through buildNativeRequest;
        // this flag exists for tests/stubs that cannot abort a cloned signal.
        return false;
      };

      void Promise.resolve()
        .then(() => delegates[input.outputKind](nativeRequest))
        .then(async (response) => {
          if (cancelled || closed) return;
          if (!response.ok) {
            emit({
              type: "done",
              ok: false,
              status: response.status,
              outputKind: input.outputKind,
              model,
              error: sanitizeErrorMessage(`Native handler returned ${response.status}`),
            });
            finish();
            return;
          }

          const contentType = response.headers.get("content-type") ?? "";
          if (input.outputKind !== "text" || !contentType.includes("text/event-stream")) {
            let result: unknown = null;
            try {
              result = await response.json();
            } catch {
              result = null;
            }
            emit({ type: "progress", stage: "result", percent: 90 });
            emit({
              type: "done",
              ok: true,
              status: response.status,
              outputKind: input.outputKind,
              model,
              result,
            });
            finish();
            return;
          }

          if (!response.body) {
            emit({
              type: "done",
              ok: true,
              status: response.status,
              outputKind: input.outputKind,
              model,
              text: "",
            });
            finish();
            return;
          }

          reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let chunks = 0;
          let text = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.startsWith("data:")) continue;
              const content = deltaFromChunk(line.slice(5));
              if (content === null) continue;
              chunks++;
              text += content;
              emit({ type: "delta", text: content });
              if (chunks % 10 === 0) {
                emit({ type: "progress", stage: "streaming", percent: 50, chunks });
              }
            }
          }
          emit({
            type: "done",
            ok: true,
            status: response.status,
            outputKind: input.outputKind,
            model,
            text,
          });
          finish();
        })
        .catch((error) => {
          if (closed) return;
          log.error("playground", "Playground run delegate failed");
          emit({
            type: "done",
            ok: false,
            status: 500,
            outputKind: input.outputKind,
            model,
            error: sanitizeErrorMessage(error),
          });
          finish();
        });
    },

    cancel(reason) {
      cancelled = true;
      if (reason instanceof Error) {
        // Cancellation is expected on client disconnect, not a streamed error;
        // surface a terminal frame if the delegate is still pending.
        abortNative?.();
      }
      reader?.cancel().catch(() => undefined);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": format === "ndjson" ? "application/x-ndjson; charset=utf-8" : "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    },
  });
}
