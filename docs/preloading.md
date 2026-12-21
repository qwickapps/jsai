# Model Preloading and Cache Inspection

## Overview

The preload functions (`preloadModel`, `isModelCached`, `clearModelCache`) in `backend-selector.js` enable host apps to load model pipelines in the background during app startup, show progress to users, and inspect/clear browser cache storage. These functions decouple model loading from chat initialization, improving perceived performance and enabling graceful degradation when models are unavailable.

## App-Start Pattern

The recommended integration pattern for WebGPU-first apps (like Bonsai):

```javascript
import { isModelCached, preloadModel } from './backend-selector.js'

async function initializeApp() {
  const modelId = 'onnx-community/SmolLM2-135M-Instruct-ONNX'
  
  // Step 1: Check if model files are cached (hint, not readiness guarantee)
  // A cached config.json alone does not mean the model is ready — weights may
  // still be downloading or absent. Always await preloadModel before enabling chat.
  const hasCached = await isModelCached(modelId)
  if (hasCached) {
    // Files may be cached, but still preload to confirm the model is ready
    await preloadModel(modelId, {
      dtype: 'q4',
      device: 'webgpu',
      progress_callback: (progress) => {
        // Flat event from transformers.js: status is 'initiate', 'download',
        // 'progress', 'done', or 'ready'; loaded/total/progress appear on 'progress'
        if (progress.status === 'progress' && progress.total > 0) {
          updateProgressBar(progress.loaded / progress.total)
        }
      },
    })
    enableChatInput()
    return
  }
  
  // Step 2: Preload in background with progress feedback
  showLoadingIndicator(true)
  await preloadModel(modelId, {
    dtype: 'q4',
    device: 'webgpu',
    progress_callback: (progress) => {
      if (progress.status === 'progress' && progress.total > 0) {
        updateProgressBar(progress.loaded / progress.total)
      }
    },
  })
  
  // Step 3: Enable chat once preload completes
  showLoadingIndicator(false)
  enableChatInput()
}
```

**Why this pattern?**

- **Non-blocking startup**: The app UI loads instantly; model download happens in the background
- **Progress visibility**: Users see download progress, not a blank screen
- **Graceful reuse**: Cached models skip the network download on subsequent visits, but `preloadModel` still runs to confirm the pipeline is built and ready

## Cache Storage and transformers.js

`isModelCached()` and `clearModelCache()` operate on **Cache Storage** (`caches.open('transformers-cache')`). Transformers.js's browser build itself opens and fills the `transformers-cache` Cache Storage bucket for model assets, so these helpers can inspect and delete those entries.

What these helpers do NOT touch:

- The HTTP cache (browser HTTP caching is separate from Cache Storage)
- Filesystem caches or custom caches created outside `transformers-cache`
- Pipelines already loaded in memory (a loaded model remains usable after clearing the cache)

**What this means for you**:

- `isModelCached(modelId)` returns `true` if ANY cache entry with a matching URL exists in `transformers-cache` — this is a hint, not a readiness guarantee. A partial download (e.g. only `config.json`) will still return `true`.
- `clearModelCache(modelId)` deletes only those matching keys from `transformers-cache`
- In Node.js (where `globalThis.caches` is undefined), `isModelCached` returns `false` and `clearModelCache` returns `0` for valid input; `clearModelCache` still throws a `TypeError` for an explicit `undefined`, an empty string, or a non-string ID

## loadPipeline Test Seam

`preloadModel()` accepts an injectable `loadPipeline` function for testing, following the same pattern as `fetchImpl` injection elsewhere in the codebase:

```javascript
// Production code (default loader):
await preloadModel(modelId) // dynamically imports transformers.js, calls pipeline()

// Test code (injected stub):
const stubLoader = (modelId, opts) => {
  // Record call args for assertion
  assert.equal(modelId, 'onnx-community/SmolLM2-135M-Instruct-ONNX')
  assert.equal(opts.dtype, 'q4')
  return Promise.resolve()
}
await preloadModel(modelId, { loadPipeline: stubLoader })
// The injected loader's return value is not retained; pipeline reuse and disposal apply only to the default loader.
```

**Why injectable?**

- Tests can verify argument passing without downloading 135MB of model weights
- The stub records exactly what the production code would pass to transformers.js
- Validation happens FIRST — if validation fails (unknown model, unsupported dtype), `loadPipeline` is called **zero times**

## Preload-to-Chat Pipeline Reuse

When `preloadModel` uses the default loader (no `loadPipeline` seam), it retains the built pipeline so that the first `chat('webgpu', ...)` call can reuse it instead of building a second pipeline. This avoids duplicating model initialization and wasting inference resources.

Reuse happens when the preloaded model ID, dtype, and local model path all match what the chat would use, **and the chat has not already loaded a pipeline**. `loadWebgpuGenerator` returns its existing generator immediately once one is held, so a preloaded pipeline can never be adopted after chat is live — a `preloadModel` call in that situation builds the pipeline, disposes it right away via `generator.dispose()`, and returns `true` rather than keeping a reference that could never be used. Conversely, if a `preloadModel` is still running when `chat` starts, chat awaits the in-flight preload and adopts the pipeline it finishes building (matching model/dtype/path), so the model is built at most once.

When a preloaded pipeline is replaced (e.g. a second `preloadModel` with different options), the previous pipeline is disposed via `generator.dispose()` if available.

## Why No Timeout in v1

`preloadModel()` does **not** implement a timeout in v1. Here's why:

**Pipeline build is not abortable mid-download**: transformers.js does not expose an abort mechanism for the download phase itself. Once a pipeline starts downloading model weights, there is no way to cancel it from outside.

**A watchdog would only mask progress**: If we added a 30-second timeout, the download would continue in the background even after the promise rejected. Users would see a timeout error but the browser would still be downloading — a confusing, unfixable state.

**Progress callback is the contract**: The `progress_callback` receives flat event objects from transformers.js (`status` is `'initiate'`, `'download'`, `'progress'`, `'done'`, or `'ready'`; `loaded`, `total`, and `progress` appear on `'progress'` events). Host apps should use this to show progress, not to trigger timeouts.

**What we might add later**: If transformers.js exposes a cancellation API, or if we vendor a custom bundle with abort support, we could add a watchdog. Until then, the honest choice is no timeout.

## Bonsai Wiring

Bonsai (the reference host app) should integrate preloading as follows:

1. **App initialization** (`app.js` or equivalent):
   ```javascript
   // isModelCached is a hint — always await preloadModel before enabling chat
   const cached = await isModelCached('onnx-community/SmolLM2-135M-Instruct-ONNX')
   await preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', {
     progress_callback: (p) => {
       if (p.status === 'progress' && p.total > 0) {
         updateBonsaiProgressBar(p.loaded / p.total)
       }
     },
   })
   enableChat()
   ```

2. **Fallback strategy**: If `preloadModel` throws (validation error, network failure), Bonsai should:
   - Show an error message ("Model download failed")
   - Offer a retry button
   - Optionally fall back to Ollama or BYOK if configured

3. **Cache management**: Bonsai can expose a "Clear model cache" button in settings:
   ```javascript
   await clearModelCache() // deletes all keys in transformers-cache
   ```

## Cache Name Constant

The cache name is a module-level constant:

```javascript
const TRANSFORMERS_CACHE_NAME = 'transformers-cache'
```

This is **not configurable in v1**. All cache operations (`isModelCached`, `clearModelCache`) use this fixed name. If the host app needs multiple cache namespaces (e.g., for multi-tenant apps), it should wrap these functions with its own namespacing logic.

**Why not configurable?**

- v1 is a single-app library; multiple cache namespaces would complicate the API
- Host apps can always wrap `caches.open()` themselves if they need custom names
- Changing this later would break cached models (keys would be under the wrong cache name)

## Function Signatures

### `preloadModel(modelId, opts = {})`

```javascript
export async function preloadModel(modelId, opts = {}) {
  const { dtype = 'q4', device, progress_callback, loadPipeline } = opts
  // ...
  return true
}
```

- **modelId**: String identifier from `KNOWN_MODELS` (e.g., `'onnx-community/SmolLM2-135M-Instruct-ONNX'`)
- **dtype**: Quantization dtype (default `'q4'`)
- **device**: Device preference (defaults to `'webgpu'`)
- **progress_callback**: Function receiving a flat event object (`status`, `loaded`, `total`, `progress`) from transformers.js
- **loadPipeline**: Injectable test seam (omit in production)
- **Returns**: `true` on success, throws on validation or load error

### `isModelCached(modelId)`

```javascript
export async function isModelCached(modelId) {
  if (!globalThis.caches) return false
  // ...
}
```

- **modelId**: String identifier to check
- **Returns**: `true` if any cache key includes `modelId`, `false` otherwise

### `clearModelCache(...args)`

```javascript
export async function clearModelCache(...args) {
  // Only a truly absent argument means "clear everything".
  const modelId = args.length === 0 ? null : args[0]
  if (modelId !== null && (typeof modelId !== 'string' || modelId === '')) {
    throw new TypeError('clearModelCache: modelId must be a non-empty string or null')
  }
  if (!globalThis.caches) return 0
  // ...
  return deleted
}
```

- **modelId**: String identifier to clear; `null` or no argument clears all keys. An explicit `undefined`, an empty string, or any non-string throws a `TypeError` (a default parameter would turn `clearModelCache(maybeUnset)` into a destructive clear-all).
- **Returns**: Count of deleted keys

## Validation

- `preloadModel()` validates against `KNOWN_MODELS` via `validateModel(modelId, dtype, 'text-generation')` before loading
- If validation throws (unknown model, unsupported dtype, task mismatch), the loader is **never called**
- `clearModelCache()` clears all entries only for `null` or when called with no argument; `undefined`, empty-string, and non-string IDs throw a `TypeError` before the cache is opened

Example:

```javascript
try {
  await preloadModel('unknown/model', { loadPipeline: stubLoader })
} catch (err) {
  assert.match(err.message, /Unknown model/)
  assert.equal(stubCalls.length, 0) // stubLoader never called
}
```

## Testing Strategy

The test suite (see `tests/backend-selector.test.js`) covers:

1. **Validation-first**: Unknown model throws before loader is called
2. **Success path**: Valid model calls loader with correct args, returns `true`
3. **Cache hit**: Fake cache with matching key returns `true`
4. **Cache miss**: Fake cache with non-matching key returns `false`
5. **Graceful degradation**: No `globalThis.caches` (Node) returns `false`/`0`
6. **Selective clear**: Deleting one model leaves others intact
7. **Clear all**: `clearModelCache()` deletes every key
8. **Error-free**: Never throws on missing cache

### Default-loader and integration tests (added per REVIEW-46 defect 8)

These exercise the dynamic-import branch through the configured transformer fixture (`tests/fixtures/fake-transformers.mjs`), verifying environment settings, actual pipeline invocation, progress delivery, failure propagation, and chat reuse:

9. **Default loader with non-default `modelPath`**: `preloadModel` sets `env.allowRemoteModels: false`, `env.allowLocalModels: true`, and resolves `localModelPath` to the configured path (test at `tests/backend-selector.test.js:1242`)
10. **Partial cache (config.json only)**: `isModelCached` returns `true` but `preloadModel` still builds the pipeline — cached config does not imply readiness
11. **Preload then chat reuse**: `preloadModel` followed by `chat('webgpu', ...)` reuses the preloaded pipeline; the fixture's `calls.length` stays at 1 (test at `:1284`)
12. **Repeated or concurrent preload**: Two concurrent `preloadModel` calls for the same model/dtype/device build one pipeline (`calls.length === 1`)
13. **Replaced pipeline disposal**: A second `preloadModel` with different options disposes the first pipeline (`disposed.length === 1`)
14. **Loader failure propagation**: When the fixture is configured to fail, `preloadModel` rejects with the loader error (test at `:1560`)
15. **Documented flat progress handler**: The handler shape documented above receives events and computes `loaded/total` correctly — e.g. `ratio === 0.5` for `loaded: 50, total: 100` (test at `:2399`)
16. **Invalid `clearModelCache` input**: `clearModelCache('')`, `clearModelCache(undefined)`, and `clearModelCache(42)` all reject with `TypeError` and preserve every cache entry
17. **`cache.delete` returning false**: When the Cache API's `delete` resolves `false`, `clearModelCache` returns `0` (not the requested count)

### Verify.sh runtime checks

18. **Section 10 steps (f2), (f3) and (i)**: Runtime cache and pipeline checks in `scripts/verify.sh`:
    - (f2) Clear-all with several entries returns the correct count and leaves the store empty
    - (f3) `clearModelCache('model-id')` with a fake cache where `delete` always returns `false` gives a count of `0`
    - (i) Preload via the default loader, then chat with a custom `modelPath` — exercises the full dynamic-import path

All cache tests fake `globalThis.caches` with `{ open, keys, delete }` and restore in `finally` blocks, following the existing test idiom.

## Future Work

- **Configurable cache name**: If multi-tenant support is needed, add a `cacheName` option to `configure()`
- **Abort support**: If transformers.js exposes a cancellation API, add a watchdog timer
- **Cache size limits**: Add LRU eviction or max-size constraints to `transformers-cache`
- **Progress persistence**: Save progress state across page reloads (via localStorage or IndexedDB)

For now, the v1 implementation is intentionally minimal and honest about its limitations.
