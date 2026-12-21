#!/bin/bash
set -euo pipefail

# Standalone verification script for UNIT 2+3 (verify sections through 10):
# 1. BYOK hang -> abort -> 'timed out' rejection under 500ms watchdog
# 2. Ollama timeoutMs=1234 forwarded to scheduled setTimeout delay
# 3. validateModel export and callable check
# 4. Fails fast on invalid model (ONNX Runtime error, no hang)
# 5. Fallback chain tries next model and succeeds
# 6. ONNX error mapping: raw 337749000 code replaced with human advice in chain-exhausted message
# 6b. Short ORT code through chat()
# 7. chatWithFallback fallbackFn: all backends fail -> fallbackFn result returned
# 8. Streaming via stubs: ollama NDJSON + BYOK SSE through chat() with onToken
# 9. Model catalog helpers runtime proof: getModelCatalog/detectRecommendedModel/compareModels
# 10. Preloading and cache inspection runtime proof: preloadModel/isModelCached/clearModelCache
# 11. Event system runtime proof: detection/tier/inference/fallback events on the
#     singleton, throwing-listener isolation, debug-mode '[jsai]' capture format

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
# grep guards: fail if bad patterns exist in docs or source (outside node -e to avoid shell escaping issues)
if grep -n "progress\.data" docs/preloading.md 2>/dev/null; then
  echo "FAIL grep: docs/preloading.md contains 'progress.data'"
  exit 1
fi
if grep -n "data: { status" docs/preloading.md 2>/dev/null; then
  echo "FAIL grep: docs/preloading.md contains 'data: { status'"
  exit 1
fi
if grep -n "Model ready immediately" docs/preloading.md 2>/dev/null; then
  echo "FAIL grep: docs/preloading.md contains 'Model ready immediately'"
  exit 1
fi
if grep -n "NOT visible" docs/preloading.md 2>/dev/null; then
  echo "FAIL grep: docs/preloading.md contains 'NOT visible'"
  exit 1
fi
if grep -n "progress\.data" backend-selector.js 2>/dev/null; then
  echo "FAIL grep: backend-selector.js contains 'progress.data'"
  exit 1
fi
if grep -n "data: { status" backend-selector.js 2>/dev/null; then
  echo "FAIL grep: backend-selector.js contains 'data: { status'"
  exit 1
fi
# REVIEW-46 defect 5: docs/integration-guide.md used to contain progress.data
# in its progress-handler example; guard it too so the nested shape cannot
# come back there unnoticed.
if grep -n "progress\.data" docs/integration-guide.md 2>/dev/null; then
  echo "FAIL grep: docs/integration-guide.md contains 'progress.data'"
  exit 1
fi
if grep -n "data: { status" docs/integration-guide.md 2>/dev/null; then
  echo "FAIL grep: docs/integration-guide.md contains 'data: { status'"
  exit 1
fi
echo "grep guards: no banned patterns found ✓"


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

echo "Section 6b: short ORT code through chat()..."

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

// Set failing model with short ORT error code BEFORE importing
globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'], failingError: 'ONNX Runtime error 3' }

// Fresh import with cache-busting query string
const backend = await import('./backend-selector.js?verify-6b')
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
  
  // Assert: contains ORT_NO_SUCHFILE mapped message (proves code 3 mapping wired)
  if (!msg.includes('ORT_NO_SUCHFILE')) {
    console.error('FAIL: Expected message to include ORT_NO_SUCHFILE, got:', msg)
    process.exit(1)
  }
  
  // Assert: contains 'fallback attempt' (proves chain-exhausted wrapper)
  if (!msg.includes('fallback attempt')) {
    console.error('FAIL: Expected message to include fallback attempt, got:', msg)
    process.exit(1)
  }
  
  // Assert: does NOT contain raw 'ONNX Runtime error 3' (proves raw code replaced)
  if (msg.includes('ONNX Runtime error 3')) {
    console.error('FAIL: Raw ONNX error message should not appear, got:', msg)
    process.exit(1)
  }
  
  // Assert: does NOT contain 'Out of memory' (guards against stale advice)
  if (msg.includes('Out of memory')) {
    console.error('FAIL: Stale OOM advice should not appear, got:', msg)
    process.exit(1)
  }
  
  // Clean up fake state
  globalThis.__fakeGen = { mode: 'normal' }
  console.log('Section 6b OK')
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

// (f) Unknown-ID validation rejects inherited Object.prototype keys
const protoKeys = ['toString', 'constructor', '__proto__']
for (const id of protoKeys) {
  // compareModels must throw with exact message
  try {
    backend.compareModels([id])
    console.error('FAIL (f): compareModels did not throw for inherited key:', id)
    process.exit(1)
  } catch (e) {
    const expected = 'Unknown model in catalog: ' + id
    if (!e.message || e.message !== expected) {
      console.error('FAIL (f): compareModels throw message wrong for', id, 'expected:', expected, 'got:', e.message)
      process.exit(1)
    }
  }
  // validateModel must throw with the exact expected message (strict equality)
  try {
    backend.validateModel(id)
    console.error('FAIL (f): validateModel did not throw for inherited key:', id)
    process.exit(1)
  } catch (e) {
    const expected = 'Unknown model: ' + id + '. Add it to KNOWN_MODELS or use a known model.'
    if (!e.message || e.message !== expected) {
      console.error('FAIL (f): validateModel throw message wrong for', id, 'expected:', expected, 'got:', e.message)
      process.exit(1)
    }
  }
}

// (g) detectWebgpu rejection when navigator is missing, detectRecommendedModel still resolves
delete globalThis.navigator
try {
  // detectWebgpu must reject when navigator is missing
  try {
    await backend.detectWebgpu()
    console.error('FAIL (g): detectWebgpu did not reject when navigator missing')
    process.exit(1)
  } catch (e) {
    // Expected: reject when navigator.gpu throws outside the inner try
  }
  // detectRecommendedModel must still resolve to the recommended registry ID
  const recCheck = await backend.detectRecommendedModel()
  const expectedRec = Object.keys(backend.KNOWN_MODELS).find(id => backend.KNOWN_MODELS[id].recommended)
  if (recCheck !== expectedRec) {
    console.error('FAIL (g): detectRecommendedModel returned wrong id after navigator deletion:', recCheck, 'expected:', expectedRec)
    process.exit(1)
  }
} finally {
  // Restore navigator stub for any later checks
  Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
}

console.log('Section 9 OK')
process.exit(0)
"

# Doc/comment guards: prevent regression of defects #3 and #4
if grep -qi 'frozen registry' backend-selector.js; then
  echo 'FAIL: frozen-registry claim in backend-selector.js' >&2
  exit 1
fi
if ! grep -q '\[webgpuModel, \.\.\.modelFallbacks\]\.slice(0, maxFallbackAttempts)' docs/model-catalog.md; then
  echo 'FAIL: catalog doc missing fallback chain formula [webgpuModel, ...modelFallbacks].slice(0, maxFallbackAttempts)' >&2
  exit 1
fi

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

// (e) clearModelCache selective: removes only matching keys, store.size === 1 after
{
  globalThis.__testStore = new Map([
    ['https://huggingface.co/onnx-community/SmolLM2-135M-Instruct-ONNX/resolve/main/model.onnx', {}],
    ['https://huggingface.co/onnx-community/SmolLM2-135M-Instruct-ONNX/resolve/main/config.json', {}],
    ['https://huggingface.co/Xenova/distilgpt2/resolve/main/model.onnx', {}]
  ])
  globalThis.caches = { open: async () => ({
    keys: async () => [...globalThis.__testStore.keys()].map(url => ({ url })),
    match: async (req) => {
      for (const [key] of globalThis.__testStore) { if (key.includes(req.url)) return { url: key } }
      return undefined
    },
    delete: async (req) => globalThis.__testStore.delete(req.url)
  }) }
  const deleted = await backend.clearModelCache('onnx-community/SmolLM2-135M-Instruct-ONNX')
  if (deleted !== 2) {
    console.error('FAIL (e): expected 2 deleted, got:', deleted)
    process.exit(1)
  }
  if (globalThis.__testStore.size !== 1) {
    console.error('FAIL (e): expected store.size 1 after selective clear, got:', globalThis.__testStore.size)
    process.exit(1)
  }
  if (![...globalThis.__testStore.keys()][0].includes('distilgpt2')) {
    console.error('FAIL (e): expected distilgpt2 key remaining, got:', JSON.stringify([...globalThis.__testStore.keys()]))
    process.exit(1)
  }
}

// (f) clearModelCache all: deletes remaining key, store.size === 0 after
{
  const deleted = await backend.clearModelCache()
  if (deleted !== 1) {
    console.error('FAIL (f): expected 1 deleted, got:', deleted)
    process.exit(1)
  }
  if (globalThis.__testStore.size !== 0) {
    console.error('FAIL (f): expected store.size 0 after clear-all, got:', globalThis.__testStore.size)
    process.exit(1)
  }
  delete globalThis.__testStore
}

// (f2) clearModelCache(null): clears all 3 entries, store.size === 0 after
{
  globalThis.__testStore = new Map([
    ['https://huggingface.co/onnx-community/SmolLM2-135M-Instruct-ONNX/resolve/main/model.onnx', {}],
    ['https://huggingface.co/onnx-community/SmolLM2-135M-Instruct-ONNX/resolve/main/config.json', {}],
    ['https://huggingface.co/Xenova/distilgpt2/resolve/main/model.onnx', {}]
  ])
  globalThis.caches = { open: async () => ({
    keys: async () => [...globalThis.__testStore.keys()].map(url => ({ url })),
    delete: async (req) => globalThis.__testStore.delete(req.url)
  }) }
  const n = await backend.clearModelCache(null)
  if (n !== 3) {
    console.error('FAIL (f2): expected 3 deleted, got:', n)
    process.exit(1)
  }
  if (globalThis.__testStore.size !== 0) {
    console.error('FAIL (f2): expected store.size 0 after clear-all with null, got:', globalThis.__testStore.size)
    process.exit(1)
  }
  delete globalThis.caches
  delete globalThis.__testStore
}

// (f3) cache.delete returns false: count is 0, store unchanged
{
  globalThis.__testStore = new Map([
    ['https://huggingface.co/onnx-community/SmolLM2-135M-Instruct-ONNX/resolve/main/model.onnx', {}],
    ['https://huggingface.co/onnx-community/SmolLM2-135M-Instruct-ONNX/resolve/main/config.json', {}],
    ['https://huggingface.co/Xenova/distilgpt2/resolve/main/model.onnx', {}]
  ])
  globalThis.caches = { open: async () => ({
    keys: async () => [...globalThis.__testStore.keys()].map(url => ({ url })),
    delete: async () => false
  }) }
  const n = await backend.clearModelCache('onnx-community/SmolLM2-135M-Instruct-ONNX')
  if (n !== 0) {
    console.error('FAIL (f3): expected 0 deleted when delete returns false, got:', n)
    process.exit(1)
  }
  if (globalThis.__testStore.size !== 3) {
    console.error('FAIL (f3): expected store.size 3 (unchanged) when delete returns false, got:', globalThis.__testStore.size)
    process.exit(1)
  }
  delete globalThis.caches
  delete globalThis.__testStore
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

// (h) clearModelCache('') rejects with TypeError, store unchanged
{
  globalThis.__testStore2 = new Map([
    ['https://huggingface.co/onnx-community/SmolLM2-135M-Instruct-ONNX/resolve/main/model.onnx', {}],
    ['https://huggingface.co/Xenova/distilgpt2/resolve/main/model.onnx', {}]
  ])
  globalThis.caches = { open: async () => ({
    keys: async () => [...globalThis.__testStore2.keys()].map(url => ({ url })),
    delete: async (req) => globalThis.__testStore2.delete(req.url)
  }) }
  let threw = false
  try {
    await backend.clearModelCache('')
  } catch (err) {
    if (err instanceof TypeError) threw = true
  }
  if (!threw) {
    console.error('FAIL (h): expected clearModelCache("") to throw TypeError')
    process.exit(1)
  }
  if (globalThis.__testStore2.size !== 2) {
    console.error('FAIL (h): expected store unchanged after clearModelCache(""), got size:', globalThis.__testStore2.size)
    process.exit(1)
  }
  delete globalThis.caches
  delete globalThis.__testStore2
}

// (i) Default-path preload + chat reuses pipeline (calls.length === 1)
{
  globalThis.__fakeGen = { mode: 'normal', calls: [], disposed: [] }
  backend.configure({
    transformersUrl: './tests/fixtures/fake-transformers.mjs',
    modelPath: './custom-models/'
  })
  const fixture = await import('./tests/fixtures/fake-transformers.mjs')
  delete fixture.env.allowRemoteModels
  delete fixture.env.allowLocalModels
  delete fixture.env.localModelPath

  const preloadResult = await backend.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', {
    dtype: 'q4',
    device: 'webgpu'
  })
  if (preloadResult !== true) {
    console.error('FAIL (i): expected preloadModel to return true, got:', preloadResult)
    process.exit(1)
  }
  if (!globalThis.__fakeGen.calls || globalThis.__fakeGen.calls.length !== 1) {
    console.error('FAIL (i): expected 1 pipeline call after preload, got:', globalThis.__fakeGen.calls?.length)
    process.exit(1)
  }
  const recordedEnv = globalThis.__fakeGen.calls[0].env
  if (!recordedEnv || recordedEnv.allowRemoteModels !== false) {
    console.error('FAIL (i): expected allowRemoteModels=false, got:', recordedEnv?.allowRemoteModels)
    process.exit(1)
  }
  if (!recordedEnv || recordedEnv.allowLocalModels !== true) {
    console.error('FAIL (i): expected allowLocalModels=true, got:', recordedEnv?.allowLocalModels)
    process.exit(1)
  }
  if (!recordedEnv || !recordedEnv.localModelPath || !recordedEnv.localModelPath.endsWith('/custom-models/')) {
    console.error('FAIL (i): expected localModelPath ending with /custom-models/, got:', recordedEnv?.localModelPath)
    process.exit(1)
  }

  const chatResult = await backend.chat('webgpu', {
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 1000,
    stallTimeoutMs: 1000
  })
  if (!chatResult || !chatResult.content || !chatResult.content.includes('hello world')) {
    console.error('FAIL (i): expected chat reply with hello world, got:', JSON.stringify(chatResult))
    process.exit(1)
  }
  if (globalThis.__fakeGen.calls.length !== 1) {
    console.error('FAIL (i): expected calls.length still 1 after chat reuse, got:', globalThis.__fakeGen.calls.length)
    process.exit(1)
  }
  // PLAN-46 defect 4: the pipeline chat adopted must not have been disposed.
  if (globalThis.__fakeGen.disposed.length !== 0) {
    console.error('FAIL (i): reused pipeline was disposed')
    process.exit(1)
  }
  globalThis.__fakeGen = { mode: 'normal' }
}

console.log('Section 10 OK')
process.exit(0)
"

echo "Section 11: Event system runtime proof..."

node --input-type=module -e "
const repoRoot = new URL('./', import.meta.url).href
globalThis.window = { location: { href: repoRoot } }
Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
globalThis.localStorage = (() => { const s = {}; return { getItem: () => null, setItem: () => {}, removeItem: () => {} } })()

// Fresh import with cache-busting query string (matches Sections 4-10 idiom).
// events.js is a leaf module with no query on the specifier, so the SAME
// singleton instance is shared by this script and by backend-selector.js.
const { events, setDebugMode, getDebugMode } = await import('./events.js')
const backend = await import('./backend-selector.js?verify-11')
backend.configure({ transformersUrl: './tests/fixtures/fake-transformers.mjs' })

// Subscribe collectors to the singleton BEFORE running; collect fired event
// names + payloads into arrays. Every collector is removed in finally.
const fired = [] // { event, data }
const collectors = []
function collect(event) {
  const cb = (data) => { fired.push({ event, data }) }
  collectors.push([event, cb])
  events.on(event, cb)
  return cb
}
const EVENT_NAMES = ['backend:detection-started', 'backend:detected', 'tier:selected', 'inference:started', 'inference:completed', 'backend:failed', 'backend:fallback', 'inference:token', 'inference:failed']
for (const name of EVENT_NAMES) collect(name)

const origFetch = globalThis.fetch
try {
  // (a) detectBackends() with stubbed fetch -> detection events fired.
  globalThis.fetch = (url) => {
    if (url.includes('/api/tags')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'm' }] }), text: () => Promise.resolve('') })
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
  }
  const detection = await backend.detectBackends('http://127.0.0.1:11434')
  if (!fired.some(f => f.event === 'backend:detection-started')) {
    console.error('FAIL (a): backend:detection-started did not fire')
    process.exit(1)
  }
  if (!fired.some(f => f.event === 'backend:detected')) {
    console.error('FAIL (a): backend:detected did not fire')
    process.exit(1)
  }
  const detected = fired.find(f => f.event === 'backend:detected').data
  if (!detected || !detected.webgpu || !detected.ollama) {
    console.error('FAIL (a): backend:detected payload missing webgpu/ollama summary:', JSON.stringify(detected))
    process.exit(1)
  }

  // (b) chatWithFallback success path: ollama stubbed via fetch (Sections 1/5
  // idiom) -> tier:selected, inference:started (messageCount, NO messages),
  // inference:completed (numeric durationMs) fired in sane order.
  const markB = fired.length
  globalThis.fetch = (url) => {
    if (url.includes('/api/tags')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'm' }] }), text: () => Promise.resolve('') })
    }
    if (url.includes('/api/chat')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: { content: 'ollama reply' }, model: 'm', prompt_eval_count: 3, eval_count: 4 }), text: () => Promise.resolve('') })
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
  }
  const resultB = await backend.chatWithFallback('ollama', { messages: [{ role: 'user', content: 'hi' }], model: 'm' })
  if (!resultB || resultB.content !== 'ollama reply') {
    console.error('FAIL (b): expected ollama reply content, got:', JSON.stringify(resultB))
    process.exit(1)
  }
  const bEvents = fired.slice(markB).map(f => f.event)
  const idxTier = bEvents.indexOf('tier:selected')
  const idxStarted = bEvents.indexOf('inference:started')
  const idxCompleted = bEvents.lastIndexOf('inference:completed')
  if (idxTier === -1 || idxStarted === -1 || idxCompleted === -1) {
    console.error('FAIL (b): missing expected events in order:', JSON.stringify(bEvents))
    process.exit(1)
  }
  if (!(idxTier < idxStarted && idxStarted < idxCompleted)) {
    console.error('FAIL (b): event order not sane (tier:selected < inference:started < inference:completed):', JSON.stringify(bEvents))
    process.exit(1)
  }
  const startedPayload = fired.slice(markB).find(f => f.event === 'inference:started').data
  if (typeof startedPayload.messageCount !== 'number' || startedPayload.messageCount !== 1) {
    console.error('FAIL (b): inference:started messageCount not 1:', JSON.stringify(startedPayload))
    process.exit(1)
  }
  if ('messages' in startedPayload) {
    console.error('FAIL (b): PRIVACY violation — inference:started must NOT carry the messages key')
    process.exit(1)
  }
  const completedPayload = fired.slice(markB).filter(f => f.event === 'inference:completed').pop().data
  if (typeof completedPayload.durationMs !== 'number') {
    console.error('FAIL (b): inference:completed durationMs not a number:', JSON.stringify(completedPayload))
    process.exit(1)
  }

  // (c) Failure path: primary tier fails, ollama fallback succeeds ->
  // backend:failed + backend:fallback with fromTier/toTier. The webgpu
  // generator HANGS (fake-transformers 'hang' mode, read at GENERATION time)
  // with a short stallTimeoutMs so generation throws INSIDE chatWithFallback's
  // try block. The fetch stub flips __fakeGen back to 'normal' at the
  // /api/tags probe that runs between the primary failure and the ollama
  // fallback, so the cached generator completes for the fallback attempt
  // (otherwise it would stall again and no backend:fallback could fire).
  // BOTH creation-time and generation-time failures now proven (see (c-fail)).
  const markC = fired.length
  globalThis.__fakeGen = { mode: 'hang', interrupted: false }
  backend.configure({ transformersUrl: './tests/fixtures/fake-transformers.mjs' })
  globalThis.fetch = (url) => {
    if (url.includes('/api/tags')) {
      globalThis.__fakeGen = { mode: 'normal' } // primary failed; fallback may now run normally
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'm' }] }), text: () => Promise.resolve('') })
    }
    if (url.includes('/api/chat')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: { content: 'ollama reply' }, model: 'm' }), text: () => Promise.resolve('') })
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
  }
  const resultC = await backend.chatWithFallback('webgpu', { messages: [{ role: 'user', content: 'hi' }], model: 'm', timeoutMs: 1000, stallTimeoutMs: 80 })
  globalThis.__fakeGen = { mode: 'normal' }
  if (!resultC || resultC.content !== 'ollama reply') {
    console.error('FAIL (c): expected ollama fallback reply, got:', JSON.stringify(resultC))
    process.exit(1)
  }
  const cFailed = fired.slice(markC).filter(f => f.event === 'backend:failed')
  if (cFailed.length === 0) {
    console.error('FAIL (c): backend:failed did not fire when primary tier failed')
    process.exit(1)
  }
  if (!cFailed.some(f => f.data && f.data.tier === 'webgpu')) {
    console.error('FAIL (c): backend:failed does not name the failing tier:', JSON.stringify(cFailed.map(f => f.data.tier)))
    process.exit(1)
  }
  const cFallback = fired.slice(markC).find(f => f.event === 'backend:fallback')
  if (!cFallback || !cFallback.data || cFallback.data.fromTier !== 'webgpu' || cFallback.data.toTier !== 'ollama') {
    console.error('FAIL (c): expected backend:fallback webgpu->ollama, got:', JSON.stringify(cFallback && cFallback.data))
    process.exit(1)
  }

  // (c-fail) Pipeline-CREATION failure path: creation-time synchronous
  // throw during pipeline() (via __fakeGen.failingModels) also emits
  // backend:failed + backend:fallback, proving the per-tier catch handles
  // both generation-time and creation-time failures identically.
  // Use a fresh backend import with a new cache-busting suffix to avoid the
  // cached generator from case (c).
  const backendCFail = await import('./backend-selector.js?verify-11-cfail')
  backendCFail.configure({ transformersUrl: './tests/fixtures/fake-transformers.mjs' })
  const markCFail = fired.length
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  globalThis.fetch = (url) => {
    if (url.includes('/api/tags')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'llama3' }] }), text: () => Promise.resolve('') })
    }
    if (url.includes('/api/chat')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: { content: 'ollama reply' }, model: 'llama3' }), text: () => Promise.resolve('') })
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
  }
  const resultCFail = await backendCFail.chatWithFallback('webgpu', { messages: [{ role: 'user', content: 'hi' }], model: 'llama3' })
  globalThis.__fakeGen = { mode: 'normal' }
  if (!resultCFail || resultCFail.content !== 'ollama reply') {
    console.error('FAIL (c-fail): expected ollama fallback reply on creation failure, got:', JSON.stringify(resultCFail))
    process.exit(1)
  }
  const cFailFailed = fired.slice(markCFail).filter(f => f.event === 'backend:failed')
  if (cFailFailed.length === 0) {
    console.error('FAIL (c-fail): backend:failed did not fire when pipeline creation failed')
    process.exit(1)
  }
  if (!cFailFailed.some(f => f.data && f.data.tier === 'webgpu')) {
    console.error('FAIL (c-fail): backend:failed does not name the failing tier:', JSON.stringify(cFailFailed.map(f => f.data.tier)))
    process.exit(1)
  }
  const cFailFallback = fired.slice(markCFail).find(f => f.event === 'backend:fallback')
  if (!cFailFallback || !cFailFallback.data || cFailFallback.data.fromTier !== 'webgpu' || cFailFallback.data.toTier !== 'ollama') {
    console.error('FAIL (c-fail): expected backend:fallback webgpu->ollama, got:', JSON.stringify(cFailFallback && cFailFallback.data))
    process.exit(1)
  }

  console.log('  (c-fail) OK: creation-time pipeline failure emitted backend:failed{webgpu} + backend:fallback{webgpu->ollama}, resolved via ollama')

  // (d-fallback-chain) Fallback chain continuation: webgpu fails → Ollama
  // detection succeeds → Ollama chat fails → BYOK succeeds. Proves the cascade
  // continues past Ollama fallback failure. Restoring Ollama's early-throw fails
  // this probe.
  const backendD = await import('./backend-selector.js?verify-11-d-fallback-chain')
  backendD.configure({ transformersUrl: './tests/fixtures/fake-transformers.mjs' })
  const markDChain = fired.length
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  const requestOrder = []
  globalThis.fetch = (url) => {
    if (url.includes('/api/tags')) {
      requestOrder.push('/api/tags')
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'llama3' }] }), text: () => Promise.resolve('') })
    }
    if (url.includes('/api/chat')) {
      requestOrder.push('/api/chat')
      return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('ollama boom') })
    }
    if (url.includes('/chat/completions')) {
      requestOrder.push('/byok')
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ choices: [{ message: { content: 'byok reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 10 } }), text: () => Promise.resolve('') })
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
  }
  const resultD = await backendD.chatWithFallback('webgpu', {
    messages: [{ role: 'user', content: 'hi' }],
    model: 'llama3',
    byok: { provider: 'openai', apiKey: '***', model: 'gpt-4o-mini', baseUrl: 'http://127.0.0.1:9' },
  })
  globalThis.__fakeGen = { mode: 'normal' }
  if (!resultD || resultD.content !== 'byok reply' || resultD._fallbackFrom !== 'webgpu') {
    console.error('FAIL (d-fallback-chain): expected BYOK reply after Ollama failure, got:', JSON.stringify(resultD))
    process.exit(1)
  }
  const expectedOrder = ['/api/tags', '/api/chat', '/byok']
  if (JSON.stringify(requestOrder) !== JSON.stringify(expectedOrder)) {
    console.error('FAIL (d-fallback-chain): request order wrong:', JSON.stringify(requestOrder))
    process.exit(1)
  }
  const dFailed = fired.slice(markDChain).filter(f => f.event === 'backend:failed')
  const dFailedTiers = dFailed.map(f => f.data && f.data.tier)
  if (!dFailedTiers.includes('webgpu') || !dFailedTiers.includes('ollama')) {
    console.error('FAIL (d-fallback-chain): backend:failed missing webgpu or ollama:', JSON.stringify(dFailedTiers))
    process.exit(1)
  }
  const dFallback = fired.slice(markDChain).find(f => f.event === 'backend:fallback')
  if (!dFallback || !dFallback.data || dFallback.data.fromTier !== 'webgpu' || dFallback.data.toTier !== 'byok') {
    console.error('FAIL (d-fallback-chain): expected backend:fallback webgpu->byok, got:', JSON.stringify(dFallback && dFallback.data))
    process.exit(1)
  }
  const dCompletedChain = fired.slice(markDChain).filter(f => f.event === 'inference:completed')
  if (dCompletedChain.length !== 1) {
    console.error('FAIL (d-fallback-chain): expected exactly one inference:completed, got:', dCompletedChain.length)
    process.exit(1)
  }

  console.log('  (d-fallback-chain) OK: webgpu->ollama fail->byok success proves cascade continuation')

  // (d2-fallback-chain) Fallback chain continuation through BYOK failure:
  // webgpu fails → Ollama fails → BYOK fails → fallbackFn succeeds. Proves the
  // cascade continues past ALL built-in fallbacks to the host-supplied function.
  // Restoring BYOK's early-throw (line 663) fails this probe.
  const backendD2 = await import('./backend-selector.js?verify-11-d2-fallback-chain')
  backendD2.configure({ transformersUrl: './tests/fixtures/fake-transformers.mjs' })
  const markD2Chain = fired.length
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  const requestOrderD2 = []
  globalThis.fetch = (url) => {
    if (url.includes('/api/tags')) {
      requestOrderD2.push('/api/tags')
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'llama3' }] }), text: () => Promise.resolve('') })
    }
    if (url.includes('/api/chat')) {
      requestOrderD2.push('/api/chat')
      return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('ollama boom') })
    }
    if (url.includes('/chat/completions')) {
      requestOrderD2.push('/byok')
      return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('byok boom') })
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
  }
  const hostResult = { content: 'host fallback reply', source: 'host' }
  let fallbackFnCalls = 0
  const resultD2 = await backendD2.chatWithFallback('webgpu', {
    messages: [{ role: 'user', content: 'hi' }],
    model: 'llama3',
    byok: { provider: 'openai', apiKey: '***', model: 'gpt-4o-mini', baseUrl: 'http://127.0.0.1:9' },
  }, async (args) => {
    fallbackFnCalls++
    return hostResult
  })
  globalThis.__fakeGen = { mode: 'normal' }
  if (resultD2 !== hostResult || fallbackFnCalls !== 1) {
    console.error('FAIL (d2-fallback-chain): expected host fallback result identity, got:', JSON.stringify(resultD2), 'calls:', fallbackFnCalls)
    process.exit(1)
  }
  const expectedOrderD2 = ['/api/tags', '/api/chat', '/byok']
  if (JSON.stringify(requestOrderD2) !== JSON.stringify(expectedOrderD2)) {
    console.error('FAIL (d2-fallback-chain): request order wrong:', JSON.stringify(requestOrderD2))
    process.exit(1)
  }
  const d2Failed = fired.slice(markD2Chain).filter(f => f.event === 'backend:failed')
  const d2FailedTiers = d2Failed.map(f => f.data && f.data.tier)
  if (!d2FailedTiers.includes('webgpu') || !d2FailedTiers.includes('ollama') || !d2FailedTiers.includes('byok')) {
    console.error('FAIL (d2-fallback-chain): backend:failed missing webgpu, ollama, or byok:', JSON.stringify(d2FailedTiers))
    process.exit(1)
  }
  const d2Completed = fired.slice(markD2Chain).filter(f => f.event === 'inference:completed')
  if (d2Completed.length !== 1) {
    console.error('FAIL (d2-fallback-chain): expected exactly one inference:completed, got:', d2Completed.length)
    process.exit(1)
  }
  const d2FailedEvents = fired.slice(markD2Chain).filter(f => f.event === 'inference:failed')
  if (d2FailedEvents.length !== 0) {
    console.error('FAIL (d2-fallback-chain): expected no inference:failed when fallbackFn succeeds, got:', d2FailedEvents.length)
    process.exit(1)
  }

  console.log('  (d2-fallback-chain) OK: webgpu->ollama->byok fail->fallbackFn success proves full cascade')

  // (c2) inference:token: BYOK SSE stream with two content tokens -> the
  // token collector sees one event per emitted token (chatByokStream is the
  // emit site; Section 8's stub idiom).
  const markC2 = fired.length
  const encoder = new TextEncoder()
  const byokStream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'He' } }] }) + '\n'))
      controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'llo' } }] }) + '\n'))
      controller.enqueue(encoder.encode('data: [DONE]\n'))
      controller.close()
    },
  })
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, body: byokStream, text: () => Promise.resolve('') })
  const byokTokens = []
  const resultC2 = await backend.chatByokStream({
    messages: [{ role: 'user', content: 'hi' }],
    byok: { provider: 'groq', apiKey: 'test-key' },
    onToken: (t) => byokTokens.push(t),
  })
  if (!resultC2 || resultC2.content !== 'Hello' || byokTokens.length !== 2) {
    console.error('FAIL (c2): BYOK streaming behavior changed:', JSON.stringify(resultC2), JSON.stringify(byokTokens))
    process.exit(1)
  }
  const tokenEvents = fired.slice(markC2).filter(f => f.event === 'inference:token')
  if (tokenEvents.length !== 2) {
    console.error('FAIL (c2): expected 2 inference:token events, got:', tokenEvents.length)
    process.exit(1)
  }
  const tokenValues = tokenEvents.map(f => f.data && f.data.token)
  if (JSON.stringify(tokenValues) !== JSON.stringify(['He', 'llo'])) {
    console.error('FAIL (c2): inference:token payloads wrong:', JSON.stringify(tokenValues))
    process.exit(1)
  }

  // (d) Throwing-listener isolation: a host listener that throws must never
  // propagate out of emit() or stop other collectors / the chat call.
  const markD = fired.length
  const boom = () => { throw new Error('host listener boom') }
  events.on('inference:completed', boom)
  globalThis.fetch = (url) => {
    if (url.includes('/api/tags')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'm' }] }), text: () => Promise.resolve('') })
    }
    if (url.includes('/api/chat')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: { content: 'ollama reply' }, model: 'm' }), text: () => Promise.resolve('') })
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
  }
  let dResult = null
  try {
    dResult = await backend.chatWithFallback('ollama', { messages: [{ role: 'user', content: 'hi' }], model: 'm' })
  } catch (err) {
    console.error('FAIL (d): throwing listener propagated out of chatWithFallback:', err.message)
    process.exit(1)
  } finally {
    events.off('inference:completed', boom)
  }
  if (!dResult || dResult.content !== 'ollama reply') {
    console.error('FAIL (d): chatWithFallback result corrupted by throwing listener:', JSON.stringify(dResult))
    process.exit(1)
  }
  const dCompleted = fired.slice(markD).filter(f => f.event === 'inference:completed')
  if (dCompleted.length === 0) {
    console.error('FAIL (d): other collectors stopped firing after the throwing listener')
    process.exit(1)
  }
  const dNames = fired.slice(markD).map(f => f.event)
  if (!dNames.includes('tier:selected') || !dNames.includes('inference:started')) {
    console.error('FAIL (d): expected lifecycle events still fired alongside the boom:', JSON.stringify(dNames))
    process.exit(1)
  }

  // (e) Debug-mode format: captured console.log lines start with '[jsai]'.
  const origLog = console.log
  const captured = []
  try {
    if (getDebugMode() !== false) {
      console.error('FAIL (e): expected default debugMode false, got:', getDebugMode())
      process.exit(1)
    }
    setDebugMode(true)
    if (getDebugMode() !== true) {
      console.error('FAIL (e): setDebugMode(true) not reflected by getDebugMode()')
      process.exit(1)
    }
    console.log = (...args) => { captured.push(args.map(String).join(' ')) }
    globalThis.fetch = (url) => {
      if (url.includes('/api/tags')) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'm' }] }), text: () => Promise.resolve('') })
      }
      if (url.includes('/api/chat')) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: { content: 'ollama reply' }, model: 'm' }), text: () => Promise.resolve('') })
      }
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    const resultE = await backend.chatWithFallback('ollama', { messages: [{ role: 'user', content: 'hi' }], model: 'm' })
    console.log = origLog
    if (!resultE || resultE.content !== 'ollama reply') {
      console.error('FAIL (e): debug-mode run did not complete:', JSON.stringify(resultE))
      process.exit(1)
    }
    if (captured.length === 0) {
      console.error('FAIL (e): debug mode captured no console.log lines')
      process.exit(1)
    }
    for (const line of captured) {
      if (!line.startsWith('[jsai]')) {
        console.error('FAIL (e): captured line missing [jsai] prefix:', line)
        process.exit(1)
      }
    }
    if (!captured.some(l => l.includes('inference:completed'))) {
      console.error('FAIL (e): no captured inference:completed debug line:', JSON.stringify(captured))
      process.exit(1)
    }
    if (captured.some(l => l.includes('hi') && l.includes('messages'))) {
      console.error('FAIL (e): PRIVACY violation — debug capture must not dump user content')
      process.exit(1)
    }
    setDebugMode(false)
    if (getDebugMode() !== false) {
      console.error('FAIL (e): setDebugMode(false) not reflected by getDebugMode()')
      process.exit(1)
    }
  } finally {
    console.log = origLog
    setDebugMode(false)
  }

  console.log('Section 11 OK')
  process.exit(0)
} catch (err) {
  console.error('FAIL:', err.message)
  process.exit(1)
} finally {
  for (const [event, cb] of collectors) events.off(event, cb)
  globalThis.fetch = origFetch
}
"

echo "Section 12: Issue #28 stall-recovery regression tests (error-chain walker + single/multi-layer stalling)..."

section12_out=$(node --test --test-reporter=tap --test-name-pattern='error-chain walker|single-layer stall|multi-layer stalling' tests/backend-selector.test.js)
echo "$section12_out"
if ! printf '%s\n' "$section12_out" | grep -q '^# pass 3$'; then
  echo "Section 12 FAILED: expected exactly 3 passing tests (the test-name pattern may have stopped matching renamed tests)" >&2
  printf '%s\n' "$section12_out" | grep '^# ' >&2 || true
  exit 1
fi

echo "All sections passed."

