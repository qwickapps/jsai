# @qwickapps/jsai

In-browser AI backend resolver. A calling app writes its inference/orchestration logic
once, against one `chat(tier, ...)` interface, and this library resolves which backend
actually runs it: in-browser WebGPU, a local Ollama install, or a user-supplied API key
(Groq/OpenRouter) — whichever is available, in that order.

Extracted from a working demo (Sundai Hack 138, Boston 311 MCP project) rather than
designed on a whiteboard first — see `docs/availability-vs-capability.md` for the founding
finding that shapes how this library must behave.

## Status

Early extraction, not yet a stable API. Consumed today via direct GitHub file references
(jsDelivr's GitHub-CDN serving) from two demo apps; not yet published to a package registry.

## Usage

```js
import * as backend from 'https://cdn.jsdelivr.net/gh/qwickapps/jsai@main/backend-selector.js'

backend.configure({ namespace: 'my-app' }) // optional: namespaces localStorage, picks model

const detection = await backend.detectBackends()
const settings = backend.loadSettings()
const tier = backend.pickTier(detection, settings) // 'webgpu' | 'ollama' | 'byok' | null

const response = await backend.chat(tier, {
  messages: [{ role: 'user', content: 'hello' }],
  maxTokens: 60,
})
```

See `backend-selector.js` for the full API: `detectWebgpu`, `detectOllama`,
`detectBackends`, `pickTier`, `chat`, `chatWithFallback`, `loadSettings`/`saveSettings`,
`BYOK_PROVIDERS`.

## Fallback and WebGPU timeout options

When the selected tier fails, `chatWithFallback(tier, args)` retries through the
cascade instead of throwing: Ollama if `detectOllama()` says it's reachable, then
BYOK if a key exists, then a host-supplied `fallbackFn` if provided. A successful
built-in fallback (Ollama or BYOK) carries `_fallbackFrom: tier`; a host `fallbackFn`
result is returned unannotated. Failures continue through all remaining eligible tiers;
exhaustion without a host fallback rethrows the primary error, with `_fallbackError`
attached only when a built-in fallback (Ollama or BYOK) was attempted and failed. A host
`fallbackFn` returns its result or propagates its own error. Credentials come from
`saveSettings()`'s shape below; a model or `byok` passed explicit in `args` wins over
the saved one.

```js
backend.saveSettings({
  ollama: { url: 'http://127.0.0.1:11434', model: 'llama3.2' },
  byok: { provider: 'groq', apiKey: '***', model: 'llama-3.1-8b-instant', baseUrl: 'https://api.groq.com/openai/v1' },
})

// Same args as chat(): caller's explicit model/byok win over the saved settings.
const response = await backend.chatWithFallback('webgpu', {
  messages: [{ role: 'user', content: 'hello' }],
  model: 'qwen2.5:3b', // overrides settings.ollama.model for the Ollama fallback
})
```

`chat('webgpu', ...)` additionally accepts `timeoutMs` (default 60000) and
`stallTimeoutMs` (default 20000): a hung generation is stopped — not abandoned —
through transformers.js's `InterruptableStoppingCriteria` and rejects within the
budget (`WebGPU generation timed out after …` / `stalled after …`). This requires a
transformers.js 3.x bundle in `vendor/`; an older one without
`InterruptableStoppingCriteria` exported fails loudly before any generation.

## Model validation and fallback chain

`backend-selector.js` exposes `KNOWN_MODELS` — a registry of models the library
knows how to load and run. Each entry maps a model ID to `{ size, dtype, task,
requiresChatTemplate }`. The registry is used by `validateModel()` to fail fast on
typos or unsupported configurations before any `pipeline()` call, and by
`loadWebgpuGenerator()` to read dtype metadata for each model. The registry does
NOT control fallback order — the fallback chain is built exclusively from
`configure()` settings (`webgpuModel`, `modelFallbacks`, `maxFallbackAttempts`).
See [docs/model-catalog.md](docs/model-catalog.md) for the full catalog reference.

### `validateModel(modelId, dtype='q4', task='text-generation')`

Validates that a model+dtype+task combination is supported. Returns `true` on
success; throws descriptive errors on failure:

- **Unknown model:** `Error('Unknown model: ${modelId}. Add it to KNOWN_MODELS or use a known model.')`
- **Unsupported dtype:** `Error('Model ${modelId} does not support dtype "${dtype}". Supported: ${entry.dtype.join(", ")}.')`
- **Task mismatch:** `Error('Model ${modelId} is configured for task "${entry.task}", but requested "${task}".')`

Validation runs before any pipeline creation, so an invalid configuration fails
immediately without attempting model download or loading.

### `configure({ modelFallbacks: [...], maxFallbackAttempts: N })`

Configure the model fallback chain. When the primary `webgpuModel` fails (validation
error or pipeline-creation error), the chain advances to `modelFallbacks`, bounded by
`maxFallbackAttempts`. The chain is `[WEBGPU_MODEL, ...MODEL_FALLBACKS].slice(0,
MAX_FALLBACK_ATTEMPTS)`. If all attempts fail, the last error is thrown with a message
listing all tried models.

### Example: two-model fallback chain

```js
backend.configure({
  webgpuModel: 'onnx-community/SmolLM2-135M-Instruct-ONNX',
  modelFallbacks: ['Xenova/distilgpt2'],
  maxFallbackAttempts: 2,
})

// If SmolLM2 pipeline creation fails (e.g. ONNX Runtime error),
// the chain tries Xenova/distilgpt2 before exhausting.
const result = await backend.chat('webgpu', {
  messages: [{ role: 'user', content: 'hello' }],
})
// result.device tells which backend actually executed ('webgpu' or 'wasm').
```

Pipeline creation validates each model in the chain before calling `pipeline()`, so an
invalid model (not in `KNOWN_MODELS`, wrong dtype, or wrong task) is rejected before
any download attempt. This keeps failure modes fast and diagnosable: the error message
names the model and dtype that failed, not a generic load error.

## Design principles (see docs/ for the reasoning)

- **Availability detection is cheap and safe to run on every page load.**
  Capability detection is expensive (can require multiple real generations to establish) and
  must never be probed at runtime as part of resolving which tier to use — see
  `docs/availability-vs-capability.md`.
- **No server-credentialed tier by default.** A public static page cannot hold a server
  API key without exposing it to every visitor. Adding one is the host app's job, done
  server-side with its own budget controls.
- **BYO keys never leave the browser** except to the provider they're for. Never logged,
  never sent to any of this library's own infrastructure (it has none).
- **Which backend actually executed is observable**, per `docs/availability-vs-capability.md`'s
  "Design requirement" section — not just which tier was selected. Implemented so far for
  the `webgpu` tier only: `chat('webgpu', ...)`'s response includes `device: 'webgpu' |
  'wasm'`, so a silent driver-level fallback to WASM (~100x slower) is no longer invisible
  to the calling app. `ollama` and `byok` tiers have no such ambiguity (there's exactly one
  backend behind each), so they don't need this field.

## Known limitation: the Ollama tier cannot work from a hosted (non-local) page

**If your app is served from anywhere other than `localhost`/a private-network address,
`detectOllama()` will always fail — this is a hard Chrome security boundary, not a config
problem, and no `OLLAMA_ORIGINS` setting fixes it.** Verified directly, not assumed:

- Chrome's **Private Network Access (PNA)** policy blocks a page loaded from a public
  origin (any real HTTPS domain) from reaching a private/loopback address like
  `127.0.0.1` at all, *before* the target server or CORS is even consulted. The browser
  requires the target to answer the preflight with `Access-Control-Allow-Private-Network:
  true`.
- Ollama's server does not send that header — confirmed by reading
  [`server/routes.go`](https://github.com/ollama/ollama/blob/main/server/routes.go)'s CORS
  middleware directly. There is no Ollama setting that adds it.
- Reproduced live: loading a real hosted page and pointing it at a real local server gives
  `...has been blocked by CORS policy: Permission was denied for this request to access the
  \`loopback\` address space` — a PNA block, distinguishable from an ordinary CORS failure
  (`No 'Access-Control-Allow-Origin' header is present`, which is what the *same* request
  gets instead when the calling page itself is served from `localhost`).

**Consequence:** the Ollama tier only works when the host app itself is served locally
(`localhost`/LAN), where the request is loopback-to-loopback and PNA does not apply —
`OLLAMA_ORIGINS` is then the correct and sufficient fix, same as it always was. A hosted
public deployment of an app using this library should present the WebGPU or BYOK tier as
the real options and either hide the Ollama tier or clearly label it "local dev only."

`detectOllama()` now carries a heuristic `isLikelyPNA` field on its result: `true` means
the calling page is non-local, the Ollama target is a loopback address, and the failure
was a network-level `TypeError` — the signature a PNA block produces. The honest caveat:
from here a PNA block and "Ollama simply not running" are indistinguishable — both look
identical to this code — so the field flags the situation, it does not prove a block.
HTTP-status errors and request timeouts are never flagged (they carry no `TypeError`
cause).

## Consumers

- `raajkumars/sundai-hack138-boston311-mcp` (Sundai Hack 138 project 2)
- `raajkumars/sundai-hackathon-2026-08-30` (Sundai Hack 138 project 1)

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for a history of changes and upcoming releases.

## Integration Guide

See [docs/integration-guide.md](docs/integration-guide.md) for integrating jsai into local-first PWAs (service worker interaction, offline mode, cache management, PNA limitations in production, and debugging).
