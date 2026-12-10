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
- Model preloading and cache inspection: `preloadModel()`, `getLoadedModels()`, `isModelCached()` (#11, #38)
- User-provided `fallbackFn` callback to `chatWithFallback()` (#33, #34)
- ONNX runtime error code mapping to human-readable messages with remediation advice (#31, #32)
- Timeout support for BYOK backend and forwarded `timeoutMs` to Ollama (#23, #24)

### Fixed

- WebGPU timeout regression, Private Network Access (PNA) precedence, and fallback settings (#19, #20)
- Cross-origin path resolution: vendor/model paths now resolve against the host page, not the CDN origin

### Removed

- Demo-specific helpers from `ollama-client.js` (#21, #22)
