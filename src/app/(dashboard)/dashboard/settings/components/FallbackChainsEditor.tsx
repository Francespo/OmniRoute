"use client";

/**
 * FallbackChainsEditor — Batch D
 *
 * Editor for model fallback chains. Each chain maps a model name
 * to a prioritized list of providers that can serve it.
 * API: /api/fallback/chains
 *
 * Drag/drop reorders providers inside a chain: insert/shift for a normal drop,
 * swap with the primary (first) entry when dropped on slot 0. Every mutation
 * goes through the existing POST save mechanism with optimistic rollback.
 */

import {
  Fragment,
  useEffect,
  useCallback,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslations } from "next-intl";
import { Badge, Card, Button, Input, EmptyState, Skeleton } from "@/shared/components";
import Icon from "@/shared/components/Icon";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { MAX_FALLBACKS } from "@/shared/constants/fallbackLimits";
import { useNotificationStore } from "@/store/notificationStore";
import { useConfirmDialog } from "@/shared/hooks/useConfirmDialog";
import dragStyles from "./proxy/FallbackDragVisuals.module.css";

type ChainEntry = {
  provider?: string;
  priority?: number;
  enabled?: boolean;
  authType?: string;
  auth_type?: string;
};

type DragTarget = { model: string; index: number };

// Chain position colours are data series (1st, 2nd, … provider), so each chip is a Badge in a
// kit chart tone (the series ink on its tint, which keeps the label readable), cycling through
// the first five steps of the palette.
const CHAIN_TONES = ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5"] as const;
function chainTone(index: number) {
  return CHAIN_TONES[index % CHAIN_TONES.length];
}

function normalizeChain(chain: ChainEntry[]): ChainEntry[] {
  return chain
    .filter((entry) => Boolean(entry?.provider))
    .map((entry, index) => ({ ...entry, priority: index + 1, enabled: entry.enabled !== false }));
}

async function fetchChainsData() {
  try {
    const res = await fetch("/api/fallback/chains");
    if (res.ok) {
      const data = await res.json();
      return data.chains || data || {};
    }
  } catch {
    // silent
  }
  return null;
}

export default function FallbackChainsEditor() {
  const [chains, setChains] = useState<Record<string, ChainEntry[]>>({});
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [newModel, setNewModel] = useState("");
  const [newProviders, setNewProviders] = useState("");
  const [saving, setSaving] = useState(false);

  const [dragTarget, setDragTarget] = useState<DragTarget | null>(null);
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  const [swapping, setSwapping] = useState<DragTarget | null>(null);
  const [touchGhost, setTouchGhost] = useState<{ x: number; y: number } | null>(null);
  const [addingFor, setAddingFor] = useState<string | null>(null);
  const [providerDraft, setProviderDraft] = useState("");

  const chipContainers = useRef<Record<string, HTMLDivElement | null>>({});
  const touchRef = useRef<
    (DragTarget & { startX: number; startY: number; lastX: number; engaged: boolean }) | null
  >(null);
  const swapTimer = useRef<number | null>(null);

  const notify = useNotificationStore();
  const t = useTranslations("settings");
  const te = useTranslations("settings.fallbackChainEditor");
  const tc = useTranslations("common");
  const { requestConfirm, confirmDialog } = useConfirmDialog();

  const applyChains = useCallback((data) => {
    if (data) setChains(data);
    setLoading(false);
  }, []);

  const fetchChains = useCallback(async () => {
    applyChains(await fetchChainsData());
  }, [applyChains]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const data = await fetchChainsData();
      if (!cancelled) applyChains(data);
    })();
    return () => {
      cancelled = true;
    };
  }, [applyChains]);

  useEffect(
    () => () => {
      if (swapTimer.current !== null) window.clearTimeout(swapTimer.current);
    },
    []
  );

  const clearDragVisuals = useCallback(() => {
    setDragTarget(null);
    setDropSlot(null);
    setTouchGhost(null);
    touchRef.current = null;
  }, []);

  const markSwapping = useCallback((target: DragTarget) => {
    setSwapping(target);
    if (swapTimer.current !== null) window.clearTimeout(swapTimer.current);
    swapTimer.current = window.setTimeout(() => {
      setSwapping(null);
      swapTimer.current = null;
    }, 500);
  }, []);

  /** Persist a chain through the existing POST save mechanism. */
  const persistChain = useCallback(
    async (model: string, nextChain: ChainEntry[]) => {
      if (nextChain.length > MAX_FALLBACKS) {
        notify.error(te("chainTooLong", { max: MAX_FALLBACKS }));
        return;
      }
      const normalized = normalizeChain(nextChain);
      const previous = chains[model] ?? [];
      setChains((current) => ({ ...current, [model]: normalized }));
      setSaving(true);
      try {
        const response = await fetch("/api/fallback/chains", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, chain: normalized }),
        });
        if (!response.ok) throw new Error(String(response.status));
      } catch {
        setChains((current) => ({ ...current, [model]: previous }));
        notify.error(t("failedCreateChain"));
      } finally {
        setSaving(false);
      }
    },
    [chains, notify, te, t]
  );

  const computeSlot = useCallback((model: string, clientX: number): number | null => {
    const container = chipContainers.current[model];
    const chips = container?.querySelectorAll<HTMLElement>(`.${dragStyles.chip}`);
    if (!chips || chips.length === 0) return null;
    let slot = chips.length;
    for (let i = 0; i < chips.length; i += 1) {
      const rect = chips[i].getBoundingClientRect();
      if (clientX < rect.left + rect.width / 2) {
        slot = i;
        break;
      }
    }
    return slot;
  }, []);

  const commitDrop = useCallback(
    (target: DragTarget, slot: number | null) => {
      if (slot === null) return;
      const chain = chains[target.model] ?? [];
      if (target.index >= chain.length) return;

      const from = target.index;
      markSwapping(target);
      if (slot === from || slot === from + 1) return;

      const next = [...chain];
      if (slot === 0 && from > 0) {
        // Primary ↔ fallback swap: the fallback takes priority 1 and the old
        // primary moves into its place, with every other entry untouched.
        [next[0], next[from]] = [next[from], next[0]];
      } else {
        const insertAt = slot > from ? slot - 1 : slot;
        const [moved] = next.splice(from, 1);
        next.splice(insertAt, 0, moved);
      }
      void persistChain(target.model, next);
    },
    [chains, markSwapping, persistChain]
  );

  const handleChipDragStart = (model: string, index: number, event: ReactDragEvent) => {
    setDragTarget({ model, index });
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", `${model}:${index}`);
  };

  const handleChipDragOver = (event: ReactDragEvent) => {
    if (!dragTarget) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropSlot(computeSlot(dragTarget.model, event.clientX));
  };

  const handleChipDrop = (event: ReactDragEvent) => {
    if (!dragTarget) return;
    event.preventDefault();
    const slot = computeSlot(dragTarget.model, event.clientX);
    const target = dragTarget;
    clearDragVisuals();
    commitDrop(target, slot);
  };

  const handlePointerDown = (model: string, index: number, event: ReactPointerEvent) => {
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
    touchRef.current = {
      model,
      index,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      engaged: false,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent) => {
    const touch = touchRef.current;
    if (!touch) return;
    if (!touch.engaged) {
      const dx = event.clientX - touch.startX;
      const dy = event.clientY - touch.startY;
      // Vertical movement stays with the browser so the page still scrolls.
      if (Math.abs(dx) <= 14 || Math.abs(dx) <= Math.abs(dy)) return;
      touch.engaged = true;
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
      setDragTarget({ model: touch.model, index: touch.index });
    }
    event.preventDefault();
    touch.lastX = event.clientX;
    setTouchGhost({ x: event.clientX, y: event.clientY });
    setDropSlot(computeSlot(touch.model, event.clientX));
  };

  const handlePointerUp = () => {
    const touch = touchRef.current;
    const slot = touch?.engaged ? computeSlot(touch.model, touch.lastX) : null;
    const target = touch ? { model: touch.model, index: touch.index } : null;
    clearDragVisuals();
    if (target) commitDrop(target, slot);
  };

  const handleCreate = async () => {
    if (!newModel.trim() || !newProviders.trim()) {
      notify.warning(t("fillModelAndProviders"));
      return;
    }

    const providers = newProviders
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (providers.length === 0) {
      notify.warning(t("addAtLeastOneProvider"));
      return;
    }
    if (providers.length > MAX_FALLBACKS) {
      notify.error(te("chainTooLong", { max: MAX_FALLBACKS }));
      return;
    }

    const chain = providers.map((provider, index) => ({ provider, priority: index + 1, enabled: true }));
    setSaving(true);
    try {
      const res = await fetch("/api/fallback/chains", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: newModel.trim(), chain }),
      });
      if (res.ok) {
        notify.success(t("chainCreated", { model: newModel.trim() }));
        setNewModel("");
        setNewProviders("");
        setShowCreate(false);
        await fetchChains();
      } else {
        notify.error(t("failedCreateChain"));
      }
    } catch {
      notify.error(t("failedCreateChain"));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (model) => {
    if (!(await requestConfirm(t("deleteChainConfirm", { model })))) return;
    try {
      const res = await fetch("/api/fallback/chains", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
      });
      if (res.ok) {
        notify.success(t("chainDeleted", { model }));
        await fetchChains();
      } else {
        notify.error(t("failedDeleteChain"));
      }
    } catch {
      notify.error(t("failedDeleteChain"));
    }
  };

  if (loading) {
    return (
      <Card icon="timeline" title={te("title")}>
        <p className="sr-only" role="status">
          {t("loadingFallbackChains")}
        </p>
        <Skeleton className="h-16 w-full" />
      </Card>
    );
  }

  const chainEntries = Object.entries(chains);
  const atLimit = chainEntries.length >= MAX_FALLBACKS;
  const ghostEntry =
    dragTarget && Array.isArray(chains[dragTarget.model])
      ? chains[dragTarget.model][dragTarget.index]
      : undefined;
  const ghostAuth = ghostEntry?.authType ?? ghostEntry?.auth_type;

  return (
    <Card
      icon="timeline"
      title={te("title")}
      subtitle={te("description")}
      action={
        <Button
          size="sm"
          variant={showCreate ? "outline" : "primary"}
          aria-expanded={showCreate}
          disabled={atLimit && !showCreate}
          title={atLimit ? te("chainTooLong", { max: MAX_FALLBACKS }) : undefined}
          onClick={() => setShowCreate(!showCreate)}
        >
          {showCreate ? tc("cancel") : t("addChain")}
        </Button>
      }
    >
      <p role="status" className="mb-3 text-2xs text-text-muted">
        {te("chainLimit", { max: MAX_FALLBACKS })}
      </p>

      {/* Create Form */}
      {showCreate && (
        <Card.Section className="mb-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
            <Input
              label={t("modelName")}
              placeholder={t("modelNamePlaceholder")}
              value={newModel}
              onChange={(e) => setNewModel(e.target.value)}
            />
            <Input
              label={t("providersCommaSeparated")}
              placeholder={t("providersCommaSeparatedPlaceholder")}
              value={newProviders}
              onChange={(e) => setNewProviders(e.target.value)}
            />
          </div>
          <Button variant="primary" size="sm" onClick={handleCreate} loading={saving}>
            {t("createChain")}
          </Button>
        </Card.Section>
      )}

      {/* Chains List */}
      <div>
        {chainEntries.length === 0 ? (
          <EmptyState icon="timeline" title={te("title")} description={te("empty")} />
        ) : (
          <div className="flex flex-col gap-2">
            {chainEntries.map(([model, chain]) => {
              const entries = Array.isArray(chain) ? chain : [];
              return (
                <Card.Section key={model} className="flex flex-col gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-mono text-sm text-text-main truncate" title={model}>
                      {model}
                    </span>
                    <span className="text-2xs text-text-muted">
                      {entries.length} / {MAX_FALLBACKS}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="ml-auto"
                      onClick={() => handleDelete(model)}
                      title={t("deleteChain")}
                      aria-label={`${t("deleteChain")} ${model}`}
                    >
                      <Icon name="close" size={16} />
                    </Button>
                  </div>

                  <div
                    ref={(node) => {
                      chipContainers.current[model] = node;
                    }}
                    className={`${dragStyles.row} flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-bg-alt/40 p-2`}
                    onDragOver={handleChipDragOver}
                    onDrop={handleChipDrop}
                    onDragEnd={clearDragVisuals}
                  >
                    {entries.map((entry, index) => {
                      const isDragging = dragTarget?.model === model && dragTarget.index === index;
                      const isSwapping = swapping?.model === model && swapping.index === index;
                      const isPrimary = index === 0;
                      return (
                        <Fragment key={`${entry.provider}-${index}`}>
                          <div
                            aria-hidden="true"
                            className={`${dragStyles.dropSlotInline} ${
                              dropSlot === index && dragTarget?.model === model
                                ? dragStyles["dropSlotInline--active"]
                                : ""
                            }`}
                          />
                          <div
                            draggable
                            onDragStart={(event) => handleChipDragStart(model, index, event)}
                            onPointerDown={(event) => handlePointerDown(model, index, event)}
                            onPointerMove={handlePointerMove}
                            onPointerUp={handlePointerUp}
                            onPointerCancel={clearDragVisuals}
                            className={`${dragStyles.chip} ${dragStyles.row} inline-flex max-w-full items-center gap-1.5 rounded-full border bg-bg px-2 py-1 text-xs ${
                              isPrimary ? `${dragStyles.chipTarget} border-primary/40` : "border-border"
                            } ${isDragging ? dragStyles["row--dragging"] : ""} ${
                              isSwapping ? dragStyles["row--swapping"] : ""
                            }`}
                            title={isPrimary ? te("priority") : entry.provider}
                          >
                            {entry.provider && <ProviderIcon providerId={entry.provider} size={14} />}
                            <Badge
                              size="sm"
                              tone={chainTone(index)}
                              dot
                              title={`${te("priority")} ${index + 1}`}
                            >
                              {index + 1}. {entry.provider}
                            </Badge>
                            <button
                              type="button"
                              onClick={() =>
                                void persistChain(model, [
                                  ...entries.slice(0, index),
                                  { ...entry, enabled: entry.enabled === false },
                                  ...entries.slice(index + 1),
                                ])
                              }
                              title={te("enabled")}
                              aria-label={`${te("enabled")} ${entry.provider ?? ""}`}
                              className="text-2xs text-text-muted hover:text-text-main"
                            >
                              {entry.enabled === false ? "○" : "✓"}
                            </button>
                            <button
                              type="button"
                              disabled={entries.length <= 1}
                              onClick={() =>
                                void persistChain(model, [
                                  ...entries.slice(0, index),
                                  ...entries.slice(index + 1),
                                ])
                              }
                              title={te("remove")}
                              aria-label={`${te("remove")} ${entry.provider ?? ""}`}
                              className="text-text-muted hover:text-error"
                            >
                              <Icon name="close" size={12} />
                            </button>
                          </div>
                        </Fragment>
                      );
                    })}
                    <div
                      aria-hidden="true"
                      className={`${dragStyles.dropSlotInline} ${
                        dropSlot === entries.length && dragTarget?.model === model
                          ? dragStyles["dropSlotInline--active"]
                          : ""
                      }`}
                    />
                  </div>

                  {addingFor === model ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        size="xs"
                        value={providerDraft}
                        onChange={(event) => setProviderDraft(event.target.value)}
                        placeholder={te("provider")}
                        aria-label={te("provider")}
                        className="min-w-0 flex-1 sm:max-w-xs"
                      />
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={!providerDraft.trim() || entries.length >= MAX_FALLBACKS}
                        onClick={() => {
                          void persistChain(model, [
                            ...entries,
                            { provider: providerDraft.trim(), priority: entries.length + 1, enabled: true },
                          ]);
                          setProviderDraft("");
                          setAddingFor(null);
                        }}
                      >
                        {te("save")}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setAddingFor(null)}>
                        {tc("cancel")}
                      </Button>
                    </div>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      icon="add"
                      disabled={entries.length >= MAX_FALLBACKS}
                      title={
                        entries.length >= MAX_FALLBACKS
                          ? te("chainTooLong", { max: MAX_FALLBACKS })
                          : undefined
                      }
                      onClick={() => {
                        setAddingFor(model);
                        setProviderDraft("");
                      }}
                    >
                      {te("addProvider")}
                    </Button>
                  )}
                </Card.Section>
              );
            })}
          </div>
        )}
      </div>

      {touchGhost && dragTarget && ghostEntry && (
        <div
          aria-hidden="true"
          className={dragStyles.dragGhost}
          style={{ left: touchGhost.x, top: touchGhost.y }}
        >
          {ghostEntry.provider && <ProviderIcon providerId={ghostEntry.provider} size={14} />}
          {ghostAuth && <Badge size="sm" variant="info">{ghostAuth}</Badge>}
          <span className={dragStyles.dragGhostLabel}>{ghostEntry.provider}</span>
        </div>
      )}
      {confirmDialog}
    </Card>
  );
}
