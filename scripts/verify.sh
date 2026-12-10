#!/bin/bash
set -euo pipefail

# Standalone verification script for UNIT 2+3 (verify sections through 10):
# 1. BYOK hang -> abort -> 'timed out' rejection under 500ms watchdog
# 2. Ollama timeoutMs=1234 forwarded to scheduled setTimeout delay
# 3. validateModel export and callable check
# 4. Fails fast on invalid model (ONNX Runtime error, no hang)
# 5. Fallback chain tries next model and succeeds
# 6. ONNX error mapping: raw 337749000 code replaced with human advice in chain-exhausted message
# 7. chatWithFallback fallbackFn: all backends fail -> fallbackFn result returned
# 8. Streaming via stubs: ollama NDJSON + BYOK SSE through chat() with onToken
# 9. Model catalog helpers runtime proof: getModelCatalog/detectRecommendedModel/compareModels
# 10. Preloading and cache inspection runtime proof: preloadModel/isModelCached/clearModelCache

cd "$(dirname "$0")/.."

echo "Section 1-2: BYOK hang->abort and Ollama timeoutMs..."

node --input-type=module -e "
// Setup fake browser globals matching test file pattern
const repoRoot = new URL('./', import.meta.url).href

globalThis.window = { location: { href: repoRoot } }
Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
globalThis.localStorage = (() => {
  const s = {}
  return {
    getItem: (k) => (k in s ? s[k] : null),
    setItem: (k, v) => { s[k] = String(v) },
    removeItem: (k) => { delete s[k] },
  }
})()

import('./backend-selector.js').then(async (backend) => {
  try {
    // TEST 1: BYOK hang -> abort -> 'timed out' rejection
    const origFetch1 = globalThis.fetch
    globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const e = new Error('aborted')
        e.name = 'AbortError'
        reject(e)
      })
    })

    const byokPromise = backend.chat('byok', {
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 50,
      byok: { provider: 'groq', apiKey: 'k' }
    })

    const watchdog = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Watchdog timeout: BYOK did not reject in time')), 500)
    })

    try {
      await Promise.race([byokPromise, watchdog])
      console.error('FAIL: BYOK test did not reject')
      process.exit(1)
    } catch (err) {
      if (!err.message || !err.message.includes('timed out')) {
        console.error('FAIL: BYOK rejection did not contain timed out:', err.message)
        process.exit(1)
      }
    }

    globalThis.fetch = origFetch1

    // TEST 2: Ollama timeoutMs=1234 forwarded to setTimeout delay
    const origFetch2 = globalThis.fetch
    const origSetTimeout = globalThis.setTimeout
    const delays = []

    globalThis.setTimeout = (fn, d) => {
      delays.push(d)
      return origSetTimeout(fn, d)
    }

    globalThis.fetch = (url, init) => {
      // Return a fake successful ollama response
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          message: { content: 'ollama reply' },
          model: 'm',
          prompt_eval_count: 10,
          eval_count: 20,
        }),
        text: () => Promise.resolve(''),
      })
    }

    await backend.chat('ollama', {
      messages: [{ role: 'user', content: 'hi' }],
      model: 'm',
      timeoutMs: 1234
    })

    globalThis.setTimeout = origSetTimeout
    globalThis.fetch = origFetch2

    if (!delays.includes(1234)) {
      console.error('FAIL: Expected 1234 among scheduled delays, got:', JSON.stringify(delays))
      process.exit(1)
    }

    process.exit(0)

  } catch (err) {
    console.error('FAIL:', err.message)
    process.exit(1)
  }
}).catch((err) => {
  console.error('FAIL during import:', err.message)
  process.exit(1)
})
"

echo "Section 3: validateModel export check..."

node --input-type=module -e "
const repoRoot = new URL('./', import.meta.url).href
globalThis.window = { location: { href: repoRoot } }
Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
globalThis.localStorage = (() => {
  const s = {}
  return {
    getItem: (k) => (k in s ? s[k] : null),
    setItem: (k, v) => { s[k] = String(v) },
    removeItem: (k) => { delete s[k] },
  }
})()

const backend = await import('./backend-selector.js?verify-3')

if (typeof backend.validateModel !== 'function') {
  console.error('FAIL: validateModel is not a function')
  process.exit(1)
}

// Call with SmolLM2 default + 'q4' + 'text-generation', assert returns true
const result = backend.validateModel('onnx-community/SmolLM2-135M-Instruct-ONNX', 'q4', 'text-generation')
if (result !== true) {
  console.error('FAIL: validateModel did not return true for valid config, got:', result)
  process.exit(1)
}

console.log('Section 3 OK')
process.exit(0)
"

echo "Section 4: fails fast on invalid model..."

node --input-type=module -e "
const repoRoot = new URL('./', import.meta.url).href
globalThis.window = { location: { href: repoRoot } }
Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
globalThis.localStorage = (() => {
  const s = {}
  return {
    getItem: (k) => (k in s ? s[k] : null),
    setItem: (k, v) => { s[k] = String(v) },
    removeItem: (k) => { delete s[k] },
  }
})()

// Set failing model BEFORE importing so pipeline() sees it
globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }

// Fresh import with cache-busting query string
const backend = await import('./backend-selector.js?verify-4')
backend.configure({ transformersUrl: './tests/fixtures/fake-transformers.mjs' })

// Watchdog to prove no hang -- generous 2000ms for module import + pipeline simulation
const watchdog = new Promise((_, reject) => {
  setTimeout(() => reject(new Error('Watchdog: chat did not reject within 2000ms (possible hang)')), 2000)
})

try {
  const chatPromise = backend.chat('webgpu', { messages: [{ role: 'user', content: 'hi' }] })
  await Promise.race([chatPromise, watchdog])
  console.error('FAIL: chat did not reject')
  process.exit(1)
} catch (err) {
  if (!err.message || !err.message.includes('WASM heap')) {
    console.error('FAIL: Expected WASM heap error, got:', err.message)
    process.exit(1)
  }
  // Clean up fake state
  globalThis.__fakeGen = { mode: 'normal' }
  console.log('Section 4 OK')
  process.exit(0)
}
"

echo "Section 5: fallback chain tries next model..."

node --input-type=module -e "
const repoRoot = new URL('./', import.meta.url).href
globalThis.window = { location: { href: repoRoot } }
Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
globalThis.localStorage = (() => {
  const s = {}
  return {
    getItem: (k) => (k in s ? s[k] : null),
    setItem: (k, v) => { s[k] = String(v) },
    removeItem: (k) => { delete s[k] },
  }
})()

// Set failing models BEFORE importing
globalThis.__fakeGen = { mode: 'normal', failingModels: ['fail'] }

// Fresh import with cache-busting query string
const backend = await import('./backend-selector.js?verify-5')
backend.configure({ transformersUrl: './tests/fixtures/fake-transformers.mjs' })

// Configure fallback chain: primary 'fail' (unknown model), fallback to distilgpt2
backend.configure({
  webgpuModel: 'fail',
  modelFallbacks: ['Xenova/distilgpt2'],
  maxFallbackAttempts: 2,
})

const result = await backend.chat('webgpu', { messages: [{ role: 'user', content: 'hi' }] })

if (!result.device) {
  console.error('FAIL: result.device is missing or falsy')
  process.exit(1)
}

if (result.content !== 'hello world') {
  console.error('FAIL: Expected content hello world, got:', result.content)
  process.exit(1)
}

// Clean up
globalThis.__fakeGen = { mode: 'normal' }
console.log('Section 5 OK')
process.exit(0)
"

echo "Section 6: ONNX error mapping with human-readable advice..."

node --input-type=module -e "
const repoRoot = new URL('./', import.meta.url).href
globalThis.window = { location: { href: repoRoot } }
Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
globalThis.localStorage = (() => {
  const s = {}
  return {
    getItem: (k) => (k in s ? s[k] : null),
    setItem: (k, v) => { s[k] = String(v) },
    removeItem: (k) => { delete s[k] },
  }
})()

// Set failing model with ONNX 337749000 code BEFORE importing
globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }

// Fresh import with cache-busting query string
const backend = await import('./backend-selector.js?verify-6')
backend.configure({ transformersUrl: './tests/fixtures/fake-transformers.mjs' })

// Watchdog to ensure chat rejects within 2000ms
const watchdog = new Promise((_, reject) => {
  setTimeout(() => reject(new Error('Watchdog: chat did not reject within 2000ms')), 2000)
})

try {
  const chatPromise = backend.chat('webgpu', {
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 1000,
    stallTimeoutMs: 1000
  })
  await Promise.race([chatPromise, watchdog])
  console.error('FAIL: chat did not reject')
  process.exit(1)
} catch (err) {
  const msg = err.message || ''
  
  // Assert: contains 'q4 quantization' (proves mapping wired in)
  if (!msg.includes('q4 quantization')) {
    console.error('FAIL: Expected message to include q4 quantization, got:', msg)
    process.exit(1)
  }
  
  // Assert: contains 'WASM heap' (proves full mapped message)
  if (!msg.includes('WASM heap')) {
    console.error('FAIL: Expected message to include WASM heap, got:', msg)
    process.exit(1)
  }
  
  // Assert: contains 'fallback attempt' (proves chain-exhausted wrapper)
  if (!msg.includes('fallback attempt')) {
    console.error('FAIL: Expected message to include fallback attempt, got:', msg)
    process.exit(1)
  }
  
  // Assert: does NOT contain raw '337749000' (proves raw code replaced)
  if (msg.includes('337749000')) {
    console.error('FAIL: Raw ONNX code 337749000 should not appear in message, got:', msg)
    process.exit(1)
  }
  
  // Clean up fake state
  globalThis.__fakeGen = { mode: 'normal' }
  console.log('Section 6 OK')
  process.exit(0)
}
"

echo "Section 7: chatWithFallback with fallbackFn..."

node --input-type=module -e "
const repoRoot = new URL('./', import.meta.url).href
globalThis.window = { location: { href: repoRoot } }
Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
globalThis.localStorage = (() => {
  const s = {}
  return {
    getItem: (k) => (k in s ? s[k] : null),
    setItem: (k, v) => { s[k] = String(v) },
    removeItem: (k) => { delete s[k] },
  }
})()

// Set failing model BEFORE importing
globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }

// Fresh import with cache-busting query string
const backend = await import('./backend-selector.js?verify-7')
backend.configure({ transformersUrl: './tests/fixtures/fake-transformers.mjs' })

// Stub fetch to reject all URLs (Ollama unreachable + BYOK fails)
const origFetch = globalThis.fetch
globalThis.fetch = () => Promise.reject(new TypeError('Failed to fetch'))

// Watchdog to ensure chatWithFallback completes within 2000ms
const watchdog = new Promise((_, reject) => {
  setTimeout(() => reject(new Error('Watchdog: chatWithFallback did not complete within 2000ms')), 2000)
})

try {
  const fallbackPromise = backend.chatWithFallback('webgpu', {
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 1000,
    stallTimeoutMs: 1000
  }, (args) => ({ content: 'deterministic-mock', _source: 'fallbackFn' }))

  const result = await Promise.race([fallbackPromise, watchdog])

  if (result.content !== 'deterministic-mock') {
    console.error('FAIL: Expected content deterministic-mock, got:', result.content)
    process.exit(1)
  }
  if (result._source !== 'fallbackFn') {
    console.error('FAIL: Expected _source fallbackFn, got:', result._source)
    process.exit(1)
  }

  // Clean up
  globalThis.__fakeGen = { mode: 'normal' }
  globalThis.fetch = origFetch
  console.log('Section 7 OK')
  process.exit(0)
} catch (err) {
  globalThis.__fakeGen = { mode: 'normal' }
  globalThis.fetch = origFetch
  console.error('FAIL:', err.message)
  process.exit(1)
}
"

echo "Section 8: Streaming via stubs..."

node --input-type=module -e "
const repoRoot = new URL('./', import.meta.url).href
globalThis.window = { location: { href: repoRoot } }
Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
globalThis.localStorage = (() => { const s = {}; return { getItem: () => null, setItem: () => {}, removeItem: () => {} } })()

const backend = await import('./backend-selector.js?verify-8')

// Ollama streaming stub
let ollamaTokens = []
const ollamaStream = new ReadableStream({
  start(controller) {
    controller.enqueue(new TextEncoder().encode('{\"message\":{\"content\":\"A\"},\"model\":\"m\"}\n'))
    controller.enqueue(new TextEncoder().encode('{\"message\":{\"content\":\"B\"},\"model\":\"m\"}\n'))
    controller.close()
  }
})
globalThis.fetch = (url) => Promise.resolve({ ok: true, body: ollamaStream, text: () => Promise.resolve('') })

const result1 = await backend.chat('ollama', {
  messages: [{ role: 'user', content: 'hi' }],
  model: 'm',
  onToken: (t) => ollamaTokens.push(t)
})

if (result1.content !== 'AB' || ollamaTokens.length !== 2) {
  console.error('FAIL: Ollama streaming', JSON.stringify(result1), ollamaTokens)
  process.exit(1)
}

// BYOK streaming stub
let byokTokens = []
const byokStream = new ReadableStream({
  start(controller) {
    controller.enqueue(new TextEncoder().encode('data: {\"choices\":[{\"delta\":{\"content\":\"X\"}}]}\n'))
    controller.enqueue(new TextEncoder().encode('data: [DONE]\n'))
    controller.close()
  }
})
globalThis.fetch = (url) => Promise.resolve({ ok: true, body: byokStream, text: () => Promise.resolve('') })

const result2 = await backend.chat('byok', {
  messages: [{ role: 'user', content: 'hi' }],
  byok: { provider: 'groq', apiKey: 'test-key' },
  onToken: (t) => byokTokens.push(t)
})

if (result2.content !== 'X' || byokTokens.length !== 1) {
  console.error('FAIL: BYOK streaming', JSON.stringify(result2), byokTokens)
  process.exit(1)
}

console.log('Section 8 OK')
process.exit(0)
"

echo "Section 9: Model catalog helpers runtime proof..."

node --input-type=module -e "
const repoRoot = new URL('./', import.meta.url).href
globalThis.window = { location: { href: repoRoot } }
Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
globalThis.localStorage = (() => { const s = {}; return { getItem: () => null, setItem: () => {}, removeItem: () => {} } })()

const backend = await import('./backend-selector.js?verify-9')

// (a) Test getModelCatalog: array, length>0, required fields, exactly one recommended
const catalog = await backend.getModelCatalog()
if (!Array.isArray(catalog) || catalog.length === 0) {
  console.error('FAIL: getModelCatalog did not return non-empty array')
  process.exit(1)
}
for (const entry of catalog) {
  if (!entry.id || !entry.size || !entry.sizeBytes || !entry.dtype || !entry.task || !entry.speed || !entry.quality || typeof entry.recommended !== 'boolean') {
    console.error('FAIL: catalog entry missing required field:', JSON.stringify(entry))
    process.exit(1)
  }
}
const recommendedCount = catalog.filter(e => e.recommended).length
if (recommendedCount !== 1) {
  console.error('FAIL: Expected exactly 1 recommended, got:', recommendedCount)
  process.exit(1)
}

// (b) Test detectRecommendedModel: returns valid id from catalog, robust to no navigator.gpu
const rec = await backend.detectRecommendedModel()
const catalogIds = catalog.map(e => e.id)
if (!catalogIds.includes(rec)) {
  console.error('FAIL: detectRecommendedModel returned non-catalog id:', rec)
  process.exit(1)
}

// (c) Test compareModels with one entry: sizeMB positive integer, downloadTimeEstimateSec ≤1 decimal
const cmp = backend.compareModels([rec])
if (!cmp || cmp.length !== 1) {
  console.error('FAIL: compareModels did not return array with 1 entry')
  process.exit(1)
}
const entry = cmp[0]
if (!Number.isInteger(entry.sizeMB) || entry.sizeMB <= 0) {
  console.error('FAIL: sizeMB is not positive integer:', entry.sizeMB)
  process.exit(1)
}
if (typeof entry.downloadTimeEstimateSec !== 'number' || Math.round(entry.downloadTimeEstimateSec * 10) / 10 !== entry.downloadTimeEstimateSec) {
  console.error('FAIL: downloadTimeEstimateSec not number with ≤1 decimal:', entry.downloadTimeEstimateSec)
  process.exit(1)
}
if (typeof entry.inferenceSpeed !== 'string' || entry.inferenceSpeed.length === 0) {
  console.error('FAIL: inferenceSpeed is not non-empty string:', entry.inferenceSpeed)
  process.exit(1)
}
if (typeof entry.quality !== 'string' || entry.quality.length === 0) {
  console.error('FAIL: quality is not non-empty string:', entry.quality)
  process.exit(1)
}

// (d) compareModels throws on unknown id
try {
  backend.compareModels(['definitely/unknown-model'])
  console.error('FAIL: compareModels did not throw on unknown id')
  process.exit(1)
} catch (e) {
  if (!e.message || !e.message.includes('Unknown model in catalog')) {
    console.error('FAIL: compareModels throw message missing expected text:', e.message)
    process.exit(1)
  }
}

// (e) validateModel on every catalog entry
for (const catEntry of catalog) {
  try {
    // Signature: validateModel(modelId, dtype = 'q4', task = 'text-generation')
    backend.validateModel(catEntry.id, catEntry.dtype[0], catEntry.task)
  } catch (e) {
    console.error('FAIL: validateModel threw on valid catalog entry:', catEntry.id, e.message)
    process.exit(1)
  }
}

console.log('Section 9 OK')
process.exit(0)
"

echo "Section 10: Preloading and cache inspection runtime proof..."

node --input-type=module -e "
const repoRoot = new URL('./', import.meta.url).href
globalThis.window = { location: { href: repoRoot } }
Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
globalThis.localStorage = (() => { const s = {}; return { getItem: () => null, setItem: () => {}, removeItem: () => {} } })()

const backend = await import('./backend-selector.js?verify-10')

// (a) preloadModel validation-first: unknown model throws before stub is called
{
  const calls = []
  const stubLoader = (...args) => { calls.push(args); return Promise.resolve({ pipeline: async () => ({}) }) }
  try {
    await backend.preloadModel('unknown/model', { loadPipeline: stubLoader })
    console.error('FAIL (a): preloadModel did not throw for unknown model')
    process.exit(1)
  } catch (e) {
    if (!e.message || !/Unknown model/.test(e.message)) {
      console.error('FAIL (a): expected /Unknown model/ throw, got:', e.message)
      process.exit(1)
    }
  }
  if (calls.length !== 0) {
    console.error('FAIL (a): stubLoader should be called zero times, got:', calls.length)
    process.exit(1)
  }
}

// (b) preloadModel success: returns true, stub called once with correct args
{
  const calls = []
  const fn = (p) => {}
  const stubLoader = (...args) => { calls.push(args); return Promise.resolve({ pipeline: async () => ({}) }) }
  const result = await backend.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', {
    loadPipeline: stubLoader,
    dtype: 'q4',
    progress_callback: fn
  })
  if (result !== true) {
    console.error('FAIL (b): expected true, got:', result)
    process.exit(1)
  }
  if (calls.length !== 1) {
    console.error('FAIL (b): stubLoader should be called once, got:', calls.length)
    process.exit(1)
  }
  const [modelId, opts] = calls[0]
  if (modelId !== 'onnx-community/SmolLM2-135M-Instruct-ONNX') {
    console.error('FAIL (b): wrong modelId:', modelId)
    process.exit(1)
  }
  if (!opts || opts.dtype !== 'q4' || opts.device !== 'webgpu' || opts.progress_callback !== fn) {
    console.error('FAIL (b): wrong opts:', JSON.stringify(opts))
    process.exit(1)
  }
}

// (c) isModelCached with fake cache: true for SmolLM2, false for unknown
{
  globalThis.caches = { open: async () => ({ keys: async () => [{ url: 'https://huggingface.co/onnx-community/SmolLM2-135M-Instruct-ONNX/resolve/main/model.onnx' }] }) }
  const cached = await backend.isModelCached('onnx-community/SmolLM2-135M-Instruct-ONNX')
  if (cached !== true) {
    console.error('FAIL (c): expected true for cached model, got:', cached)
    process.exit(1)
  }
  const notCached = await backend.isModelCached('unknown/model')
  if (notCached !== false) {
    console.error('FAIL (c): expected false for unknown model, got:', notCached)
    process.exit(1)
  }
  delete globalThis.caches
}

// (d) isModelCached graceful: no caches -> false
{
  const result = await backend.isModelCached('any')
  if (result !== false) {
    console.error('FAIL (d): expected false without caches, got:', result)
    process.exit(1)
  }
}

// (e) clearModelCache selective: removes only matching keys
{
  const keys = [
    { url: 'https://huggingface.co/onnx-community/SmolLM2-135M-Instruct-ONNX/resolve/main/model.onnx' },
    { url: 'https://huggingface.co/Xenova/distilgpt2/resolve/main/model.onnx' }
  ]
  globalThis.caches = { open: async () => ({
    keys: async () => keys,
    delete: async (key) => { const i = keys.indexOf(key); if (i >= 0) { keys.splice(i, 1); return true } return false }
  }) }
  const deleted = await backend.clearModelCache('onnx-community/SmolLM2-135M-Instruct-ONNX')
  if (deleted !== 1) {
    console.error('FAIL (e): expected 1 deleted, got:', deleted)
    process.exit(1)
  }
  if (keys.length !== 1 || !keys[0].url.includes('distilgpt2')) {
    console.error('FAIL (e): expected 1 distilgpt2 key remaining, got:', JSON.stringify(keys))
    process.exit(1)
  }
}

// (f) clearModelCache all: deletes remaining key
{
  const deleted = await backend.clearModelCache()
  if (deleted !== 1) {
    console.error('FAIL (f): expected 1 deleted, got:', deleted)
    process.exit(1)
  }
}

// (g) clearModelCache graceful: no caches -> 0, no throw
{
  delete globalThis.caches
  const deleted = await backend.clearModelCache('any')
  if (deleted !== 0) {
    console.error('FAIL (g): expected 0 without caches, got:', deleted)
    process.exit(1)
  }
}

console.log('Section 10 OK')
process.exit(0)
"

echo "All sections passed."
