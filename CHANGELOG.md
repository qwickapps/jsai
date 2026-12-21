# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Model catalog: `getModelCatalog()`, `detectRecommendedModel()` helpers with dtype/task awareness (#7, #37)
- Model validation and fallback chain: `validateModel()`, `configure({ modelFallbacks, maxFallbackAttempts })` and multi-model resolution (#25, #26)
- Streaming support: `chatOllamaStream()` and `chatByokStream()` for token-by-token generation (#35, #36)
- Event system and debug mode: `events.js` module with `on`/`off`/`emit`, `setDebugMode()` for verbose logging (#8, #39)
- Model preloading and cache inspection: `preloadModel()`, `isModelCached()`, `clearModelCache()` (#11, #38)
- User-provided `fallbackFn` callback to `chatWithFallback()` (#33, #34)
- ONNX runtime error code mapping to human-readable messages with remediation advice (#31, #32)
- Timeout support for BYOK backend and forwarded `timeoutMs` to Ollama (#23, #24)

### Fixed

- `preloadModel()` default loader now applies the same `env.allowRemoteModels`, `env.allowLocalModels`, and resolved `env.localModelPath` settings as chat's local-only path, so hosts using local assets no longer fail preload or load different assets (#46)
- Progress callback documentation corrected: `progress_callback` receives flat event objects (`status`, `loaded`, `total`, `progress`) from Transformers.js, not nested `{ data: { ... } }` shape; all code examples and JSDoc updated (#46)
- Default-loader pipelines are now retained for chat reuse instead of being discarded: `preloadModel` followed by `chat('webgpu', ...)` reuses the preloaded pipeline when model/dtype/path match; pipelines are disposed when replaced or abandoned (#46)
- `isModelCached()` documented as a hint, not a readiness guarantee: a single cached `config.json` returns `true`, so startup flows now always await `preloadModel` before enabling chat, even when cache entries exist (#46)
- `clearModelCache('')` (empty string) no longer selects every cache entry: only `null` or no argument clears all; explicit `undefined`, empty string, or non-string throws `TypeError` before opening the cache (#46)
- `clearModelCache` deletion count now increments only when `cache.delete()` returns `true`, matching the Cache API's boolean result; concurrent deletion no longer inflates the reported count (#46)
- Cache Storage honesty note corrected: Transformers.js's browser build opens and populates `transformers-cache` itself, so these helpers inspect and delete its default entries; documentation now distinguishes that cache from HTTP caching, filesystem/custom caches, and already-loaded pipelines (#46)
- Default-loader test coverage added: tests exercise the dynamic-import branch through a configured transformer fixture, verifying environment settings, actual pipeline invocation, progress delivery, failure propagation, and chat reuse (#46)
- Clear-all verification in `scripts/verify.sh` now asserts the cache is empty after `clearModelCache()` (not just the returned count) and exercises multi-entry clearing with `keys()` snapshots (#46)

- `compareModels()` and `validateModel()` now reject inherited `Object.prototype` keys (`toString`, `constructor`, `__proto__`) instead of returning NaN or undefined metadata. Both use `Object.hasOwn()` for own-property lookup before reading registry entries (#37, #44)
- `detectRecommendedModel()` now correctly handles the case where `detectWebgpu()` rejects (e.g. when `navigator` is undefined) — the outer catch in `detectRecommendedModel()` treats any throw from detection as "unavailable" and still returns the recommended model ID (#37, #44)
- ONNX error-code advice for codes 1–4 now matches official ORT meanings (ORT_FAIL, ORT_INVALID_ARGUMENT, ORT_NO_SUCHFILE, ORT_NO_MODEL) instead of incorrect context-failure, OOM, and type-error labels (#47)
- `formatOnnxError` now correctly maps codes from `Error` inputs (previously `new Error('3')` returned raw text instead of mapped advice) and from labelled short codes such as `"ONNX Runtime error 3"` (#47)
- WebGPU timeout regression, Private Network Access (PNA) precedence, and fallback settings (#19, #20)
- Cross-origin path resolution: vendor/model paths now resolve against the host page, not the CDN origin

### Removed

- Demo-specific helpers from `ollama-client.js` (#21, #22)
