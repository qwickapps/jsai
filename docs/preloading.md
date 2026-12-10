# Model Preloading and Cache Inspection

## Overview

The preload functions (`preloadModel`, `isModelCached`, `clearModelCache`) in `backend-selector.js` enable host apps to load model pipelines in the background during app startup, show progress to users, and inspect/clear browser cache storage. These functions decouple model loading from chat initialization, improving perceived performance and enabling graceful degradation when models are unavailable.

## App-Start Pattern

The recommended integration pattern for WebGPU-first apps (like Bonsai):

```javascript
import { isModelCached, preloadModel } from './backend-selector.js'

async function initializeApp() {
  const modelId = 'onnx-community/SmolLM2-135M-Instruct-ONNX'
  
  // Step 1: Check if model is already cached
  if (await isModelCached(modelId)) {
    enableChatInput() // Model ready immediately
    return
  }
  
  // Step 2: Preload in background with progress feedback
  showLoadingIndicator(true)
  await preloadModel(modelId, {
    dtype: 'q4',
    device: 'webgpu',
    progress_callback: (progress) => {
      // Shape: { data: { status: 'progress', loaded: number, total: number } }
      const { loaded, total } = progress.data
      updateProgressBar(loaded / total)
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
- **Graceful reuse**: Cached models skip the download entirely on subsequent visits

## Cache Storage Honesty Note

`isModelCached()` and `clearModelCache()` operate on **Cache Storage** (`caches.open('transformers-cache')`), which is the only cache jsai can enumerate via the browser's Cache API.

**Real limitation**: transformers.js's internal HTTP cache (the fetch cache it uses internally) is **NOT visible** through this API. The issue sketch implied otherwise — this is a real limitation we cannot work around from jsai's side. What we can inspect and clear is:

- Cache entries jsai or the host app explicitly wrote to `transformers-cache`
- Any cache keys whose URL includes the model identifier (e.g., `'https://cdn.example.com/onnx-community/SmolLM2-135M-Instruct-ONNX/model.onnx'`)

**What this means for you**:

- `isModelCached(modelId)` returns `true` only if a cache key with that model ID exists in `transformers-cache`
- `clearModelCache(modelId)` deletes only those keys; it does **not** touch transformers.js's internal cache
- In Node.js (where `globalThis.caches` is undefined), both functions return `false`/`0` gracefully — they never throw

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
  return Promise.resolve({ pipeline: async () => ({}) })
}
await preloadModel(modelId, { loadPipeline: stubLoader })
```

**Why injectable?**

- Tests can verify argument passing without downloading 135MB of model weights
- The stub records exactly what the production code would pass to transformers.js
- Validation happens FIRST — if validation fails (unknown model, unsupported dtype), `loadPipeline` is called **zero times**

## Why No Timeout in v1

`preloadModel()` does **not** implement a timeout in v1. Here's why:

**Pipeline build is not abortable mid-download**: transformers.js does not expose an abort mechanism for the download phase itself. Once a pipeline starts downloading model weights, there is no way to cancel it from outside.

**A watchdog would only mask progress**: If we added a 30-second timeout, the download would continue in the background even after the promise rejected. Users would see a timeout error but the browser would still be downloading — a confusing, unfixable state.

**Progress callback is the contract**: The `progress_callback` shape (`{ data: { status: 'progress', loaded, total } }`) is passed through to the pipeline builder. Host apps should use this to show progress, not to trigger timeouts.

**What we might add later**: If transformers.js exposes a cancellation API, or if we vendor a custom bundle with abort support, we could add a watchdog. Until then, the honest choice is no timeout.

## Bonsai Wiring

Bonsai (the reference host app) should integrate preloading as follows:

1. **App initialization** (`app.js` or equivalent):
   ```javascript
   const cached = await isModelCached('onnx-community/SmolLM2-135M-Instruct-ONNX')
   if (!cached) {
     await preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', {
       progress_callback: (p) => updateBonsaiProgressBar(p),
     })
   }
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
- **progress_callback**: Function receiving `{ data: { status, loaded, total } }`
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

### `clearModelCache(modelId = null)`

```javascript
export async function clearModelCache(modelId = null) {
  if (!globalThis.caches) return 0
  // ...
  return deleted
}
```

- **modelId**: String identifier to clear, or `null` for all keys
- **Returns**: Count of deleted keys

## Validation-First Guarantee

All three functions validate before doing any work:

- `preloadModel()` calls `validateModel(modelId, dtype, 'text-generation')` **first**
- If validation throws (unknown model, unsupported dtype, task mismatch), the loader is **never called**
- This fail-fast behavior prevents wasting bandwidth on invalid model requests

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

All cache tests fake `globalThis.caches` with `{ open, keys, delete }` and restore in `finally` blocks, following the existing test idiom.

## Future Work

- **Configurable cache name**: If multi-tenant support is needed, add a `cacheName` option to `configure()`
- **Abort support**: If transformers.js exposes a cancellation API, add a watchdog timer
- **Cache size limits**: Add LRU eviction or max-size constraints to `transformers-cache`
- **Progress persistence**: Save progress state across page reloads (via localStorage or IndexedDB)

For now, the v1 implementation is intentionally minimal and honest about its limitations.
