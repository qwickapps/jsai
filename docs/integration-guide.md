# Integrating jsai into a local-first PWA

## Overview

jsai (`@qwickapps/jsai`) is an in-browser AI backend resolver: your app writes its inference logic once against one `chat(tier, ...)` interface, and jsai resolves which backend actually runs it — in-browser WebGPU, a local Ollama install, or a user-supplied API key (BYOK, Groq/OpenRouter) — whichever is available, in that order.

The pieces documented here live in three modules:

| Module | Import style | What it provides |
| --- | --- | --- |
| `backend-selector.js` | `import * as backend from './backend-selector.js'` | configure, detection, tier picking, `chat`/`chatWithFallback`/`chatByokStream`, model registry, preloading, ONNX error mapping |
| `ollama-client.js` | separate import — NOT re-exported by backend-selector.js | direct Ollama streaming (`chatOllamaStream`), model listing, `preloadOllamaModel` |
| `events.js` | separate import — NOT re-exported by backend-selector.js | the `events` emitter singleton, `setDebugMode`/`getDebugMode` |

Samples below use relative `'./backend-selector.js'`-style imports matching the README's existing style. When consuming from a CDN instead, use the jsDelivr GitHub-CDN URL pattern from the README (`https://cdn.jsdelivr.net/gh/qwickapps/jsai@main/backend-selector.js`) and adjust the relative paths accordingly.

```js
import * as backend from './backend-selector.js'
import { chatOllamaStream } from './ollama-client.js'
import { events, setDebugMode } from './events.js'
```

There is no server-credentialed tier by design: a public static page cannot hold a server API key without exposing it to every visitor. BYO keys never leave the browser except to the provider they're for. See the README's "Design principles" section for the full rationale.

## Service Worker Interaction

A service worker sits between your app and everything jsai fetches, so it must not intercept the following request classes:

1. **Ollama traffic to the loopback target** (default `http://127.0.0.1:11434`, exported as `DEFAULT_OLLAMA_URL` from `ollama-client.js`). Route these to the network — a cached response to `/api/chat` would return stale generations, and `/api/tags` would mask detection failures. A passthrough rule:

```js
// service worker: never intercept Ollama traffic
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return // network default
  // ... your app-shell caching logic only
})
```

2. **The vendored transformers.js bundle** (`./vendor/transformers.min.js`, configurable via `configure({ transformersUrl })`). jsai resolves this URL against the *host page's* URL, and dynamically imports it at first use. Serving it from the service worker's cache is fine (and recommended for offline speed) as long as the cached response is fresh — a stale bundle missing `InterruptableStoppingCriteria` will fail loudly with "vendored transformers bundle does not export InterruptableStoppingCriteria".

3. **Model weight files** served from your origin under `./models/` (configurable via `configure({ modelPath })`). jsai sets `env.allowRemoteModels = false` and `env.allowLocalModels = true`, so model files are always same-origin fetches your service worker can cache — see the next section.

4. **BYOK provider endpoints** (Groq/OpenRouter, see `BYOK_PROVIDERS`). These are live POSTs to `/chat/completions`; do not cache them.

## Offline Mode

There is **no exported `isLocalhost` helper** — the hostname check is a private function inside `backend-selector.js`. If your app needs to know whether the page itself is served locally (e.g. to decide whether to offer the Ollama tier in its UI), use the inline pattern:

```js
const pageIsLocal = ['localhost', '127.0.0.1', '::1'].includes(location.hostname) || location.hostname.endsWith('.localhost')
```

This is a heuristic for the *page's* origin, not a capability check. jsai's own detection is the authoritative path:

```js
const detection = await backend.detectBackends()          // { webgpu, ollama }, each { available, reason }
const settings = backend.loadSettings()                    // localStorage tier choice + BYO key
const tier = backend.pickTier(detection, settings)         // 'webgpu' | 'ollama' | 'byok' | null
```

Note that `pickTier` never auto-picks `byok` — BYOK requires the user to have entered a key first. Detection is cheap and safe to run on every page load (availability, not capability); capability detection (real generations) must never be probed at runtime — see `docs/availability-vs-capability.md` via the README.

For a truly offline-capable WebGPU experience, cache the model files from `./models/` via your service worker and run the app-shell + assets fully offline. The `ollama` tier offline depends on Ollama running locally (it is a separate local server, not something jsai caches). The `webgpu` tier needs no network once models are cached by the service worker or by `preloadModel` (next section).

## Cache Management

Mirror the pattern documented in `docs/preloading.md`: check, preload with progress, inspect, and clear. All three operate on **Cache Storage** (`transformers-cache`), which is the Cache Storage bucket that transformers.js's browser build creates and fills for model assets. These helpers can inspect and delete those entries; they do not touch HTTP caching, filesystem or custom caches, or pipelines already loaded in memory.

```js
import { isModelCached, preloadModel, clearModelCache } from './backend-selector.js'

// isModelCached returns true if ANY cache entry for the model exists
// (a hint that files may be cached, NOT a readiness guarantee).
// Always await preloadModel before enabling chat — cached files do not
// guarantee the pipeline is built and ready.
const cached = await isModelCached('onnx-community/SmolLM2-135M-Instruct-ONNX')
await preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', {
  dtype: 'q4',
  device: 'webgpu',
  progress_callback: (progress) => {
    // Flat event object from transformers.js:
    // status is 'initiate', 'download', 'progress', 'done', or 'ready'
    // loaded, total, progress appear on 'progress' events
    if (progress.status === 'progress' && progress.total > 0) {
      updateProgressBar(progress.loaded / progress.total)
    }
  },
})
enableChatInput()
```

- `preloadModel(modelId, { dtype, device, progress_callback })` — validates first (unknown model/dtype throws before any loader work), then loads the pipeline. No timeout in v1: pipeline build is not abortable mid-download, and a watchdog would only mask progress.
- `isModelCached(modelId)` — returns `true` if any cache key contains that model ID — a hint that files may be cached, not a readiness guarantee; returns `false` gracefully where Cache Storage is unavailable (Node).
- `clearModelCache(modelId)` — with a non-empty string `modelId`, deletes only keys that include it; with `null` or no argument, deletes all keys; an explicit `undefined`, empty string, or non-string throws `TypeError`; returns the count of keys actually deleted; never throws on a missing cache.

A "Clear model cache" settings button is the natural host-app use:

```js
await clearModelCache() // deletes all keys in transformers-cache
```

## PNA Limitations in Production

Chrome's **Private Network Access (PNA)** policy blocks a page loaded from a public origin (any real HTTPS domain) from reaching a private/loopback address like `127.0.0.1` — *before* the target server or CORS is even consulted. Ollama's server does not send the required `Access-Control-Allow-Private-Network: true` preflight header, and no `OLLAMA_ORIGINS` setting fixes this. **If your app is served from anywhere other than localhost/a private-network address, `detectOllama()` will always fail against a loopback target.** The README's ["Known limitation" section](../README.md) is the canonical source for this behavior — read it before designing your production UX.

What `detectOllama()` gives you programmatically: its result carries a heuristic `isLikelyPNA` boolean field. It is `true` only when the calling page is non-local, the Ollama target is a loopback address, and the failure was a network-level `TypeError` — the signature a PNA block produces. HTTP-status errors and request timeouts never set it (they carry no `TypeError` cause). The honest caveat: from here a PNA block and "Ollama simply not running" are indistinguishable from this signal alone — the field flags the situation, it does not prove a block.

Production guidance (same as the README's consequence): present the WebGPU or BYOK tier as the real options on hosted deployments, and either hide the Ollama tier or clearly label it "local dev only."

```js
const result = await backend.detectOllama()
if (!result.available && result.isLikelyPNA) {
  showLocalDevOnlyBanner() // page is hosted; loopback Ollama can't be reached (heuristic, see README)
}
```

## Debugging

Debugging hooks live in `events.js` — import them separately (they are not re-exported by `backend-selector.js`):

```js
import { events, setDebugMode } from './events.js'

setDebugMode(true) // also logs '[jsai] Debug mode enabled'; every emitted event is then also captured to the console as '[jsai] <event>: <data>'

events.on('backend:detection-started', () => {
  console.log('detection started')
})
```

Useful events for tracing a failing page: `backend:detection-started`, `backend:detected` (payload `{ webgpu, ollama }` summaries), `tier:selected` (`{ tier }`), `inference:started` (`{ tier, messageCount }` — never user message content, by design), `inference:completed` (`{ durationMs, tokenCount }`), `backend:failed` (`{ tier, error }`), `backend:fallback` (`{ reason, fromTier, toTier }`), `model:loading` / `model:loaded` (`{ modelId, dtype, device, actualDevice? }`), `inference:token` (`{ token }`). A throwing listener can never break the library — each listener call is isolated. `getDebugMode()` returns the current flag.

When something fails hard, ONNX/pipeline errors are mapped to human advice via `formatOnnxError(err, modelId, dtype)` and the frozen `ONNX_ERROR_CODES` registry:

```js
import { formatOnnxError, ONNX_ERROR_CODES } from './backend-selector.js'

try {
  await backend.chat('webgpu', { messages: [{ role: 'user', content: 'hello' }] })
} catch (err) {
  // ONNX_ERROR_CODES entries are numeric codes -> advice strings
  // e.g. 337749000: 'Model too large for WASM heap. Try q4 quantization or a smaller model.'
  const advice = formatOnnxError(err, 'onnx-community/SmolLM2-135M-Instruct-ONNX', 'q4')
  console.error(advice)
}
```

`formatOnnxError` accepts the error, a numeric ONNX code, a numeric string, an `Error` whose message is a bare code (e.g. `new Error('3')`), or a string containing a labelled short code (e.g. `"ONNX Runtime error 3"`); unrecognized codes fall back to a `Model <id> failed to initialize (<dtype>): <message>` string. `validateModel(modelId, dtype = 'q4', task = 'text-generation')` fails fast on typos/unsupported configurations before any pipeline call.

## Bonsai-Specific Notes

Bonsai is the reference host app. Three integration notes specific to it:

**1. Deterministic mock fallback via `chatWithFallback`'s third argument.** When every built-in tier fails (WebGPU error, Ollama unreachable, no BYO key), `chatWithFallback(tier, args, fallbackFn)` calls your `fallbackFn` with `args` and returns its result as-is:

```js
const result = await backend.chatWithFallback(tier, {
  messages: [{ role: 'user', content: 'hello' }],
}, (args) => ({
  content: 'deterministic-mock response', // no inference; used when all built-in tiers are exhausted
}))
```

A successful built-in fallback carries `_fallbackFrom: tier`. Failures continue through all remaining eligible tiers; exhaustion without a host fallback rethrows the primary error, with `_fallbackError` attached only when a built-in fallback (Ollama or BYOK) was attempted and failed. A host `fallbackFn` returns its result or propagates its own error.

**2. Model picker via `getModelCatalog()`.** The catalog exposes the `KNOWN_MODELS` registry for UI display — each entry `{ id, size, sizeBytes, dtype, task, speed, quality, recommended }`, with exactly one `recommended: true` entry (also available as `detectRecommendedModel()`):

```js
const catalog = await backend.getModelCatalog()
renderModelPicker(catalog) // user's choice flows into args.model for chat/chatWithFallback
```

**3. A 30-second timeout budget for slow BYOK responses.** `chat`/`chatWithFallback` args accept `timeoutMs` (default 60000), and the streaming paths additionally accept `stallTimeoutMs` (default 60000 — an *inactivity* timeout that resets on every token, not a wall-clock budget):

```js
const result = await backend.chatByokStream({
  messages: [{ role: 'user', content: 'hello' }],
  byok: { provider: 'groq', apiKey: '***' },
  timeoutMs: 30000, // overall budget for the request
  stallTimeoutMs: 30000, // kill a stream that produces no tokens for 30s
  onToken: (token) => appendToChat(token),
})

// Same 30s budget on the non-streaming path:
const reply = await backend.chat(tier, {
  messages: [{ role: 'user', content: 'hello' }],
  timeoutMs: 30000,
})
```

For direct Ollama streaming outside the tier cascade, `chatOllamaStream(baseUrl, request, fetchImpl = fetch)` from `ollama-client.js` takes the same request shape (`{ model, messages, options, onToken, stallTimeoutMs, ... }`); `listOllamaModels`, `preloadOllamaModel`, `ollamaModelLabel`, and the `OllamaClientError` class round out the separate `ollama-client.js` import.

---

Every export name used in this guide is asserted by `scripts/check-integration-guide-exports.mjs` against the real modules — run `node scripts/check-integration-guide-exports.mjs` after upgrading jsai to confirm the documented surface still exists.