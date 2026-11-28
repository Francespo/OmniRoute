"use client";

import Input from "@/shared/components/Input";
import Textarea from "@/shared/components/Textarea";
import Button from "@/shared/components/Button";
import GuardedAction from "@/shared/components/GuardedAction";
import Icon from "@/shared/components/Icon";
import Select from "@/shared/components/Select";

// src/app/(dashboard)/dashboard/playground/components/tabs/CompareTab.tsx

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import CompareColumn, { type CompareColumnData, type ColumnStatus } from "../CompareColumn";
import { extractPlaygroundImageResults } from "../ImageResultsInline";
import type {
  PlaygroundMedia,
  PlaygroundOutputKind,
  PlaygroundRouteInfo,
  PlaygroundVideoTask,
} from "../PlaygroundMediaOutput";
import type { ConfigState } from "../StudioConfigPane";
import type { StreamMetrics } from "@/shared/schemas/playground";
import { resolveGenerationMs } from "@/shared/utils/logTps";
import { readStreamError } from "./chatTabEndpointRequest";

interface CompareTabProps {
  configState: ConfigState;
}

const MAX_COLUMNS = 4; // D10: cap at 4 columns

type CompatModelRow = {
  model: string;
  display_name: string;
  provider: string;
  synthetic: boolean;
  tier: string | null;
  outputModality: "text" | "image" | "video" | null;
};

type RunRecord = {
  id: string;
  name: string;
  starred: boolean;
  outputKind: string;
  model: string | null;
  prompt: string | null;
  status: "pending" | "completed" | "failed";
  createdAt: number;
  error?: string | null;
};

interface ColumnState {
  id: string;
  model: string;
  status: ColumnStatus;
  metrics: StreamMetrics;
  response: string;
  errorMessage?: string;
  kind?: PlaygroundOutputKind;
  media?: PlaygroundMedia;
  route?: PlaygroundRouteInfo;
  providerKeyLabel?: string;
}

const INITIAL_METRICS: StreamMetrics = {
  ttftMs: null,
  totalMs: null,
  tokensIn: 0,
  tokensOut: 0,
  tps: null,
  costUsd: null,
};

function createColumnId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `compare-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toVideoTask(value: unknown, fallbackTaskId?: string): PlaygroundVideoTask {
  const raw = asRecord(value);
  const statusValue = String(raw["status"] ?? "queued");
  const status: PlaygroundVideoTask["status"] = ["queued", "processing", "completed", "failed"].includes(
    statusValue
  )
    ? (statusValue as PlaygroundVideoTask["status"])
    : "queued";
  const errorValue = raw["error"];
  const error =
    typeof errorValue === "string"
      ? errorValue
      : typeof errorValue === "object" && errorValue !== null
        ? String(asRecord(errorValue)["message"] ?? "")
        : "";
  return {
    taskId:
      fallbackTaskId ??
      (typeof raw["id"] === "string" ? raw["id"] : undefined) ??
      (typeof raw["taskId"] === "string" ? raw["taskId"] : undefined),
    status,
    url: typeof raw["url"] === "string" ? raw["url"] : undefined,
    seconds: typeof raw["seconds"] === "number" ? raw["seconds"] : undefined,
    progress: typeof raw["progress"] === "number" ? raw["progress"] : undefined,
    ...(error ? { error } : {}),
  };
}

/**
 * ColumnMetricsTracker — plain (non-React) imperative object for tracking per-column stream metrics.
 * Uses simple mutable state (no React hooks) so it can be stored in a ref and called safely
 * from async callbacks without violating Rules of Hooks.
 */
class ColumnMetricsTracker {
  private startedAt: number | null = null;
  private firstChunkAt: number | null = null;
  private finishedAt: number | null = null;
  private tokensOut = 0;
  private tokensIn = 0;

  reset() {
    this.startedAt = null;
    this.firstChunkAt = null;
    this.finishedAt = null;
    this.tokensOut = 0;
    this.tokensIn = 0;
  }

  start() {
    this.startedAt = Date.now();
  }

  onFirstChunk() {
    if (this.firstChunkAt == null) {
      this.firstChunkAt = Date.now();
    }
  }

  onChunk(n: number) {
    this.tokensOut += n;
  }

  finish(usage?: { prompt_tokens?: number; completion_tokens?: number }) {
    this.finishedAt = Date.now();
    if (usage?.prompt_tokens != null) this.tokensIn = usage.prompt_tokens;
    if (usage?.completion_tokens != null) this.tokensOut = usage.completion_tokens;
  }

  getMetrics(): StreamMetrics {
    const { startedAt, firstChunkAt, finishedAt, tokensOut, tokensIn } = this;
    const ttftMs = startedAt != null && firstChunkAt != null ? firstChunkAt - startedAt : null;
    const totalMs = startedAt != null && finishedAt != null ? finishedAt - startedAt : null;
    // #13130: generation throughput — exclude the wait for the first chunk
    // (TTFT) when it is known; fall back to the full window otherwise.
    const generationMs = resolveGenerationMs(totalMs, ttftMs);
    const tps =
      generationMs != null && generationMs > 0 && tokensOut > 0
        ? (tokensOut / generationMs) * 1000
        : null;
    return { ttftMs, totalMs, tokensIn, tokensOut, tps, costUsd: null };
  }
}

/**
 * CompareTab — up to 4 parallel streaming columns (D10 + D19 + D22).
 *
 * Streaming uses native fetch + ReadableStream (not EventSource).
 * Each column has its own AbortController.
 * Cmd+K (or Ctrl+K) focuses the "add column" model input.
 */
export default function CompareTab({ configState }: CompareTabProps) {
  const t = useTranslations("playground");
  const tc = useTranslations("playground.compatRun");
  const tm = useTranslations("playground.compatModels");
  const th = useTranslations("playground.compatRuns");
  const [columns, setColumns] = useState<ColumnState[]>(() => [
    {
      id: createColumnId(),
      model: configState.model,
      status: "idle",
      metrics: INITIAL_METRICS,
      response: "",
      kind: "text",
    },
  ]);

  // AbortControllers per column id
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  // Metrics trackers per column id (plain class instances, no React hooks)
  const metricsTrackersRef = useRef<Map<string, ColumnMetricsTracker>>(new Map());

  // User prompt input
  const [prompt, setPrompt] = useState("");

  // RAF throttle: pending chunk accumulator and scheduled frame id
  const pendingRef = useRef<Record<string, string>>({});
  const rafRef = useRef<number | null>(null);

  // Input for model name when adding a column
  const [newModel, setNewModel] = useState("");
  const addInputRef = useRef<HTMLInputElement>(null);

  // Media compatibility: output kind, key label, catalog annotations and history.
  const [outputKind, setOutputKind] = useState<PlaygroundOutputKind>("text");
  const [providerKeyLabel, setProviderKeyLabel] = useState("");
  const [catalog, setCatalog] = useState<CompatModelRow[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const pollTimersRef = useRef<Set<number>>(new Set());

  // Cmd+K / Ctrl+K shortcut to focus model input (D10).
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        addInputRef.current?.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // Catalog annotations are fetched only for media kinds — the text path performs no
  // extra requests. Synthetic tier metadata comes from /api/playground/models.
  useEffect(() => {
    if (outputKind === "text") return;
    const controller = new AbortController();
    fetch(`/api/playground/models?outputModality=${encodeURIComponent(outputKind)}`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => (res.ok ? ((await res.json()) as { models?: CompatModelRow[] }) : null))
      .then((data) => {
        if (!controller.signal.aborted) setCatalog(data?.models ?? []);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [outputKind]);

  // Run history is fetched when the drawer opens, never on mount.
  useEffect(() => {
    if (!historyOpen) return;
    const controller = new AbortController();
    setHistoryLoading(true);
    fetch("/api/playground/runs?limit=50", { signal: controller.signal, cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as { runs?: RunRecord[] }) : null))
      .then((data) => {
        if (!controller.signal.aborted) setRuns(data?.runs ?? []);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setHistoryLoading(false);
      });
    return () => controller.abort();
  }, [historyOpen]);

  useEffect(
    () => () => {
      for (const timer of pollTimersRef.current) window.clearTimeout(timer);
      pollTimersRef.current.clear();
    },
    []
  );

  function getOrCreateTracker(id: string): ColumnMetricsTracker {
    if (!metricsTrackersRef.current.has(id)) {
      metricsTrackersRef.current.set(id, new ColumnMetricsTracker());
    }
    return metricsTrackersRef.current.get(id)!;
  }

  function routeFor(model: string): PlaygroundRouteInfo | undefined {
    const row = catalog.find(
      (entry) =>
        entry.model === model ||
        entry.model.endsWith(`/${model}`) ||
        model.endsWith(`/${entry.model}`)
    );
    if (!row?.synthetic) return undefined;
    return {
      synthetic: true,
      tier: row.tier ?? undefined,
      model: row.model,
      provider: row.provider,
    };
  }

  /**
   * Throttle per-column chunk updates via requestAnimationFrame.
   * Accumulates all deltas that arrive within a single frame and flushes
   * them with a single setColumns call, preventing hundreds of re-renders/s.
   */
  function pushChunk(colId: string, delta: string) {
    pendingRef.current[colId] = (pendingRef.current[colId] ?? "") + delta;

    if (rafRef.current == null) {
      rafRef.current = requestAnimationFrame(() => {
        const snapshot = pendingRef.current;
        pendingRef.current = {};
        rafRef.current = null;

        setColumns((prev) =>
          prev.map((c) => {
            const extra = snapshot[c.id];
            return extra != null ? { ...c, response: c.response + extra } : c;
          })
        );
      });
    }
  }

  function addColumn() {
    if (columns.length >= MAX_COLUMNS) return;
    const mediaFallback = outputKind === "text" ? undefined : catalog.find((row) => row.outputModality === outputKind)?.model;
    const model = newModel.trim() || mediaFallback || configState.model;
    const id = createColumnId();
    setColumns((prev) => [
      ...prev,
      {
        id,
        model,
        kind: outputKind,
        route: routeFor(model),
        providerKeyLabel: providerKeyLabel || undefined,
        status: "idle",
        metrics: INITIAL_METRICS,
        response: "",
      },
    ]);
    setNewModel("");
  }

  function removeColumn(id: string) {
    controllersRef.current.get(id)?.abort();
    controllersRef.current.delete(id);
    metricsTrackersRef.current.delete(id);
    setColumns((prev) => prev.filter((c) => c.id !== id));
  }

  function cancelColumn(id: string) {
    controllersRef.current.get(id)?.abort();
  }

  function cancelAll() {
    for (const ctrl of controllersRef.current.values()) {
      ctrl.abort();
    }
  }

  function updateColumn(id: string, patch: Partial<ColumnState>) {
    setColumns((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }

  function updateMedia(id: string, update: (previous: PlaygroundMedia | undefined) => PlaygroundMedia) {
    setColumns((prev) =>
      prev.map((c) => (c.id === id ? { ...c, media: update(c.media) } : c))
    );
  }

  /**
   * Stream a single column's SSE request (D19).
   */
  async function streamColumn(col: ColumnState): Promise<void> {
    const tracker = getOrCreateTracker(col.id);
    tracker.reset();

    const controller = new AbortController();
    controllersRef.current.set(col.id, controller);

    updateColumn(col.id, { status: "streaming", response: "", metrics: INITIAL_METRICS });
    tracker.start();

    const body: Record<string, unknown> = {
      model: col.model,
      stream: true,
      messages: [
        ...(configState.systemPrompt
          ? [{ role: "system", content: configState.systemPrompt }]
          : []),
        { role: "user", content: prompt },
      ],
    };

    const { params } = configState;
    if (params.temperature != null) body["temperature"] = params.temperature;
    if (params.max_tokens != null) body["max_tokens"] = params.max_tokens;
    if (params.top_p != null) body["top_p"] = params.top_p;
    if (params.presence_penalty != null) body["presence_penalty"] = params.presence_penalty;
    if (params.frequency_penalty != null) body["frequency_penalty"] = params.frequency_penalty;
    if (params.seed != null) body["seed"] = params.seed;
    if (params.stop != null) body["stop"] = params.stop;

    let accumulated = "";
    let firstChunk = true;

    try {
      const res = await fetch(`${configState.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => t("unknownError"));
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      }

      if (!res.body) throw new Error(t("noResponseBody"));

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice("data: ".length).trim();
          if (data === "[DONE]") continue;

          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(data) as Record<string, unknown>;
          } catch {
            continue;
          }

          // KEA-9392: a failure sent inside the 200 stream fails the column instead of
          // finishing it as an empty "done".
          const streamError = readStreamError(parsed);
          if (streamError) throw new Error(streamError.message ?? t("streamFailed"));

          const choices = (parsed["choices"] as Array<Record<string, unknown>> | undefined) ?? [];
          const delta = choices[0]?.["delta"] as Record<string, unknown> | undefined;
          const content = delta?.["content"];

          if (typeof content === "string" && content !== "") {
            if (firstChunk) {
              tracker.onFirstChunk();
              firstChunk = false;
            }
            accumulated += content;
            tracker.onChunk(1);

            // Throttled: accumulate delta and flush once per animation frame
            pushChunk(col.id, content);
          }

          const usage = parsed["usage"] as
            { prompt_tokens?: number; completion_tokens?: number } | undefined;
          if (usage != null) {
            tracker.finish(usage);
          }
        }
      }

      tracker.finish();
      updateColumn(col.id, {
        status: "done",
        metrics: tracker.getMetrics(),
      });
    } catch (err) {
      if (controller.signal.aborted) {
        // Cancel any pending RAF for this column and clean up its pending delta
        if (rafRef.current != null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        delete pendingRef.current[col.id];
        updateColumn(col.id, { status: "idle" });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      updateColumn(col.id, {
        status: "error",
        errorMessage: message,
        metrics: tracker.getMetrics(),
      });
    }
  }

  function saveRunRecord(col: ColumnState, kind: PlaygroundOutputKind, status: "completed" | "failed", result: unknown, error?: string) {
    void fetch("/api/playground/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: `${kind} run`,
        outputKind: kind,
        model: col.model,
        providerKeyLabel: col.providerKeyLabel ?? null,
        prompt: prompt || null,
        status,
        result: result ?? null,
        error: error ?? null,
      }),
    }).catch(() => undefined);
  }

  function waitForPoll(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const timer = window.setTimeout(() => {
        pollTimersRef.current.delete(timer);
        resolve();
      }, ms);
      pollTimersRef.current.add(timer);
      signal.addEventListener(
        "abort",
        () => {
          window.clearTimeout(timer);
          pollTimersRef.current.delete(timer);
          reject(new DOMException("Aborted", "AbortError"));
        },
        { once: true }
      );
    });
  }

  /** Poll a video task until a terminal status; GET never re-charges. */
  async function pollVideoTask(taskId: string, colId: string, signal: AbortSignal): Promise<PlaygroundVideoTask> {
    let latest = toVideoTask({ status: "queued" }, taskId);
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await waitForPoll(1500, signal);
      const response = await fetch(`/api/playground/videos/${encodeURIComponent(taskId)}`, {
        signal,
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      latest = toVideoTask(await response.json(), taskId);
      updateMedia(colId, (previous) => ({ ...(previous ?? {}), video: latest }));
      if (latest.status === "completed" || latest.status === "failed") return latest;
    }
    throw new Error(t("streamFailed"));
  }

  /** Run a single image/video column through the NDJSON compat endpoint. */
  async function runMediaColumn(col: ColumnState): Promise<void> {
    const kind = col.kind ?? outputKind;
    const controller = new AbortController();
    controllersRef.current.set(col.id, controller);
    updateColumn(col.id, {
      status: "streaming",
      response: "",
      errorMessage: undefined,
      media:
        kind === "video"
          ? { video: { status: "queued", progress: 0 } }
          : { images: [] },
    });

    let finalMedia: PlaygroundMedia = { images: [] };

    try {
      const body: Record<string, unknown> = {
        model: col.model,
        outputKind: kind,
        prompt,
      };
      if (col.providerKeyLabel) body["providerKeyLabel"] = col.providerKeyLabel;
      if (configState.systemPrompt) body["systemPrompt"] = configState.systemPrompt;

      const response = await fetch("/api/playground/run?format=ndjson", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(detail.slice(0, 200) || `HTTP ${response.status}`);
      }
      if (!response.body) throw new Error(t("noResponseBody"));

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let doneFrame: Record<string, unknown> | null = null;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(trimmed) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (frame["type"] === "progress") {
            const percent = Number(frame["percent"] ?? 0);
            if (kind === "video" && Number.isFinite(percent)) {
              const progress = Math.min(1, Math.max(0, percent / 100));
              updateMedia(col.id, (previous) => ({
                ...(previous ?? {}),
                video: {
                  ...(previous?.video ?? { status: "queued" }),
                  status: progress > 0 ? "processing" : "queued",
                  progress,
                },
              }));
            }
            continue;
          }
          if (frame["type"] === "done") {
            if (frame["ok"] !== true) {
              throw new Error(typeof frame["error"] === "string" ? frame["error"] : t("streamFailed"));
            }
            doneFrame = frame;
          }
        }
      }

      if (!doneFrame) throw new Error(t("streamFailed"));
      const result = doneFrame["result"];

      if (kind === "image") {
        const extracted = extractPlaygroundImageResults(result);
        finalMedia = {
          images: extracted.map((image) =>
            image.src.startsWith("data:")
              ? {
                  b64_json: image.src.slice(image.src.indexOf(",") + 1),
                  ...(image.revisedPrompt ? { revised_prompt: image.revisedPrompt } : {}),
                }
              : {
                  url: image.src,
                  ...(image.revisedPrompt ? { revised_prompt: image.revisedPrompt } : {}),
                }
          ),
        };
        updateColumn(col.id, { status: "done", media: finalMedia });
      } else {
        let video = toVideoTask(result);
        if ((video.status === "queued" || video.status === "processing") && video.taskId) {
          video = await pollVideoTask(video.taskId, col.id, controller.signal);
        }
        finalMedia = { video };
        updateColumn(col.id, { status: "done", media: finalMedia });
      }
      saveRunRecord(col, kind, "completed", finalMedia);
    } catch (err) {
      if (controller.signal.aborted) {
        updateColumn(col.id, { status: "idle" });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      updateColumn(col.id, { status: "error", errorMessage: message });
      saveRunRecord(col, kind, "failed", null, message);
    }
  }

  /**
   * Run all columns in parallel (D10).
   */
  async function runAll() {
    cancelAll();
    if (outputKind === "text") {
      // Text keeps the existing native chat stream path byte-identical.
      await Promise.allSettled(columns.map((col) => streamColumn(col)));
      return;
    }
    const snapshot = columns.map((col) => ({
      ...col,
      kind: outputKind,
      route: col.route ?? routeFor(col.model),
      providerKeyLabel: (col.providerKeyLabel ?? providerKeyLabel) || undefined,
    }));
    setColumns(snapshot);
    await Promise.allSettled(snapshot.map((col) => runMediaColumn(col)));
  }

  async function patchRun(run: RunRecord, patch: { name?: string; starred?: boolean }) {
    const response = await fetch("/api/playground/runs", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: run.id, ...patch }),
    });
    if (!response.ok) return;
    const data = (await response.json().catch(() => null)) as { run?: RunRecord } | null;
    if (data?.run) setRuns((prev) => prev.map((row) => (row.id === run.id ? data.run! : row)));
  }

  async function deleteRun(run: RunRecord) {
    if (!window.confirm(th("deleteConfirm"))) return;
    const response = await fetch("/api/playground/runs", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: run.id }),
    });
    if (response.ok) setRuns((prev) => prev.filter((row) => row.id !== run.id));
  }

  const isAnyStreaming = columns.some((c) => c.status === "streaming");
  const atColumnLimit = columns.length >= MAX_COLUMNS;

  const displayColumns: CompareColumnData[] = columns.map((c) => ({
    id: c.id,
    model: c.model,
    status: c.status,
    metrics: c.metrics,
    response: c.response,
    errorMessage: c.errorMessage,
    kind: c.kind ?? outputKind,
    media: c.media,
    route: c.route ?? routeFor(c.model),
    providerKeyLabel: (c.providerKeyLabel ?? providerKeyLabel) || undefined,
  }));

  return (
    <div className="relative flex flex-col h-full">
      {/* Prompt input area */}
      <div className="px-4 pt-3 pb-2 border-b border-border bg-bg-alt shrink-0">
        <Textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={t("comparePromptPlaceholder")}
          rows={3}
          aria-label={t("userPrompt")}
          className="text-sm resize-y w-full"
        />
      </div>

      {/* Compare toolbar */}
      <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-border bg-bg-alt shrink-0">
        {/* Run / Cancel all */}
        {isAnyStreaming ? (
          <Button
            variant="outline"
            size="sm"
            icon="stop"
            onClick={cancelAll}
            className="border-error/30 text-error hover:bg-error/10"
            aria-label={t("cancelAllStreams")}
          >
            {t("cancelAll")}
          </Button>
        ) : (
          <Button
            size="sm"
            icon="play_arrow"
            onClick={() => void runAll()}
            disabled={columns.length === 0 || !prompt.trim()}
            aria-label={t("runAllColumns")}
          >
            {t("runAll")}
          </Button>
        )}

        {/* Output kind */}
        <Select
          native
          nativeSize="xs"
          label={tc("outputKind")}
          value={outputKind}
          onChange={(event) => {
            const nextKind = event.target.value as PlaygroundOutputKind;
            setOutputKind(nextKind);
            setColumns((previous) =>
              previous.map((column) => ({ ...column, kind: nextKind }))
            );
          }}
          options={[
            { value: "text", label: tc("kindText") },
            { value: "image", label: tc("kindImage") },
            { value: "video", label: tc("kindVideo") },
          ]}
          className="w-32 min-w-0"
        />

        {outputKind !== "text" && (
          <Input
            type="text"
            size="xs"
            value={providerKeyLabel}
            onChange={(event) => setProviderKeyLabel(event.target.value)}
            placeholder={tc("providerKeyLabel")}
            aria-label={tc("providerKeyLabel")}
            title={tc("providerKeyLabelHint")}
            className="w-36 min-w-0"
          />
        )}

        {/* Add column */}
        <div className="flex items-center gap-1.5 ml-2">
          <Input
            ref={addInputRef}
            type="text"
            value={newModel}
            onChange={(e) => setNewModel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") addColumn();
            }}
            placeholder={t("modelPlaceholderCompare")}
            disabled={atColumnLimit}
            aria-label={t("newColumnModelName")}
            size="xs"
            className="w-40 min-w-0"
          />
          <GuardedAction
            variant="outline"
            size="sm"
            icon="add"
            onClick={addColumn}
            reason={atColumnLimit ? t("maxColumnsReached", { max: MAX_COLUMNS }) : undefined}
            tone="muted"
            title={t("addColumn")}
            aria-label={t("addModelColumn")}
          >
            {t("addModel")}
          </GuardedAction>
        </div>

        {/* Run history + column count */}
        <Button
          variant="ghost"
          size="icon-sm"
          icon="timeline"
          onClick={() => setHistoryOpen((open) => !open)}
          title={th("title")}
          aria-label={th("title")}
        />
        <span className="ml-auto text-2xs text-text-muted">
          {t("columnCount", { count: columns.length, max: MAX_COLUMNS })}
        </span>
      </div>

      {/* Columns area */}
      <div
        className="flex-1 grid overflow-x-hidden min-h-0"
        style={{
          gridTemplateColumns: `repeat(${Math.max(columns.length, 1)}, minmax(0, 1fr))`,
        }}
      >
        {displayColumns.map((col) => (
          <CompareColumn
            key={col.id}
            column={col}
            onCancel={cancelColumn}
            onRemove={removeColumn}
          />
        ))}

        {columns.length === 0 && (
          <div className="flex items-center justify-center h-full text-text-muted col-span-4">
            <div className="text-center space-y-2">
              <Icon name="compare" size={48} className="text-text-muted/30" />
              <p className="text-sm">{t("addModelToCompare")}</p>
              <p className="text-xs text-text-muted/60">
                {t("modelsSimultaneously", { max: MAX_COLUMNS })}
              </p>
            </div>
          </div>
        )}
      </div>

      {outputKind !== "text" && catalog.length === 0 && (
        <p className="shrink-0 border-t border-border px-4 py-1 text-2xs text-text-muted">
          {tm("empty")}
        </p>
      )}

      {/* Compact run-history drawer */}
      {historyOpen && (
        <aside
          aria-label={th("title")}
          className="absolute right-0 top-0 z-20 flex h-full w-72 max-w-full flex-col border-l border-border bg-bg shadow-lg"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
            <div className="min-w-0">
              <h3 className="ci-heading text-text-main" data-size="sm">
                {th("title")}
              </h3>
              <p className="truncate text-2xs text-text-muted">{tm("description")}</p>
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              icon="close"
              onClick={() => setHistoryOpen(false)}
              aria-label={t("cancel")}
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {historyLoading ? (
              <p role="status" className="px-3 py-3 text-xs text-text-muted">
                {th("statusPending")}
              </p>
            ) : runs.length === 0 ? (
              <p className="px-3 py-3 text-xs text-text-muted">{th("empty")}</p>
            ) : (
              <ul className="divide-y divide-border">
                {runs.map((run) => (
                  <li key={run.id} className="px-3 py-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      {renamingId === run.id ? (
                        <Input
                          autoFocus
                          size="xs"
                          value={renameDraft}
                          onChange={(event) => setRenameDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              void patchRun(run, { name: renameDraft });
                              setRenamingId(null);
                            }
                          }}
                          aria-label={th("name")}
                          className="min-w-0 flex-1"
                        />
                      ) : (
                        <span className="truncate font-medium text-text-main" title={run.name}>
                          {run.name}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => void patchRun(run, { starred: !run.starred })}
                        title={th(run.starred ? "unstar" : "star")}
                        aria-label={th(run.starred ? "unstar" : "star")}
                        className="shrink-0 text-text-muted hover:text-primary"
                      >
                        {run.starred ? "★" : "☆"}
                      </button>
                    </div>
                    <p className="mt-1 text-2xs text-text-muted">
                      {th(
                        run.status === "completed"
                          ? "statusCompleted"
                          : run.status === "failed"
                            ? "statusFailed"
                            : "statusPending"
                      )}{" "}
                      · {new Date(run.createdAt * 1000).toLocaleString()}
                    </p>
                    <div className="mt-1 flex gap-3 text-2xs text-text-muted">
                      <button
                        type="button"
                        onClick={() => {
                          setRenamingId(run.id);
                          setRenameDraft(run.name);
                        }}
                        className="hover:text-text-main"
                      >
                        {th("rename")}
                      </button>
                      <button
                        type="button"
                        onClick={() => void deleteRun(run)}
                        className="hover:text-error"
                      >
                        {th("delete")}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
