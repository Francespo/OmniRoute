/**
 * Audio task result shapes and response-format projection.
 *
 * Mirrors the Manifest staging contract: the stored task always carries a
 * normalized `result` (`text`, optional `duration`/`language`/`segments`), while
 * GET can project that result to json|text|srt|verbose_json|vtt. srt/vtt cues are
 * built from the verbose_json segments with the same timestamp math as staging.
 */

export type AudioSegment = { start: number; end: number; text: string };

export type AudioResult = {
  text: string;
  duration?: number;
  language?: string;
  segments?: AudioSegment[];
};

export const AUDIO_RESPONSE_FORMATS = ["json", "text", "srt", "verbose_json", "vtt"] as const;
export type AudioResponseFormat = (typeof AUDIO_RESPONSE_FORMATS)[number];

export function isAudioResponseFormat(value: unknown): value is AudioResponseFormat {
  return typeof value === "string" && (AUDIO_RESPONSE_FORMATS as readonly string[]).includes(value);
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function segments(value: unknown): AudioSegment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: AudioSegment[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const start = finite(record.start);
    const end = finite(record.end);
    const text = typeof record.text === "string" ? record.text : undefined;
    if (start !== undefined && end !== undefined && text !== undefined) {
      result.push({ start, end, text });
    }
  }
  return result.length ? result : undefined;
}

/** Extract the normalized result from a provider body (JSON object or text body). */
export function extractAudioResult(body: unknown): AudioResult | null {
  if (typeof body === "string") return body.length ? { text: body } : null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (typeof record.text !== "string") return null;
  const result: AudioResult = { text: record.text };
  const duration = finite(record.duration);
  if (duration !== undefined) result.duration = duration;
  if (typeof record.language === "string") result.language = record.language;
  const foundSegments = segments(record.segments);
  if (foundSegments) result.segments = foundSegments;
  return result;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function timestamp(seconds: number, separator: "," | "."): string {
  const milliseconds = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(milliseconds / 3_600_000);
  const minutes = Math.floor((milliseconds % 3_600_000) / 60_000);
  const secs = Math.floor((milliseconds % 60_000) / 1000);
  const millis = milliseconds % 1000;
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(secs, 2)}${separator}${pad(millis, 3)}`;
}

export function subtitles(result: AudioResult, format: "srt" | "vtt"): string {
  const separator = format === "vtt" ? "." : ",";
  const cues = result.segments?.length
    ? result.segments.map(
        (segment) =>
          `${timestamp(segment.start, separator)} --> ${timestamp(segment.end, separator)}\n${segment.text.trim()}`
      )
    : [
        `${timestamp(0, separator)} --> ${timestamp(result.duration ?? 0, separator)}\n${result.text.trim()}`,
      ];
  const blocks = cues.map((cue, index) => (format === "srt" ? `${index + 1}\n${cue}` : cue));
  const body = blocks.join("\n\n");
  return format === "vtt" ? `WEBVTT\n\n${body}\n` : `${body}\n`;
}

export type ProjectedAudioBody = { body: string; contentType: string };

/** Project a stored result into one of the Manifest response formats. */
export function formatAudioResult(
  result: AudioResult,
  format: AudioResponseFormat,
  upstream?: unknown
): ProjectedAudioBody {
  switch (format) {
    case "text":
      return { body: result.text, contentType: "text/plain; charset=utf-8" };
    case "json":
      return {
        body: JSON.stringify({ text: result.text }),
        contentType: "application/json",
      };
    case "srt":
    case "vtt":
      return { body: subtitles(result, format), contentType: "text/plain; charset=utf-8" };
    case "verbose_json":
      return {
        body: JSON.stringify(
          upstream && typeof upstream === "object" && !Array.isArray(upstream) ? upstream : result
        ),
        contentType: "application/json",
      };
  }
}
