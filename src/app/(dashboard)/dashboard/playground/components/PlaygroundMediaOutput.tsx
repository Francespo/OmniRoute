"use client";

/**
 * PlaygroundMediaOutput — presentational media body for a Compare column.
 *
 * Text columns never mount this component, so their rendered output is unchanged.
 * Image rendering reuses ImageResultsInline's URL/base64 sanitisation and grid.
 */

import Badge from "@/shared/components/Badge";
import Icon from "@/shared/components/Icon";
import ImageResultsInline, { extractPlaygroundImageResults } from "./ImageResultsInline";

export type PlaygroundOutputKind = "text" | "image" | "video";

export interface PlaygroundMediaImage {
  url?: string;
  b64_json?: string;
  revised_prompt?: string;
}

export interface PlaygroundVideoTask {
  taskId?: string;
  status: "queued" | "processing" | "completed" | "failed";
  url?: string;
  seconds?: number;
  progress?: number;
  error?: string;
}

export interface PlaygroundMedia {
  images?: PlaygroundMediaImage[];
  video?: PlaygroundVideoTask;
}

export interface PlaygroundRouteInfo {
  provider?: string;
  model?: string;
  tier?: string;
  synthetic?: boolean;
  harness?: string;
}

export interface PlaygroundMediaLabels {
  generating: string;
  failed: string;
  keyChip: string;
  syntheticTitle: string;
  imageCount: string;
  videoSeconds: string;
}

export const DEFAULT_PLAYGROUND_MEDIA_LABELS: PlaygroundMediaLabels = {
  generating: "Generating video… ({status})",
  failed: "Video generation failed",
  keyChip: "Key: {label}",
  syntheticTitle: "{route} → {provider}/{model}",
  imageCount: "{count} images",
  videoSeconds: "{seconds}s video",
};

function interpolate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in values ? String(values[key]) : match
  );
}

/** Only http(s) and inline video data are safe to hand to a <video src>. */
function safeVideoSource(value: string | undefined): string | null {
  if (!value) return null;
  const source = value.trim();
  if (!source) return null;
  if (/^data:video\//i.test(source)) return source;
  try {
    const protocol = new URL(source, "http://localhost").protocol;
    return protocol === "http:" || protocol === "https:" ? source : null;
  } catch {
    return null;
  }
}

export interface PlaygroundRouteChipsProps {
  route?: PlaygroundRouteInfo;
  providerKeyLabel?: string;
  onProviderKeyClick?: () => void;
  labels?: Partial<PlaygroundMediaLabels>;
}

/** Key-label chip + synthetic route badge, shared by the column header and media body. */
export function PlaygroundRouteChips({
  route,
  providerKeyLabel,
  onProviderKeyClick,
  labels,
}: PlaygroundRouteChipsProps) {
  const l = { ...DEFAULT_PLAYGROUND_MEDIA_LABELS, ...labels };
  if (!providerKeyLabel && !route?.synthetic) return null;

  const routeName = route?.harness ?? route?.tier;
  const routeTitle = interpolate(l.syntheticTitle, {
    route: routeName ?? "",
    provider: route?.provider ?? "",
    model: route?.model ?? "",
  });

  return (
    <>
      {providerKeyLabel &&
        (onProviderKeyClick ? (
          <button
            type="button"
            onClick={onProviderKeyClick}
            title={interpolate(l.keyChip, { label: providerKeyLabel })}
            className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-bg-alt px-2 py-0.5 text-2xs text-text-muted transition-colors hover:text-text-main focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <Icon name="key" size={11} />
            <span className="truncate">{providerKeyLabel}</span>
          </button>
        ) : (
          <span
            title={interpolate(l.keyChip, { label: providerKeyLabel })}
            className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-bg-alt px-2 py-0.5 text-2xs text-text-muted"
          >
            <Icon name="key" size={11} />
            <span className="truncate">{providerKeyLabel}</span>
          </span>
        ))}
      {route?.synthetic && (
        <Badge size="sm" variant="info" title={routeTitle}>
          {routeName ? `${routeName} · ` : ""}
          {route.model ?? ""}
        </Badge>
      )}
    </>
  );
}

export interface PlaygroundMediaOutputProps extends PlaygroundRouteChipsProps {
  kind: PlaygroundOutputKind;
  media?: PlaygroundMedia;
}

export default function PlaygroundMediaOutput({
  kind,
  media,
  route,
  providerKeyLabel,
  onProviderKeyClick,
  labels,
}: PlaygroundMediaOutputProps) {
  const l = { ...DEFAULT_PLAYGROUND_MEDIA_LABELS, ...labels };
  if (kind === "text" || !media) return null;

  const images =
    kind === "image" ? extractPlaygroundImageResults({ data: media.images ?? [] }) : [];
  const video = kind === "video" ? media.video : undefined;
  const videoSrc = safeVideoSource(video?.url);
  const progressPercent =
    video?.progress === undefined
      ? 0
      : Math.min(100, Math.max(0, video.progress <= 1 ? video.progress * 100 : video.progress));

  return (
    <div className="flex min-h-0 min-w-0 max-w-full flex-col overflow-hidden">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 px-3 pt-2">
        <PlaygroundRouteChips
          route={route}
          providerKeyLabel={providerKeyLabel}
          onProviderKeyClick={onProviderKeyClick}
          labels={labels}
        />
      </div>

      {kind === "image" && (
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden">
          <ImageResultsInline images={images} />
        </div>
      )}

      {kind === "video" && (
        <div className="min-h-0 min-w-0 flex-1 space-y-2 overflow-y-auto overflow-x-hidden p-3">
          {video?.status === "failed" ? (
            <div role="alert" className="rounded-lg border border-error/30 bg-error/10 p-2 text-xs text-error">
              <span className="font-medium">{l.failed}</span>
              {video.error ? <span className="mt-1 block break-words">{video.error}</span> : null}
            </div>
          ) : videoSrc ? (
            <video
              src={videoSrc}
              controls
              playsInline
              preload="metadata"
              className="max-h-full w-full min-w-0 rounded-lg border border-border bg-bg-alt"
            />
          ) : (
            <div role="status" className="flex items-center gap-2 text-xs text-text-muted">
              <Icon name="movie" size={14} className="animate-pulse text-primary" />
              <span>{interpolate(l.generating, { status: video?.status ?? "queued" })}</span>
            </div>
          )}
          {video?.progress !== undefined && video?.status !== "failed" && !videoSrc && (
            <div
              className="h-1 w-full overflow-hidden rounded-full bg-bg-alt"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.min(100, Math.max(0, Math.round(progressPercent)))}
            >
              <div
                className="h-full bg-primary transition-[width] duration-300"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          )}
        </div>
      )}

      {(images.length > 0 || video?.seconds !== undefined) && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-border px-3 py-1 text-2xs text-text-muted tabular-nums">
          {images.length > 0 && <span>{interpolate(l.imageCount, { count: images.length })}</span>}
          {video?.seconds !== undefined && (
            <span>{interpolate(l.videoSeconds, { seconds: video.seconds })}</span>
          )}
        </div>
      )}
    </div>
  );
}
