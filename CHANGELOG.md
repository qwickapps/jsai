# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Timeout support for all backends (WebGPU: 30s+10s stall, BYOK: 30s, Ollama: configurable)
- PNA (Private Network Access) detection in `detectOllama()` with actionable error messages
- `chatWithFallback()` and `chatWithFallbackAndMock()` for automatic tier fallback
- Device observability field (`device`) in all backend responses
- `isLocalhost()` helper for detecting private network addresses
- Comprehensive test suite with 41 tests covering detection, tier selection, timeouts, and fallback

### Changed
- Ollama and BYOK responses now include `device` field for consistency with WebGPU
- Improved error messages for BYOK timeouts and Ollama connection failures

### Removed
- Demo-specific helpers from `ollama-client.js` (`directDecisionFormat`, `structuredDirectDecision`, `toolCallDecision`)

## [0.1.0] - 2026-12-10

### Added
- Initial extraction from Sundai Hack 138 project 2
- WebGPU, Ollama, and BYOK (Groq/OpenRouter) tier support
- Device observability for WebGPU (`device: 'webgpu' | 'wasm'`)
- Availability detection with detailed failure reasons
- Configuration API for namespace, model, and asset paths
- Settings persistence via localStorage