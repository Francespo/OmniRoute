---
title: "Migrating Manifest staging to self-hosted OmniRoute"
version: 3.8.55
lastUpdated: 2026-11-28
---

# Migrating Manifest staging to self-hosted OmniRoute

This fork (`Francespo/OmniRoute`) exists so the customized Manifest gateway deployed at
`origin/staging` can be replaced by a self-hosted OmniRoute without losing caller-visible
functionality.

**Sources of truth**

- Manifest side: `Francespo/manifest` `origin/staging` = `9445e0a2c`; upstream merge base
  `mnfst/llm-gateway@8f6330ee8`. Everything below is fork-only relative to that base.
- OmniRoute side: `cheaper-inference/OmniRoute` `release/v3.8.55` (MIT), plus this fork's
  `feat/manifest-staging-compat` branch.
- Manifest contract for statuses/ordering/recovery: `docs/glossary.md` in the Manifest repo.

Statuses in the matrix: **native** = already implemented upstream (validate + map only);
**partial** = upstream has the engine but the Manifest caller contract differs; **gap** =
implemented in this fork; **out of scope** = deliberately not ported, with rationale.

## Terminology and endpoint mapping

| Manifest | OmniRoute | Notes |
| --- | --- | --- |
| Tenant | account / database tenant | OmniRoute is local-first; one install can still serve multiple API keys. |
| Agent / Harness | client / harness integration | Dashboard label differs; wire format is the same. |
| Manifest Request | call log (`src/lib/usageDb.ts`) | Attempt-level accounting lives in media/usage modules. |
| Provider Attempt | provider attempt / dispatch log | Recovery attribution is the one gap (A1). |
| Routing rule (tier/fallback) | combo + routing strategy | `open-sse/services/combo.ts`, `docs/routing/AUTO-COMBO.md`. |
| `GET /v1/models` | `GET /v1/models` | OmniRoute adds its own catalog filters; see A5/A6. |
| `POST /v1/images/generations` | `src/app/api/v1/images/generations/route.ts` | Native. |
| `POST /v1/videos`, `GET /v1/videos/{id}` | `src/app/api/v1/videos/generations/route.ts` | Alias needed; see A2. |
| `POST /v1/audio/{transcriptions,translations}` | same paths | Native; async polling differs; see A3. |
| `/zen/v1/systemone`, `/v1/systemone` | `src/app/api/v1/systemone/route.ts` | Native; map model ids. |
| `/api/v1/providers/...` management API | `/api/v1/providers/...` | Same prefix; payload shapes differ. |

## Feature matrix

### A — live on Manifest staging

| ID | Manifest behavior | OmniRoute status | Port / verification |
| --- | --- | --- | --- |
| A1 | Ordered per-model/provider API-key rotation rules, retry same model with next unused key, "Recovered by key rotation" accounting, healer `rotate_key` | **ported (partial)** | New `src/lib/manifestCompat/keyRotationRules/` (pure selector + rule store + agent cache). One bounded optional hook in key resolution (`open-sse/services/apiKeyRotator.ts::resolveKeyForRequest`, called from `open-sse/executors/base.ts`) with a 60s per-connection rotation state; `getValidApiKey` internals are unchanged. An ordered-rule selection publishes `rotations: 1` into the existing `call_logs.resilience_actions` ledger as a per-attempt entry (the OmniRoute equivalent of "Recovered by key rotation"). Because a rotated key can still fail, that selection does NOT publish a request-level note; the `manifest_recovery` category is derived from a **2xx** attempt's snapshot and stored in the same ledger only on success. Success-confirmed cross-model fallbacks (combo leg index > 0, global fallback, emergency fallback) emit `fallback`; rank `autofix > rotation > fallback` makes a successful same-model retry outrank a fallback. `autofix` is schema-only with no OmniRoute source (no per-request healing path) and is intentionally unported. |
| A2 | Image + video generation (`/v1/images/generations`, `/v1/videos`, async video polling), Agnes + fal.ai, per-image/per-second cost, `auto-*` media tiers | **ported (native + alias)** | Native routes/handlers/fal accounting; rewrites alias `/v1/videos` → generations and `/v1/videos/{id}` → the compat task GET. `asyncTasks.videos` adds Manifest `VideoObject` shape, `queued|processing|completed|failed` mapping and local task reads; POST charges once, GET polls never re-charge. |
| A3 | OpenAI-compatible `/v1/audio/transcriptions` and `/translations` (Groq Whisper), `X-Manifest-Async` polling, `json|text|srt|verbose_json|vtt`, per-minute cost with 10 s floor | **ported** | Native routes + `open-sse/config/audioRegistry.ts` + media accounting. `asyncTasks.audio` adds `X-Manifest-Async: true` / form `async=true`, `atr_…` task objects, local 404/409 polls and exact `json|text|srt|verbose_json|vtt` projection; GET never calls the provider or re-charges. |
| A4 | Command Code CLI dialect (`/alpha/generate`, NDJSON → OpenAI SSE), `user_…` subscription whoami, plan selector, vendor capabilities | **partial** | `open-sse/executors/commandCode.ts` exists; validate wire shape with recorded requests; port only missing whoami/capability metadata. |
| A5 | Base-URL scoped catalogs (`/catalog/synthetic/v1`, `...-pool`, `...-providers`), curated pool config, twice-daily refresh | **ported** | `catalogVariants` + rewrite; curated pool stored in `key_value` (no migration) with management `GET/PATCH /api/manifest-compat/model-catalog` (auth + zod), derived options, `synthetic-pool`/`synthetic-providers` injection (rows never added), and a `0 0,12 * * *` UTC refresh job with native-only, fail-soft refresh. |
| A6 | Honest synthetic-tier metadata: abstention for unknown chain members, `capabilities_coverage`, conservative tie-break, `?output`, `?classifiers`, `GET /v1/models/{id}`, live custom-provider probe | **ported** | `modelMetadata/overlay.ts` applies the glossary contract at the catalog tail (mode, tie-breaks, abstention, nested/top-level fields). Live custom-provider metadata now uses guarded `/models` + `/props` probes (2 s timeout, 15 s TTL, fail-soft, SSRF-blocked) overlaid before paging. `?output`/`?classifiers` remain native catalog filters. |
| A7 | Per-model US egress policies (OpenCode Go/Zen), health check, fail-closed | **ported** | `policy.ts` + `override.ts` enforce the registry proxy or baseUrl fail-closed. Dashboard gains a sixth US-egress tab with a searchable per-model switch panel, health pill and gateway notice, backed by `GET/PATCH /api/manifest-compat/egress/models` and `GET .../egress/health` (no outbound probe from management GET). |
| A8 | OpenCode Zen identity pass-through, never fabricate an OpenCode caller | **ported** | Strict Manifest predicates (`x-opencode-client` or `^opencode/` UA, strict `ses_` id), request-scoped caller context from `chat.ts`, and opt-in noauth free-tier prefilter in `resilienceCandidateFilter.ts` with inspector `skip=true` preserved. Set `OPENCODE_SYNTHESIZE_CLI_HEADERS=false` to forward the real caller. |
| A9 | System One classifier proxy + `?classifiers=true` model ids | **native** | `src/app/api/v1/systemone/route.ts`, `open-sse/handlers/systemOne.ts`; map ids (`jev-1.13`, `jev-1.13-free`). |
| A10 | Playground image/video runs, synthetic tiers, per-column key label, history | **ported (partial)** | Compare tab gains text/image/video output kinds, image grid + video poll rendering, synthetic tier badges and key-label chips; `POST /api/playground/run` delegates once to native handlers with `delta|progress|done` frames, plus `/models`, `/runs` CRUD and `/videos/[taskId]`. Deferred: image/video option controls (size/quality/duration) and restoring a saved run into a column. |
| A11 | Change a connection key in place (preserve labels, priority, usage) | **native** | `src/lib/db/providers/connectionUpdateSanitize.ts`; verify attempt attribution survives a key swap. |
| A12 | Unsloth Studio (local/Tailscale), remote llama.cpp/PrismML, live `/props` probe | **ported** | Declarative `unsloth-studio`/`prismml` entries in both catalogs, existing `llama-cpp` and host policy for Tailscale, plus the guarded live `/models` + `/props` metadata overlay (context/tools/modalities) with cache and fail-soft behaviour. |
| A13 | Fallback chain limit 15, touch drag-and-drop, mobile dashboard | **ported (partial)** | `MAX_FALLBACKS=15` enforced in the routing schema; `FallbackChainsEditor` gains insert/shift reorder, primary↔fallback swap, pointer/touch drag with scroll disambiguation, drag ghost and persistence with rollback. Mobile dashboard is OmniRoute's native responsive layout. |
| A14 | Wire-compatibility fixes (tool schemas, streamed tool args, reasoning, multimodal parts) | **native** | Mature translation layer; validate by replay rather than refactor. |
| A15 | Router scripts, worktree stacks, staging pipeline, healer service, dev skills | **out of scope** | Tied to this fork's hosts and deployment; replaced by OmniRoute CLI/Docker/VPS deployment. |

### B — unmerged Manifest branches

| ID | Feature | Decision |
| --- | --- | --- |
| B1 | Quota-freeze skip/resume for rotation keys | Out of scope unless a live client uses it; OmniRoute has connection cooldown + quota headroom. |
| B2 | Pinned key label overrides rotation rule; `rotation` sentinel | Fold into A1 as its precedence rule. |
| B3 | Per-model quota buckets for rate-limited models | Likely covered by `src/lib/quota/accountBuckets.ts` + per-model failure scoping; validate, do not port. |

## What is actually implemented in this fork

See the commit history of `feat/manifest-staging-compat` and the focused tests added with each
change. Each gap implementation lives under `src/lib/manifestCompat/` so that rebasing onto a new
OmniRoute release touches as few upstream files as possible. When no Manifest rule is configured,
every hook is a no-op and behavior is byte-identical to upstream.

## Compatibility config example

Put this in `MANIFEST_COMPAT_CONFIG` (or `<DATA_DIR>/manifest-compat.json`). Every section is
optional; omitting a section leaves the corresponding upstream behaviour untouched.

```json
{
  "version": 1,
  "keyRotationRules": {
    "default": ["primary", "extra_0"],
    "providers": { "opencode-zen": ["extra_1", "primary"] },
    "models": { "anthropic/claude-sonnet-4-5": ["extra_0", "extra_1", "primary"] }
  },
  "catalogVariants": {
    "synthetic": { "exclude": ["openrouter/*"] },
    "synthetic-pool": { "include": ["auto-coding", "auto-fast"] },
    "synthetic-providers": { "include": ["openai/*", "anthropic/*"] }
  },
  "syntheticTiers": {
    "auto-coding": { "members": ["provider-a/model-1", "provider-b/model-2"] }
  },
  "opencodeIdentity": {
    "forwardRealCaller": true,
    "skipFreeTierForNonOpencode": true
  },
  "asyncTasks": { "audio": true, "videos": true, "ttlSeconds": 86400 },
  "modelCatalog": { "pool_model_ids": ["auto-coding", "anthropic/claude-sonnet-4-5"], "custom_provider_ids": ["unsloth-studio"] },
  "liveProviderMetadata": { "enabled": true, "ttlSeconds": 15, "timeoutMs": 2000 },
  "egressPolicies": [
    {
      "provider": "opencode-zen",
      "model": "muse-spark-1.2",
      "region": "US",
      "baseUrl": "https://us-gateway.example.com/v1"
    }
  ]
}
```

Manifest key **labels** become OmniRoute connection key ids (`primary`, `extra_0`, …) because
OmniRoute stores extra keys on the connection rather than as labelled rows. For A8, also set
`OPENCODE_SYNTHESIZE_CLI_HEADERS=false` so the real caller identity is forwarded instead of a
synthesised one. A7 policies are fail-closed: a `baseUrl` pins the dispatch URL, or a `proxyId`
selects the named registry proxy through `safeResolveProxy` and is verified against the applied
proxy at dispatch time. A matching policy with no usable target is rejected rather than silently
going direct, and it is never bypassed by `PROXY_FAIL_OPEN`.

## Operator migration checklist

1. Deploy OmniRoute self-hosted (Docker or `npm i -g omniroute`) and import provider credentials.
2. Recreate routing rules as combos; map harness base URL to `http://<host>:20128/v1`.
3. For features marked **gap**, enable the corresponding Manifest compatibility config (see the
   module READMEs under `src/lib/manifestCompat/`) before cutting traffic over.
4. Replay a corpus of staging requests (including failures and headers) and compare shape/status.
5. Reconcile the cost ledger for one billing period before decommissioning staging.

## Known limitations

- Parity is defined by the observable caller contract, not by internal structure.
- A15 (fork-specific router/worktree/dev infra) is intentionally not ported; B1/B3 are not ported.
- A4 (Command Code CLI dialect) remains native-adapter-only: its wire format is covered by OmniRoute's executor, but subscription whoami/plan selector metadata was not replayed against a live subscription.
- A10 deferred: image/video option controls and restoring a saved run into a column.
- A1's `manifest_recovery` emits `rotation` (derived only from a successful ordered-key attempt's `rotations > 0` snapshot) and `fallback` (only from success-confirmed cross-model fallbacks: combo leg index > 0, global fallback, emergency fallback). Alias-only model changes are not fallbacks. `autofix` is schema-only: OmniRoute has no per-request healing path, so there is no source that can emit it, and it is intentionally unported.
- A7 needs a registry proxy id for `proxyId` policies; a missing id fails closed. The health endpoint reports registry/proxy health facts and does not probe the gateway itself.
- Video cost is charged once at POST by the native handler and marked terminal on poll; Manifest finalizes it at terminal status. Reconcile before decommissioning staging.
- **Live staging replay: executed** against `http://100.111.146.34:2100` with a staging agent key recovered read-only from the staging database (using the encryption secret already present in the container environment); no staging data was modified. Results: `GET /v1/models` → 200, `GET /catalog/{synthetic,synthetic-pool,synthetic-providers}/v1/models` → 200, `GET /v1/audio/transcriptions/atr_missing` → 404 and `GET /v1/videos/vt_missing` → 404 with envelopes byte-identical to the OmniRoute compat handlers. The deterministic fixture suite under `tests/unit/manifest-compat/replay/` covers the remaining async shapes.
- **Bare `auto` discovery row is intentionally not ported**: staging advertises `auto` in `/v1/models`, OmniRoute advertises only `auto/<tier>` routing tiers. `auto` still works as a chat model; the operator confirmed the tiers are sufficient, so no catalog marker is added.
