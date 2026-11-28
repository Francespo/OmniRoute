/**
 * Config loader for the Manifest compatibility layer.
 *
 * The config is a JSON file so operators can migrate their staging rules without
 * a code change and so tests can inject it through an env var. Set
 * `MANIFEST_COMPAT_CONFIG=/path/to/manifest-compat.json`; otherwise the loader
 * looks for `manifest-compat.json` in the OmniRoute data dir and treats a missing
 * or malformed file as an empty config (fail-open for the gateway: no behaviour
 * changes unless an operator explicitly opts in).
 */

import fs from "node:fs";
import path from "node:path";

import { resolveDataDir } from "@/lib/dataPaths";
import type { ManifestCompatConfig } from "./types";

const EMPTY: ManifestCompatConfig = {};

let cached: { file: string; mtimeMs: number; config: ManifestCompatConfig } | null = null;

export function manifestCompatConfigPath(): string {
  if (process.env.MANIFEST_COMPAT_CONFIG) return path.resolve(process.env.MANIFEST_COMPAT_CONFIG);
  // Use the project's data-dir resolver (XDG/APPDATA + test-context guard), not
  // a bare env lookup, so this hook resolves the same directory as the DB.
  return path.join(resolveDataDir(), "manifest-compat.json");
}

/** Read (and mtime-cache) the compatibility config. Never throws. */
export function loadManifestCompatConfig(): ManifestCompatConfig {
  const file = manifestCompatConfigPath();
  try {
    const stat = fs.statSync(file);
    if (cached && cached.file === file && cached.mtimeMs === stat.mtimeMs) return cached.config;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      cached = { file, mtimeMs: stat.mtimeMs, config: EMPTY };
      return EMPTY;
    }
    const config = parsed as ManifestCompatConfig;
    cached = { file, mtimeMs: stat.mtimeMs, config };
    return config;
  } catch {
    cached = null;
    return EMPTY;
  }
}

/** Test helper: drop the mtime cache after replacing the config file. */
export function clearManifestCompatConfigCache(): void {
  cached = null;
}

/** True when no compatibility feature is configured. */
export function hasManifestCompatConfig(): boolean {
  return Object.keys(loadManifestCompatConfig()).length > 0;
}
