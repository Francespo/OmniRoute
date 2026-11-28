"use client";

/**
 * ModelEgressPanel — presentational surface for the sixth Proxy tab (A7).
 *
 * All data and mutations arrive through props; this component never fetches.
 * The fixer lane owns wiring the provider/model catalog and health probe.
 */

import { useMemo, useState } from "react";
import { Badge, Card, Input, Notice, Skeleton } from "@/shared/components";
import Icon from "@/shared/components/Icon";
import { matchesSearch } from "@/shared/utils/turkishText";

export type ModelEgressValue = "auto" | "direct" | "us";
export type UsEgressStatus = "unconfigured" | "ok" | "unreachable" | `http_${string}`;

export interface ModelEgressItem {
  model: string;
  display_name?: string | null;
  supports_us_egress?: boolean;
  us_egress_available?: boolean;
  egress: ModelEgressValue;
  /** A configured rule wins over the registry default (the “Auto” chip). */
  explicit: boolean;
}

export interface UsEgressHealth {
  configured: boolean;
  reachable: boolean;
  status: UsEgressStatus;
  /** Full target URL, used as the health badge's native tooltip. */
  target?: string;
  latency_ms?: number | null;
}

export interface ModelEgressLabels {
  title: string;
  subtitle: string;
  searchPlaceholder: string;
  searchAriaLabel: string;
  countOne: string;
  countMany: string;
  loading: string;
  empty: string;
  checking: string;
  unavailable: string;
  notConfigured: string;
  online: string;
  onlineNoLatency: string;
  unreachable: string;
  noticeIntro: string;
  noticeOutro: string;
  auto: string;
  us: string;
  direct: string;
  switchAriaLabel: string;
  footnote: string;
  tableEgress: string;
  tableExplicit: string;
  actionDirect: string;
  actionUs: string;
}

export const DEFAULT_MODEL_EGRESS_LABELS: ModelEgressLabels = {
  title: "Model egress",
  subtitle:
    "Send only the models that reject EU traffic through the US gateway. Everything else keeps the direct route. This applies to every key of this provider.",
  searchPlaceholder: "Search models…",
  searchAriaLabel: "Search models",
  countOne: "{count} model",
  countMany: "{count} models",
  loading: "Loading models…",
  empty: "No models match this search.",
  checking: "Checking US gateway…",
  unavailable: "US gateway unavailable",
  notConfigured: "US gateway not configured",
  online: "US gateway online ({latency} ms)",
  onlineNoLatency: "US gateway online",
  unreachable: "US gateway unreachable",
  noticeIntro: "The US gateway is not configured on this deployment. Set",
  noticeOutro: "to enable these switches.",
  auto: "Auto",
  us: "US",
  direct: "Direct",
  switchAriaLabel: "Route {model} through the US gateway",
  footnote:
    "The gateway sees the provider key for the models you enable here. Leave a model on Direct unless the provider blocks your region.",
  tableEgress: "Effective egress",
  tableExplicit: "Model-specific rule",
  actionDirect: "Use direct egress",
  actionUs: "Use US egress",
};

/** Localised health facts supplied by the parent (derived from the health GET). */
export interface ModelEgressHealthInfo {
  status?: string;
  target?: string;
  latency?: string;
  note?: string;
}

/** Environment names surfaced when the gateway is missing; mirrors the Manifest notice. */
export const DEFAULT_US_EGRESS_ENV_NAMES = ["OPENCODE_GO_PROXY_BASE", "OPENCODE_GO_HF_TOKEN"];

export interface ModelEgressPanelProps {
  provider: string;
  authType: string;
  /** Per-model rows. Absent means loading/empty until `loading` flips to false. */
  models?: ModelEgressItem[];
  health?: UsEgressHealth | null;
  healthInfo?: ModelEgressHealthInfo;
  loading?: boolean;
  healthLoading?: boolean;
  /** Explicit capability flag; inferred from rows when omitted. */
  supportsUsEgress?: boolean;
  /** Explicit gateway availability; inferred from rows when omitted. */
  usEgressAvailable?: boolean;
  gatewayEnvNames?: string[];
  onToggle?: (model: string, next: "us" | "direct") => void | Promise<void>;
  /** English defaults; the fixer lane can pass translated strings from `settings`. */
  labels?: Partial<ModelEgressLabels>;
}

function interpolate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in values ? String(values[key]) : match
  );
}

export default function ModelEgressPanel({
  provider,
  authType,
  models,
  health,
  healthInfo,
  loading = false,
  healthLoading = false,
  supportsUsEgress,
  usEgressAvailable,
  gatewayEnvNames = DEFAULT_US_EGRESS_ENV_NAMES,
  onToggle,
  labels,
}: ModelEgressPanelProps) {
  const [search, setSearch] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const l = { ...DEFAULT_MODEL_EGRESS_LABELS, ...labels };
  const rows = useMemo(() => models ?? [], [models]);

  const supported =
    supportsUsEgress ?? (rows.length > 0 ? rows.some((row) => row.supports_us_egress !== false) : true);
  const gatewayAvailable =
    usEgressAvailable ?? (rows.length > 0 ? rows.some((row) => row.us_egress_available === true) : undefined);

  const filtered = useMemo(
    () =>
      rows.filter(
        (row) => matchesSearch(row.model, search) || matchesSearch(row.display_name, search)
      ),
    [rows, search]
  );

  if (!supported) return null;

  const healthState = (() => {
    if (healthLoading) return { text: l.checking, variant: "default" as const };
    if (!health) return { text: l.unavailable, variant: "warning" as const };
    if (!health.configured || health.status === "unconfigured") {
      return { text: l.notConfigured, variant: "warning" as const };
    }
    if (health.reachable || health.status === "ok") {
      return {
        text:
          health.latency_ms != null
            ? interpolate(l.online, { latency: health.latency_ms })
            : l.onlineNoLatency,
        variant: "success" as const,
      };
    }
    return { text: l.unreachable, variant: "error" as const };
  })();

  const handleToggle = async (row: ModelEgressItem) => {
    const next = row.egress === "us" ? "direct" : "us";
    setPending(row.model);
    try {
      await onToggle?.(row.model, next);
    } finally {
      setPending(null);
    }
  };

  const showNotice = gatewayAvailable === false || health?.configured === false;
  const gatewayDisabled = gatewayAvailable === false;

  return (
    <Card
      padding="sm"
      title={l.title}
      subtitle={l.subtitle}
      icon="public"
      action={
        <Badge size="sm" variant={healthState.variant} dot title={health?.target || undefined}>
          {healthState.text}
        </Badge>
      }
    >
      <div className="sr-only" aria-live="polite">
        {provider} · {authType}
      </div>

      {healthInfo &&
        [healthInfo.status, healthInfo.target, healthInfo.latency, healthInfo.note].some(Boolean) && (
          <div
            role="group"
            aria-label={l.tableEgress}
            className="mb-3 flex flex-wrap gap-x-4 gap-y-1 rounded-lg border border-border bg-bg-alt/40 px-3 py-2 text-2xs text-text-muted"
          >
            {healthInfo.status && <span>{healthInfo.status}</span>}
            {healthInfo.target && <span className="truncate">{healthInfo.target}</span>}
            {healthInfo.latency && <span>{healthInfo.latency}</span>}
            {healthInfo.note && <span className="w-full">{healthInfo.note}</span>}
          </div>
        )}

      {showNotice && (
        <Notice variant="warning" icon="warning" className="mb-3">
          <span>{l.noticeIntro}</span>{" "}
          {gatewayEnvNames.map((name, index) => (
            <span key={name}>
              {index > 0 ? " and " : ""}
              <code className="font-mono text-xs text-text-main">{name}</code>
            </span>
          ))}{" "}
          <span>{l.noticeOutro}</span>
        </Notice>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input
          type="search"
          size="sm"
          icon="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={l.searchPlaceholder}
          aria-label={l.searchAriaLabel}
          className="min-w-0 flex-1 sm:max-w-xs"
          inputClassName="min-w-0"
        />
        <span role="status" className="text-xs text-text-muted tabular-nums">
          {interpolate(filtered.length === 1 ? l.countOne : l.countMany, {
            count: filtered.length,
          })}
        </span>
      </div>

      {loading ? (
        <div role="status" className="space-y-2" aria-label={l.loading}>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <span className="sr-only">{l.loading}</span>
        </div>
      ) : filtered.length === 0 ? (
        <p className="text-sm text-text-muted">{l.empty}</p>
      ) : (
        <div className="flex flex-col gap-1.5">
          {filtered.map((row) => {
            const on = row.egress === "us";
            const displayName = row.display_name && row.display_name !== row.model ? row.display_name : row.model;
            const showModelId = displayName !== row.model;
            return (
              <div
                key={row.model}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg-alt/50 px-3 py-2"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-sm font-medium text-text-main" title={row.model}>
                    {displayName}
                  </span>
                  {showModelId && (
                    <span className="truncate font-mono text-2xs text-text-muted">{row.model}</span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {!row.explicit && on && (
                    <Badge size="sm" variant="info" title={l.tableExplicit}>
                      {l.auto}
                    </Badge>
                  )}
                  <Badge
                    size="sm"
                    variant={on ? "primary" : "default"}
                    title={on ? l.actionUs : l.actionDirect}
                  >
                    {on ? l.us : l.direct}
                  </Badge>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={interpolate(l.switchAriaLabel, { model: row.model })}
                    disabled={pending === row.model || gatewayDisabled}
                    onClick={() => void handleToggle(row)}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50 ${
                      on ? "bg-primary" : "bg-bg-alt"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`inline-block size-3.5 rounded-full bg-bg shadow-sm transition-transform ${
                        on ? "translate-x-[18px]" : "translate-x-0.5"
                      }`}
                    />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <p className="mt-3 flex items-start gap-1.5 text-xs text-text-muted">
        <Icon name="shield" size={14} className="mt-0.5 text-text-muted" />
        <span>{l.footnote}</span>
      </p>
    </Card>
  );
}
