/** Deterministic replay harness for the Manifest async task contract. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { clearManifestCompatConfigCache } from "@/lib/manifestCompat/config";
import type { ManifestCompatConfig } from "@/lib/manifestCompat/types";

const originalConfigPath = process.env.MANIFEST_COMPAT_CONFIG;
const fixturesDir = fileURLToPath(new URL("./fixtures/", import.meta.url));

export function fixtureText(name: string): string {
  return fs.readFileSync(path.join(fixturesDir, name), "utf8");
}

export function fixtureJson<T = Record<string, unknown>>(name: string): T {
  return JSON.parse(fixtureText(name)) as T;
}

/** Point the real config loader at a temporary file (or a missing one). */
export async function withConfig<T>(
  config: ManifestCompatConfig | null,
  run: () => Promise<T>
): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-async-replay-"));
  try {
    if (config) {
      fs.writeFileSync(path.join(dir, "manifest-compat.json"), JSON.stringify(config));
      process.env.MANIFEST_COMPAT_CONFIG = path.join(dir, "manifest-compat.json");
    } else {
      process.env.MANIFEST_COMPAT_CONFIG = path.join(dir, "missing.json");
    }
    clearManifestCompatConfigCache();
    return await run();
  } finally {
    clearManifestCompatConfigCache();
    if (originalConfigPath === undefined) delete process.env.MANIFEST_COMPAT_CONFIG;
    else process.env.MANIFEST_COMPAT_CONFIG = originalConfigPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function restoreConfigEnv(): void {
  if (originalConfigPath === undefined) delete process.env.MANIFEST_COMPAT_CONFIG;
  else process.env.MANIFEST_COMPAT_CONFIG = originalConfigPath;
  clearManifestCompatConfigCache();
}

export function multipartRequest(
  url: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {}
): { request: Request; formData: FormData } {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) formData.append(key, value);
  formData.append("file", new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: "audio/mpeg" }), "clip.mp3");
  const request = new Request(url, { method: "POST", headers, body: formData });
  return { request, formData };
}

/** A provider-style success whose accounting counter is owned by the delegate. */
export function providerResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": typeof body === "string" ? "text/plain" : "application/json",
      "X-OmniRoute-Model": "whisper-large-v3",
      "X-Request-ID": "req_provider_1",
    },
  });
}
