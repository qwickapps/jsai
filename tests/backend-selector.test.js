import { test } from 'node:test'
import assert from 'node:assert/strict'
import { events } from '../events.js'

// ---------------------------------------------------------------------------
// Fake browser globals (must be set BEFORE backend-selector.js loads)
// ---------------------------------------------------------------------------

// IMPORTANT: window.location.href must be the REPO ROOT, not this file's
// directory, because chatWebgpu resolves transformersUrl via
// `new URL(TRANSFORMERS_URL, window.location.href)`. The fixture is at
// tests/fixtures/fake-transformers.mjs, and we configure
// transformersUrl='./tests/fixtures/fake-transformers.mjs'. If href is the
// tests/ directory (as in the plan), that would resolve to tests/tests/fixtures/...
// which doesn't exist. Use '../' to get back to repo root.
const repoRoot = new URL('../', import.meta.url).href

globalThis.window = { location: { href: repoRoot } }
// Node v22 has navigator as a getter-only property on globalThis — use defineProperty
Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
globalThis.localStorage = (() => {
  const s = {}
  return {
    getItem: (k) => (k in s ? s[k] : null),
    setItem: (k, v) => { s[k] = String(v) },
    removeItem: (k) => { delete s[k] },
  }
})()

// Dynamic import with top-level await, AFTER globals are set.
const backend = await import('../backend-selector.js')

backend.configure({ transformersUrl: './tests/fixtures/fake-transformers.mjs' })

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fakeFetch(url, init = {}) {
  const method = init.method || 'GET'
  let body = {}
  try { body = JSON.parse(init.body || '{}') } catch (_) {}

  if (url.includes('/api/tags')) {
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ models: [{ name: 'm' }] }),
      text: () => Promise.resolve(''),
    })
  }
  if (url.includes('/api/chat')) {
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ message: { content: 'ollama reply' } }),
      text: () => Promise.resolve(''),
    })
  }
  return Promise.resolve({
    ok: false,
    status: 404,
    text: () => Promise.resolve(''),
  })
}

function captureFetch(calls) {
  return (url, init) => {
    calls.push({ url, body: JSON.parse(init.body || '{}') })
    return fakeFetch(url, init)
  }
}

// ---------------------------------------------------------------------------
// Tests (plan order: both webgpu BEFORE the href-mutating PNA tests)
// ---------------------------------------------------------------------------

test("chat('webgpu') resolves using the real v3 streamer contract", async () => {
  globalThis.__fakeGen = { mode: 'normal' }
  const result = await backend.chat('webgpu', {
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 1000,
    stallTimeoutMs: 1000,
  })
  assert.equal(result.content, 'hello world')
  assert.equal(result.device, 'webgpu')
})

test("chat('webgpu') rejects within timeoutMs on a hang and stops generation", async () => {
  globalThis.__fakeGen = { mode: 'hang', interrupted: false }
  await assert.rejects(
    () => backend.chat('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 80,
      stallTimeoutMs: 80,
    }),
    /timed out|stalled/
  )
  assert.equal(globalThis.__fakeGen.interrupted, true)
})

test('detectOllama isLikelyPNA true only for non-local page + loopback URL + network TypeError', async () => {
  globalThis.window.location.href = 'https://example.com/'
  globalThis.fetch = () => Promise.reject(new TypeError('Failed to fetch'))
  const result = await backend.detectOllama('http://127.0.0.1:11434')
  assert.equal(result.isLikelyPNA, true)
  globalThis.window.location.href = repoRoot // restore
})

test('detectOllama isLikelyPNA false for HTTP status error', async () => {
  globalThis.fetch = () => Promise.resolve({
    ok: false,
    status: 403,
    text: () => Promise.resolve(''),
  })
  const result = await backend.detectOllama('http://127.0.0.1:11434')
  assert.equal(result.isLikelyPNA, false)
})

test('detectOllama isLikelyPNA false when page itself is local', async () => {
  globalThis.window.location.href = 'http://localhost:3000/'
  globalThis.fetch = () => Promise.reject(new TypeError('Failed to fetch'))
  const result = await backend.detectOllama('http://127.0.0.1:11434')
  assert.equal(result.isLikelyPNA, false)
  globalThis.window.location.href = repoRoot // restore
})

test('chatWithFallback uses saved ollama URL and lets caller model win', async () => {
  backend.saveSettings({ ollama: { url: 'http://127.0.0.1:9999', model: 'saved-model' } })
  const calls = []
  globalThis.fetch = captureFetch(calls)
  const result = await backend.chatWithFallback('byok', {
    messages: [{ role: 'user', content: 'hi' }],
    model: 'caller-model',
  })
  // No byok passed and settings has none, so chat('byok') must have thrown.
  // Fallback to ollama at port 9999.
  assert.ok(calls.length >= 2, 'expected /api/tags detection + /api/chat completion')
  const chatCall = calls.find((c) => c.url.includes('/api/chat'))
  assert.ok(chatCall, 'no /api/chat call found')
  assert.ok(chatCall.url.includes('9999'), 'chat call did not hit port 9999')
  assert.equal(chatCall.body.model, 'caller-model')
  assert.ok(result.content, 'result should have content')
  assert.ok(result._fallbackFrom, 'result should have _fallbackFrom')
  backend.saveSettings({}) // clean up
})

test("chat('byok') rejects within timeoutMs on a hanging fetch and names the provider", { timeout: 2000 }, async () => {
  const origFetch = globalThis.fetch
  try {
    globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const e = new Error('aborted')
        e.name = 'AbortError'
        reject(e)
      })
    })
    await assert.rejects(
      () => backend.chat('byok', { messages: [{ role: 'user', content: 'hi' }], timeoutMs: 50, byok: { provider: 'groq', apiKey: 'k' } }),
      /groq|byok|timed out/i
    )
  } finally {
    globalThis.fetch = origFetch
  }
})

test("chat('byok') uses a 60000ms default timer when timeoutMs is unspecified", async () => {
  const origFetch = globalThis.fetch
  const orig = globalThis.setTimeout
  let delay = null
  globalThis.setTimeout = (fn, d) => { delay = d; return orig(fn, d) }
  try {
    globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ choices: [{ message: { content: 'hi' } }] }), text: () => Promise.resolve('') })
    await backend.chat('byok', { messages: [{ role: 'user', content: 'hi' }], byok: { provider: 'groq', apiKey: 'k' } })
    assert.equal(delay, 60000)
  } finally {
    globalThis.setTimeout = orig
    globalThis.fetch = origFetch
  }
})


test("chat('ollama', { timeoutMs }) forwards into the Ollama request's abort timer", async () => {
  const origFetch = globalThis.fetch
  const orig = globalThis.setTimeout
  const delays = []
  globalThis.setTimeout = (fn, d) => { delays.push(d); return orig(fn, d) }
  try {
    globalThis.fetch = fakeFetch
    await backend.chat('ollama', { messages: [{ role: 'user', content: 'hi' }], model: 'm', timeoutMs: 1234 })
    assert.ok(delays.includes(1234), `expected 1234 among scheduled delays, got ${JSON.stringify(delays)}`)
  } finally {
    globalThis.setTimeout = orig
    globalThis.fetch = origFetch
  }
})

// ---------------------------------------------------------------------------
// UNIT 1: KNOWN_MODELS registry, validateModel, pipeline-creation validation
// wiring, and the model fallback chain.
//
// Module-state isolation: backend-selector.js caches the webgpu generator in
// a module-level variable and configure() mutates module-level settings. The
// webgpu tests above already cached a generator on the top-level `backend`
// import, so each new test below gets a FRESH module instance via a
// cache-busting query import (guarantees webgpuGenerator === null and default
// configure state per test), and restores the top-level backend's configure()
// defaults in try/finally so nothing later is poisoned.
// ---------------------------------------------------------------------------

let unit1ImportCounter = 0
async function freshBackend() {
  return import(`../backend-selector.js?unit1-test-${++unit1ImportCounter}`)
}
// Fresh instances share this file's globalThis.window/localStorage/__fakeGen
// stubs; they only need transformersUrl pointed at the fake bundle.
function configureFresh(b) {
  b.configure({ transformersUrl: './tests/fixtures/fake-transformers.mjs' })
}
// Restore the top-level backend to its pre-UNIT-1 defaults (SmolLM2 primary,
// no fallbacks, maxFallbackAttempts 3) so later tests see the original state.
function restoreTopLevelBackend() {
  backend.configure({
    webgpuModel: 'onnx-community/SmolLM2-135M-Instruct-ONNX',
    modelFallbacks: [],
    maxFallbackAttempts: 3,
  })
}

test('validateModel throws on unknown model', () => {
  assert.throws(
    () => backend.validateModel('unknown/model'),
    /Unknown model/
  )
})

test('validateModel throws on unsupported dtype', () => {
  assert.throws(
    () => backend.validateModel('onnx-community/SmolLM2-135M-Instruct-ONNX', 'fp16', 'text-generation'),
    /does not support dtype/
  )
})

test('validateModel throws on task mismatch', () => {
  assert.throws(
    () => backend.validateModel('onnx-community/SmolLM2-135M-Instruct-ONNX', 'q4', 'text-classification'),
    /configured for task/
  )
})

test('validateModel returns true on valid config', () => {
  assert.equal(
    backend.validateModel('onnx-community/SmolLM2-135M-Instruct-ONNX', 'q4', 'text-generation'),
    true
  )
})

test("loadWebgpuGenerator validates before calling pipeline — chat('webgpu') fails fast with the ONNX error", { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  // SmolLM2 is in KNOWN_MODELS (validation passes) but is listed as failing,
  // so the fake bundle's pipeline() throws a raw ONNX Runtime error. The
  // default (empty) fallback chain must surface that error, not hang.
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  try {
    await assert.rejects(
      () => b.chat('webgpu', { messages: [{ role: 'user', content: 'hi' }], timeoutMs: 1000, stallTimeoutMs: 1000 }),
      // After UNIT 2 wiring, the raw ONNX code is replaced by the mapped
      // advice, so the chain-exhausted message carries 'q4 quantization'
      // instead of the raw 'ONNX Runtime error' string. See UNIT 2 below.
      /q4 quantization/
    )
  } finally {
    globalThis.__fakeGen = { mode: 'normal' }
  }
})

test('model fallback chain tries next model — fallback succeeds on webgpu', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  b.configure({
    webgpuModel: 'fail-model',
    modelFallbacks: ['Xenova/distilgpt2'],
    maxFallbackAttempts: 2,
  })
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['fail-model'] }
  try {
    // 'fail-model' fails VALIDATION (not in KNOWN_MODELS) — the chain records
    // the error and advances to 'Xenova/distilgpt2', which is known/valid and
    // succeeds on the webgpu pipeline.
    const result = await b.chat('webgpu', { messages: [{ role: 'user', content: 'hi' }], timeoutMs: 1000, stallTimeoutMs: 1000 })
    assert.equal(result.content, 'hello world')
    assert.equal(result.device, 'webgpu')
  } finally {
    globalThis.__fakeGen = { mode: 'normal' }
  }
})

test('model fallback chain bounded attempts — throws after maxFallbackAttempts, not all fallbacks', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  // 3 fallbacks configured (4-model chain) but maxFallbackAttempts=2 bounds
  // the chain to the first 2 models; all are failing, so exactly 2 attempts.
  b.configure({
    webgpuModel: 'fail-model-1',
    modelFallbacks: ['fail-model-2', 'fail-model-3', 'fail-model-4'],
    maxFallbackAttempts: 2,
  })
  globalThis.__fakeGen = {
    mode: 'normal',
    failingModels: ['fail-model-1', 'fail-model-2', 'fail-model-3', 'fail-model-4'],
  }
  try {
    await assert.rejects(
      () => b.chat('webgpu', { messages: [{ role: 'user', content: 'hi' }], timeoutMs: 1000, stallTimeoutMs: 1000 }),
      (err) => {
        assert.match(err.message, /fallback attempt\(s\) failed/)
        assert.match(err.message, /fail-model-1/)
        assert.match(err.message, /fail-model-2/)
        // Bounded: the third fallback model must NOT appear in the message.
        assert.ok(!err.message.includes('fail-model-3'), 'chain exceeded maxFallbackAttempts: ' + err.message)
        return true
      }
    )
  } finally {
    globalThis.__fakeGen = { mode: 'normal' }
  }
  restoreTopLevelBackend()
})

// ---------------------------------------------------------------------------
// UNIT 1 (PLAN-31): ONNX_ERROR_CODES frozen table + formatOnnxError pure function.
// Seven tests covering known code mapping, extraction from Error/string/number,
// fallback for unknown codes, and table immutability.
// ---------------------------------------------------------------------------

test('ONNX_ERROR_CODES maps 337749000 to heap-size advice', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const advice = b.ONNX_ERROR_CODES[337749000]
  assert.ok(advice.includes('q4 quantization'), 'expected q4 quantization advice')
  assert.ok(advice.includes('WASM heap'), 'expected WASM heap context')
})

test('formatOnnxError maps known code 337749000', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const result = b.formatOnnxError(337749000, 'test/model', 'q4')
  assert.equal(result, b.ONNX_ERROR_CODES[337749000])
})

test('formatOnnxError extracts code from Error message', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const err = new Error('ONNX Runtime error 337749000: model not compatible')
  const result = b.formatOnnxError(err, 'test/model', 'q4')
  assert.ok(result.includes('q4 quantization'), 'expected mapped advice, got: ' + result)
})

test('formatOnnxError extracts code from string', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const result = b.formatOnnxError('ONNX Runtime error 337749000', 'test/model', 'q4')
  assert.ok(result.includes('q4 quantization'), 'expected mapped advice, got: ' + result)
})

test('formatOnnxError falls back for unknown code', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const result = b.formatOnnxError(999999999, 'test/model', 'q4')
  assert.match(result, /Model test\/model failed to initialize \(q4\)/, 'expected fallback message, got: ' + result)
})

test('formatOnnxError handles Error with no code', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const err = new Error('some random error')
  const result = b.formatOnnxError(err, 'test/model', 'q4')
  assert.match(result, /Model test\/model failed to initialize \(q4\): some random error/, 'expected fallback with error text, got: ' + result)
})

test('ONNX_ERROR_CODES is frozen/immutable', async () => {
  const b = await freshBackend()
  configureFresh(b)
  // Assert the export exists and is a real object — catches undefined export
  assert.equal(typeof b.ONNX_ERROR_CODES, 'object')
  assert.notEqual(b.ONNX_ERROR_CODES, null)
  assert.ok(Object.isFrozen(b.ONNX_ERROR_CODES), 'expected ONNX_ERROR_CODES to be frozen')

  // Save the existing value before trying mutations
  const before = b.ONNX_ERROR_CODES[337749000]

  // Assignment to an existing key must throw TypeError (strict mode ESM)
  assert.throws(
    () => { b.ONNX_ERROR_CODES[337749000] = 'x' },
    TypeError
  )

  // Adding a new key must throw TypeError
  assert.throws(
    () => { b.ONNX_ERROR_CODES[42] = 'x' },
    TypeError
  )

  // The existing entry is unchanged; the new key was not added
  assert.equal(b.ONNX_ERROR_CODES[337749000], before)
  assert.equal(b.ONNX_ERROR_CODES[42], undefined)
})

test('ONNX_ERROR_CODES uses official ORT meanings for codes 1-4', async () => {
  const b = await freshBackend()
  configureFresh(b)
  assert.equal(b.ONNX_ERROR_CODES[1], 'ONNX Runtime failure (ORT_FAIL) — check model files exist and are not corrupted.')
  assert.equal(b.ONNX_ERROR_CODES[2], 'Invalid argument (ORT_INVALID_ARGUMENT) — the runtime rejected an input or option; check the dtype, device and generation options for this model.')
  assert.equal(b.ONNX_ERROR_CODES[3], 'File not found (ORT_NO_SUCHFILE) — a model file is missing; check the model ID/path and that all ONNX files downloaded.')
  assert.equal(b.ONNX_ERROR_CODES[4], 'No model loaded (ORT_NO_MODEL) — the model failed to load; check the model ID and that its ONNX weights are available.')
})

test('ONNX_ERROR_CODES has no stale context/OOM/type-error advice', async () => {
  const b = await freshBackend()
  configureFresh(b)
  assert.doesNotMatch(b.ONNX_ERROR_CODES[2], /Context failure|Out of memory|Type error/)
  assert.doesNotMatch(b.ONNX_ERROR_CODES[3], /Context failure|Out of memory|Type error/)
  assert.doesNotMatch(b.ONNX_ERROR_CODES[4], /Context failure|Out of memory|Type error/)
})

// ---------------------------------------------------------------------------
// UNIT 2 (PLAN-31): formatOnnxError wired into loadWebgpuGenerator's
// pipeline-error recording. The fake pipeline throws 'ONNX Runtime error
// 337749000: model not compatible' for failingModels; the mapped message
// ('Model too large for WASM heap. Try q4 quantization...') must replace the
// raw code in the chain-exhausted error, while model context (tried-models
// list) and the fallback wrapper survive.
// ---------------------------------------------------------------------------

test('pipeline failure surfaces mapped ONNX error in chain-exhausted message', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  // Default config: SmolLM2 primary is known/valid, so validation passes and
  // the fake pipeline() throws the raw ONNX code at creation time (webgpu,
  // then wasm). Both catches record formatOnnxError-mapped messages, and the
  // chain-exhausted throw carries the last one.
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  try {
    await assert.rejects(
      () => b.chat('webgpu', { messages: [{ role: 'user', content: 'hi' }], timeoutMs: 1000, stallTimeoutMs: 1000 }),
      (err) => {
        // Mapped advice replaced the raw ONNX code.
        assert.match(err.message, /q4 quantization/, 'expected mapped q4-quantization advice, got: ' + err.message)
        // Chain-exhausted wrapper still present.
        assert.match(err.message, /fallback attempt/, 'expected fallback-attempt wrapper, got: ' + err.message)
        // Raw code must NOT leak through.
        assert.ok(!err.message.includes('337749000'), 'raw ONNX code should be replaced by mapped message, got: ' + err.message)
        // Model context survives via the tried-models list.
        assert.ok(err.message.includes('SmolLM2'), 'expected SmolLM2 in tried-models list, got: ' + err.message)
        return true
      }
    )
  } finally {
    globalThis.__fakeGen = { mode: 'normal' }
  }
})

test('formatOnnxError maps codes 1-4 from number, string, Error and labelled Error', async () => {
  const b = await freshBackend()
  configureFresh(b)
  for (let n = 1; n <= 4; n++) {
    // Number input.
    assert.equal(b.formatOnnxError(n, 'm', 'q4'), b.ONNX_ERROR_CODES[n])
    // Numeric string input.
    assert.equal(b.formatOnnxError(String(n), 'm', 'q4'), b.ONNX_ERROR_CODES[n])
    // Error input with bare numeric message.
    assert.equal(b.formatOnnxError(new Error(String(n)), 'm', 'q4'), b.ONNX_ERROR_CODES[n])
    // Error input with labelled short code.
    assert.equal(b.formatOnnxError(new Error(`ONNX Runtime error ${n}`), 'm', 'q4'), b.ONNX_ERROR_CODES[n])
  }
})

test('formatOnnxError does not map unlabelled short numbers or booleans', async () => {
  const b = await freshBackend()
  configureFresh(b)
  // Bare unlabelled short number inside prose must not map.
  const result1 = b.formatOnnxError(new Error('tried 3 times'), 'm', 'q4')
  assert.match(result1, /failed to initialize \(q4\): tried 3 times/, 'expected fallback for prose, got: ' + result1)
  // Boolean true must not map (old Number(true) would have mapped to code 1).
  const result2 = b.formatOnnxError(true, 'm', 'q4')
  assert.match(result2, /failed to initialize/, 'expected fallback for boolean, got: ' + result2)
})

test('chat surfaces mapped ORT_NO_SUCHFILE advice for Error("ONNX Runtime error 3")', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = {
    mode: 'normal',
    failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'],
    failingError: 'ONNX Runtime error 3',
  }
  try {
    await assert.rejects(
      () => b.chat('webgpu', { messages: [{ role: 'user', content: 'hi' }], timeoutMs: 1000, stallTimeoutMs: 1000 }),
      (err) => {
        // The mapped ORT_NO_SUCHFILE advice must appear at the end.
        assert.ok(err.message.endsWith(b.ONNX_ERROR_CODES[3]), 'expected mapped advice at end, got: ' + err.message)
        // The raw error message must NOT leak through.
        assert.ok(!err.message.includes('ONNX Runtime error 3'), 'raw error leaked, got: ' + err.message)
        return true
      }
    )
  } finally {
    globalThis.__fakeGen = { mode: 'normal' }
  }
})

// ---------------------------------------------------------------------------
// UNIT 1 (PLAN-33): chatWithFallback fallbackFn parameter. Four tests:
//   1. primary succeeds -> fallbackFn not called
//   2. all backends fail -> fallbackFn called, return value returned as-is
//   3. Ollama fallback succeeds -> fallbackFn not called
//   4. all backends fail + fallbackFn throws -> fallbackFn error propagates
// ---------------------------------------------------------------------------

test('chatWithFallback does not call fallbackFn when primary tier succeeds', async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal' }
  let called = false
  const result = await b.chatWithFallback('webgpu', { messages: [{ role: 'user', content: 'hi' }], timeoutMs: 1000, stallTimeoutMs: 1000 }, (args) => {
    called = true
    return { content: 'fallback reply' }
  })
  assert.equal(result.content, 'hello world')
  assert.equal(called, false, 'fallbackFn should not be called when primary succeeds')
})

test('chatWithFallback calls fallbackFn when all backends fail', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  try {
    // No saved settings -> BYOK branch skipped (no apiKey)
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    // /api/tags rejects (Ollama unreachable), other URLs 404 (BYOK fails)
    globalThis.fetch = (url, init) => {
      if (url.includes('/api/tags')) return Promise.reject(new TypeError('Failed to fetch'))
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    const result = await b.chatWithFallback('webgpu', { messages: [{ role: 'user', content: 'hi' }] }, (args) => ({
      content: 'fallback reply',
      _fallbackFrom: 'fallbackFn',
    }))
    assert.equal(result.content, 'fallback reply')
    assert.equal(result._fallbackFrom, 'fallbackFn')
  } finally {
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

test('chatWithFallback does not call fallbackFn when Ollama fallback succeeds', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  try {
    // No saved settings -> BYOK skipped; but Ollama detection succeeds
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    globalThis.fetch = (url, init) => {
      if (url.includes('/api/tags')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ models: [{ name: 'llama3' }] }),
          text: () => Promise.resolve(''),
        })
      }
      if (url.includes('/api/chat')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ message: { content: 'ollama reply' } }),
          text: () => Promise.resolve(''),
        })
      }
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    let called = false
    const result = await b.chatWithFallback('webgpu', { messages: [{ role: 'user', content: 'hi' }], model: 'llama3' }, (args) => {
      called = true
      return { content: 'should not reach' }
    })
    assert.equal(result.content, 'ollama reply')
    assert.equal(called, false, 'fallbackFn should not be called when Ollama fallback succeeds')
  } finally {
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

test('chatWithFallback propagates error when fallbackFn throws', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  try {
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    globalThis.fetch = (url, init) => {
      if (url.includes('/api/tags')) return Promise.reject(new TypeError('Failed to fetch'))
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    await assert.rejects(
      () => b.chatWithFallback('webgpu', { messages: [{ role: 'user', content: 'hi' }] }, () => {
        throw new Error('custom fallback error')
      }),
      /custom fallback error/
    )
  } finally {
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

// ---------------------------------------------------------------------------
// UNIT 2 (PLAN-35): chatByokStream SSE streaming + adapter-level routing.
// These use the freshBackend()/configureFresh()/fetch-stub idiom above and
// restore fetch/localStorage/__fakeGen in finally.
// ---------------------------------------------------------------------------

test('chatByokStream accumulates deltas from SSE with mid-line splits and DONE', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origFetch = globalThis.fetch
  try {
    // Chunks split MID-LINE: first chunk ends inside a JSON value before the
    // newline, proving the string buffer carries the remainder across reads.
    const chunks = [
      'data: {"choices":[{"del',
      'ta":{"content":"Hi"}}]}\n',
      'data: [DONE]\n',
    ]
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    })
    globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, body: stream, text: () => Promise.resolve('') })

    const tokens = []
    const result = await b.chatByokStream({
      messages: [{ role: 'user', content: 'hi' }],
      byok: { provider: 'groq', apiKey: 'test-key' },
      onToken: (t) => tokens.push(t),
    })
    assert.deepEqual(tokens, ['Hi'])
    assert.equal(result.content, 'Hi')
    assert.equal(result.thinking, '')
    assert.deepEqual(result.toolCalls, [])
  } finally {
    globalThis.fetch = origFetch
  }
})

test('chatByokStream stall timeout rejects with backend name', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origFetch = globalThis.fetch
  // Stream that never enqueues and never closes — simulates a stalled server.
  let streamController = null
  const stream = new ReadableStream({
    start(controller) {
      streamController = controller
    },
  })
  try {
    globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, body: stream, text: () => Promise.resolve('') })
    const testPromise = b.chatByokStream({
      messages: [{ role: 'user', content: 'hi' }],
      byok: { provider: 'groq', apiKey: 'test-key' },
      stallTimeoutMs: 50,
    })
    // Promise.race watchdog so a broken impl fails fast instead of hanging.
    const watchdog = new Promise((_, reject) => setTimeout(() => reject(new Error('watchdog: test timed out')), 2000))
    await assert.rejects(Promise.race([testPromise, watchdog]), (err) => {
      assert.match(err.message, /BYOK/)
      assert.match(err.message, /timed out/)
      return true
    })
  } finally {
    globalThis.fetch = origFetch
    if (streamController) {
      try { streamController.close() } catch {}
    }
  }
})

test('chat routes to streaming when onToken supplied (ollama and byok)', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  try {
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    const encoder = new TextEncoder()

    // (a) Ollama: NDJSON stream via chat('ollama', { ..., onToken }).
    // onToken rides inside `args` unchanged — the same pass-through that
    // chatWithFallback relies on (it forwards args untouched to chat()/adapters).
    const ollamaStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('{"message":{"content":"A"},"model":"m"}\n'))
        controller.enqueue(encoder.encode('{"message":{"content":"B"},"model":"m"}\n'))
        controller.close()
      },
    })
    const ollamaTokens = []
    globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, body: ollamaStream, text: () => Promise.resolve('') })
    const result1 = await b.chat('ollama', {
      messages: [{ role: 'user', content: 'hi' }],
      model: 'm',
      onToken: (t) => ollamaTokens.push(t),
    })
    assert.deepEqual(ollamaTokens, ['A', 'B'])
    assert.equal(result1.content, 'AB')

    // (b) BYOK: SSE stream via chat('byok', { ..., onToken }).
    const byokStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"X"}}]}\n'))
        controller.enqueue(encoder.encode('data: [DONE]\n'))
        controller.close()
      },
    })
    const byokTokens = []
    globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, body: byokStream, text: () => Promise.resolve('') })
    const result2 = await b.chat('byok', {
      messages: [{ role: 'user', content: 'hi' }],
      byok: { provider: 'groq', apiKey: 'test-key' },
      onToken: (t) => byokTokens.push(t),
    })
    assert.ok(byokTokens.length >= 1, 'expected at least one byok token')
    assert.equal(result2.content, byokTokens.join(''))
  } finally {
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})
// ---------------------------------------------------------------------------
// UNITS 1+2 (PLAN-7): getModelCatalog, detectRecommendedModel, compareModels
// These follow the existing test idiom (freshBackend()/configureFresh()) and
// restore stubs in finally blocks.
// ---------------------------------------------------------------------------

test('getModelCatalog returns array with correct shape and exactly one recommended', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const catalog = await b.getModelCatalog()
  
  assert.ok(Array.isArray(catalog), 'expected Array')
  assert.equal(catalog.length, Object.keys(b.KNOWN_MODELS).length, 'length matches KNOWN_MODELS key count')
  
  for (const entry of catalog) {
    assert.ok(typeof entry.id === 'string', 'each entry has id')
    assert.ok(typeof entry.size === 'string', 'each entry has size')
    assert.ok(typeof entry.sizeBytes === 'number', 'each entry has sizeBytes')
    assert.ok(Array.isArray(entry.dtype), 'each entry has dtype array')
    assert.ok(typeof entry.task === 'string', 'each entry has task')
    assert.ok(typeof entry.speed === 'string', 'each entry has speed')
    assert.ok(typeof entry.quality === 'string', 'each entry has quality')
    assert.ok(typeof entry.recommended === 'boolean', 'each entry has recommended')
  }
  
  const recommendedCount = catalog.filter(e => e.recommended === true).length
  assert.equal(recommendedCount, 1, 'exactly one recommended===true')
})

test('getModelCatalog dtype arrays are copies', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const catalog = await b.getModelCatalog()
  const originalDtype = [...b.KNOWN_MODELS[catalog[0].id].dtype]
  
  // Mutate the catalog's dtype array
  catalog[0].dtype.push('fp16')
  
  // Registry entry's dtype should be unchanged
  assert.deepEqual(b.KNOWN_MODELS[catalog[0].id].dtype, originalDtype, 'registry dtype unchanged after mutation')
})

test('detectRecommendedModel returns SmolLM2 when WebGPU available', async () => {
  const b = await freshBackend()
  configureFresh(b)
  // Stub navigator.gpu to be available (matches existing WebGPU stub idiom)
  const origNavigator = globalThis.navigator
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: { requestAdapter: () => Promise.resolve({}) } },
      writable: true,
      configurable: true,
    })
    const result = await b.detectRecommendedModel()
    assert.equal(result, 'onnx-community/SmolLM2-135M-Instruct-ONNX')
  } finally {
    globalThis.navigator = origNavigator
  }
})

test('detectRecommendedModel returns SmolLM2 when WebGPU unavailable', async () => {
  const b = await freshBackend()
  configureFresh(b)
  // Stub navigator.gpu to be unavailable (no gpu property)
  const origNavigator = globalThis.navigator
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      writable: true,
      configurable: true,
    })
    const result = await b.detectRecommendedModel()
    // Both device states recommend SmolLM2 — it fits WASM heap fine (see comment in source)
    assert.equal(result, 'onnx-community/SmolLM2-135M-Instruct-ONNX')
  } finally {
    globalThis.navigator = origNavigator
  }
})

test('detectRecommendedModel returns recommended id when requestAdapter throws (caught inside detectWebgpu)', async () => {
  const b = await freshBackend()
  configureFresh(b)
  // Stub navigator.gpu.requestAdapter to throw
  const origNavigator = globalThis.navigator
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: { requestAdapter: () => { throw new Error('test throw') } } },
      writable: true,
      configurable: true,
    })
    const result = await b.detectRecommendedModel()
    // Must return a valid KNOWN_MODELS id, not crash
    assert.ok(Object.keys(b.KNOWN_MODELS).includes(result), 'result is a valid KNOWN_MODELS id')
  } finally {
    globalThis.navigator = origNavigator
  }
})

test('detectRecommendedModel resolves when detectWebgpu itself rejects (navigator missing)', async () => {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    delete globalThis.navigator
    // 'gpu' in navigator throws a ReferenceError outside the inner try/catch
    // at backend-selector.js:148, so detectWebgpu() truly rejects.
    await assert.rejects(backend.detectWebgpu(), ReferenceError)
    const rec = await backend.detectRecommendedModel()
    assert.equal(rec, 'onnx-community/SmolLM2-135M-Instruct-ONNX')
    assert.equal(rec, Object.keys(backend.KNOWN_MODELS).find(id => backend.KNOWN_MODELS[id].recommended))
  } finally {
    if (desc) Object.defineProperty(globalThis, 'navigator', desc)
  }
})

test('compareModels returns correct shape and sizeMB math', () => {
  const b = backend // use top-level backend, not fresh, to test exported function
  const result = b.compareModels(['onnx-community/SmolLM2-135M-Instruct-ONNX'])
  
  assert.ok(Array.isArray(result), 'returns array')
  assert.equal(result.length, 1, 'one entry per model id')
  
  const entry = result[0]
  assert.equal(entry.id, 'onnx-community/SmolLM2-135M-Instruct-ONNX')
  // SmolLM2 is 135MB = 135_000_000 bytes
  assert.equal(entry.sizeMB, 135, 'sizeMB === 135')
  // downloadTimeEstimateSec = Math.round((135e6/5e6)*10)/10 = 27.0
  assert.equal(entry.downloadTimeEstimateSec, 27, 'downloadTimeEstimateSec === 27')
  assert.ok(typeof entry.inferenceSpeed === 'string', 'inferenceSpeed present')
  assert.ok(typeof entry.quality === 'string', 'quality present')
})

test('compareModels throws on unknown id', () => {
  const b = backend
  assert.throws(
    () => b.compareModels(['unknown/model']),
    /Unknown model in catalog/,
    'throws with expected message'
  )
})

test('compareModels rejects inherited Object.prototype keys', () => {
  for (const id of ['toString', 'constructor', '__proto__']) {
    assert.throws(
      () => backend.compareModels([id]),
      { message: `Unknown model in catalog: ${id}` }
    )
  }
})

test('validateModel rejects inherited Object.prototype keys', () => {
  for (const id of ['toString', 'constructor', '__proto__']) {
    assert.throws(
      () => backend.validateModel(id),
      { message: `Unknown model: ${id}. Add it to KNOWN_MODELS or use a known model.` }
    )
  }
})

test('every catalog id passes validateModel', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const catalog = await b.getModelCatalog()
  
  for (const entry of catalog) {
    // validateModel signature: validateModel(modelId, dtype = 'q4', task = 'text-generation')
    // Use the entry's first dtype and task
    assert.doesNotThrow(
      () => b.validateModel(entry.id, entry.dtype[0], entry.task),
      `validateModel passes for ${entry.id}`
    )
  }
})


// ---------------------------------------------------------------------------
// UNITS 1+2 (PLAN-11): preloadModel, isModelCached, clearModelCache
// These follow the freshBackend()/configureFresh() idiom and restore stubs
// in finally blocks. Cache tests fake globalThis.caches with { open, keys, delete }.
// ---------------------------------------------------------------------------

test('preloadModel validates before calling loadPipeline — stub called zero times on unknown model', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const stubCalls = []
  const stubLoader = (...args) => {
    stubCalls.push(args)
    return Promise.resolve({ pipeline: async () => ({}) })
  }
  await assert.rejects(
    () => b.preloadModel('unknown/model', { loadPipeline: stubLoader }),
    /Unknown model/
  )
  assert.equal(stubCalls.length, 0, 'stubLoader must be called zero times when validation fails')
})

test('preloadModel success with stub — calls loadPipeline with correct args and returns true', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const stubCalls = []
  const progressFn = () => {}
  const stubLoader = (modelId, opts) => {
    stubCalls.push({ modelId, opts })
    return Promise.resolve({ pipeline: async () => ({}) })
  }
  const result = await b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', {
    loadPipeline: stubLoader,
    dtype: 'q4',
    progress_callback: progressFn,
  })
  assert.equal(result, true, 'preloadModel returns true on success')
  assert.equal(stubCalls.length, 1, 'stubLoader called exactly once')
  assert.equal(stubCalls[0].modelId, 'onnx-community/SmolLM2-135M-Instruct-ONNX')
  assert.equal(stubCalls[0].opts.dtype, 'q4')
  assert.equal(stubCalls[0].opts.device, 'webgpu')
  assert.equal(stubCalls[0].opts.progress_callback, progressFn)
})

test('isModelCached returns true when cache key includes modelId', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origCaches = globalThis.caches
  try {
    globalThis.caches = {
      open: async () => ({
        keys: async () => [{ url: 'https://example.com/onnx-community/SmolLM2-135M-Instruct-ONNX/model.onnx' }],
      }),
    }
    const result = await b.isModelCached('onnx-community/SmolLM2-135M-Instruct-ONNX')
    assert.equal(result, true)
  } finally {
    if (origCaches) globalThis.caches = origCaches
    else delete globalThis.caches
  }
})

test('isModelCached returns false when cache key does not include modelId', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origCaches = globalThis.caches
  try {
    globalThis.caches = {
      open: async () => ({
        keys: async () => [{ url: 'https://example.com/Xenova/distilgpt2/model.onnx' }],
      }),
    }
    const result = await b.isModelCached('onnx-community/SmolLM2-135M-Instruct-ONNX')
    assert.equal(result, false)
  } finally {
    if (origCaches) globalThis.caches = origCaches
    else delete globalThis.caches
  }
})

test('isModelCached graceful with no caches — returns false', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origCaches = globalThis.caches
  try {
    delete globalThis.caches
    const result = await b.isModelCached('any-model')
    assert.equal(result, false)
  } finally {
    if (origCaches) globalThis.caches = origCaches
  }
})

test('clearModelCache selective — deletes only matching keys, returns count', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origCaches = globalThis.caches
  const fakeKeys = [
    { url: 'https://example.com/onnx-community/SmolLM2-135M-Instruct-ONNX/model.onnx' },
    { url: 'https://example.com/Xenova/distilgpt2/model.onnx' },
  ]
  try {
    globalThis.caches = {
      open: async () => ({
        keys: async () => [...fakeKeys],
        delete: async (key) => {
          const idx = fakeKeys.findIndex(k => k.url === key.url)
          if (idx !== -1) { fakeKeys.splice(idx, 1); return true }
          return false
        },
      }),
    }
    const deleted = await b.clearModelCache('onnx-community/SmolLM2-135M-Instruct-ONNX')
    assert.equal(deleted, 1, 'deleted exactly one key')
    assert.equal(fakeKeys.length, 1, 'one key remains')
    assert.ok(fakeKeys[0].url.includes('distilgpt2'), 'remaining key is distilgpt2')
  } finally {
    if (origCaches) globalThis.caches = origCaches
    else delete globalThis.caches
  }
})

test('clearModelCache all when null — deletes all keys, returns total count', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origCaches = globalThis.caches
  const fakeKeys = [
    { url: 'https://example.com/onnx-community/SmolLM2-135M-Instruct-ONNX/model.onnx' },
    { url: 'https://example.com/Xenova/distilgpt2/model.onnx' },
  ]
  try {
    globalThis.caches = {
      open: async () => ({
        keys: async () => [...fakeKeys],
        delete: async (key) => {
          const idx = fakeKeys.findIndex(k => k.url === key.url)
          if (idx !== -1) { fakeKeys.splice(idx, 1); return true }
          return false
        },
      }),
    }
    const deleted = await b.clearModelCache()
    assert.equal(deleted, 2, 'deleted both keys')
    assert.equal(fakeKeys.length, 0, 'cache keys array is empty')
  } finally {
    if (origCaches) globalThis.caches = origCaches
    else delete globalThis.caches
  }
})

test('clearModelCache graceful with no caches — returns 0, does not throw', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origCaches = globalThis.caches
  try {
    delete globalThis.caches
    const result = await b.clearModelCache('any')
    assert.equal(result, 0, 'returns 0 when no caches')
  } finally {
    if (origCaches) globalThis.caches = origCaches
  }
})

// PLAN-46 UNIT 1: Defects 5 and 6 — input validation and honest deletion counting.

test('clearModelCache("") rejects with TypeError and preserves every cache entry', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origCaches = globalThis.caches
  const fakeKeys = [
    { url: 'https://example.com/onnx-community/SmolLM2-135M-Instruct-ONNX/model.onnx' },
    { url: 'https://example.com/Xenova/distilgpt2/model.onnx' },
  ]
  let openCalls = 0
  try {
    globalThis.caches = {
      open: async () => {
        openCalls++
        return {
          keys: async () => [...fakeKeys],
          delete: async (key) => {
            const idx = fakeKeys.findIndex(k => k.url === key.url)
            if (idx !== -1) { fakeKeys.splice(idx, 1); return true }
            return false
          },
        }
      },
    }
    await assert.rejects(
      () => b.clearModelCache(''),
      (err) => {
        assert.ok(err instanceof TypeError, 'must be TypeError')
        assert.match(err.message, /clearModelCache/)
        return true
      }
    )
    assert.equal(openCalls, 0, 'caches.open must not be called for empty string')
    assert.equal(fakeKeys.length, 2, 'both entries must remain')
  } finally {
    if (origCaches) globalThis.caches = origCaches
    else delete globalThis.caches
  }
})

test('clearModelCache(42) rejects with TypeError', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origCaches = globalThis.caches
  try {
    globalThis.caches = {
      open: async () => ({
        keys: async () => [{ url: 'https://example.com/any/model.onnx' }],
        delete: async () => true,
      }),
    }
    await assert.rejects(
      () => b.clearModelCache(42),
      (err) => {
        assert.ok(err instanceof TypeError, 'must be TypeError')
        assert.match(err.message, /clearModelCache/)
        return true
      }
    )
  } finally {
    if (origCaches) globalThis.caches = origCaches
    else delete globalThis.caches
  }
})

test('clearModelCache(undefined) rejects with TypeError and preserves every cache entry', async () => {
  // REVIEW-46 defect 1: a default parameter turned an explicit undefined into
  // null (clear-everything). Only a truly absent argument may clear all.
  const b = await freshBackend()
  configureFresh(b)
  const origCaches = globalThis.caches
  const fakeKeys = [
    { url: 'https://example.com/onnx-community/SmolLM2-135M-Instruct-ONNX/model.onnx' },
    { url: 'https://example.com/Xenova/distilgpt2/model.onnx' },
  ]
  let openCalls = 0
  try {
    globalThis.caches = {
      open: async () => {
        openCalls++
        return {
          keys: async () => [...fakeKeys],
          delete: async (key) => {
            const idx = fakeKeys.findIndex(k => k.url === key.url)
            if (idx !== -1) { fakeKeys.splice(idx, 1); return true }
            return false
          },
        }
      },
    }
    await assert.rejects(
      () => b.clearModelCache(undefined),
      (err) => {
        assert.ok(err instanceof TypeError, 'must be TypeError')
        assert.match(err.message, /clearModelCache/)
        return true
      }
    )
    assert.equal(openCalls, 0, 'caches.open must not be called for explicit undefined')
    assert.equal(fakeKeys.length, 2, 'both entries must remain')
  } finally {
    if (origCaches) globalThis.caches = origCaches
    else delete globalThis.caches
  }
})

test('clearModelCache returns 0 when cache.delete always resolves false', async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origCaches = globalThis.caches
  try {
    globalThis.caches = {
      open: async () => ({
        keys: async () => [
          { url: 'https://example.com/onnx-community/SmolLM2-135M-Instruct-ONNX/model.onnx' },
        ],
        delete: async () => false,
      }),
    }
    const result = await b.clearModelCache('onnx-community/SmolLM2-135M-Instruct-ONNX')
    assert.equal(result, 0, 'returns 0 when delete reports no real deletion')
  } finally {
    if (origCaches) globalThis.caches = origCaches
    else delete globalThis.caches
  }
})


// ---------------------------------------------------------------------------
// PLAN-46 UNIT 2: Default-loader tests for preloadModel. These exercise the
// dynamic-import branch through the configured fixture, verifying environment
// settings, actual pipeline invocation, progress delivery, failure propagation,
// and subsequent chat reuse. Each test uses freshBackend()+configureFresh(),
// resets globalThis.__fakeGen and clears the fixture's env keys first, then
// restores both in finally.
// ---------------------------------------------------------------------------

// Import the fixture module to get access to its shared env object for reset.
const fixtureModule = await import('../tests/fixtures/fake-transformers.mjs')
const fixtureEnv = fixtureModule.env

function resetFixtureEnv() {
  delete fixtureEnv.allowRemoteModels
  delete fixtureEnv.allowLocalModels
  delete fixtureEnv.localModelPath
}

function resetFakeGen() {
  globalThis.__fakeGen = { mode: 'normal', calls: [], disposed: [] }
}

test('UNIT 2: configured path — preloadModel sets env for local-only loading with nondefault modelPath', async () => {
  resetFixtureEnv()
  resetFakeGen()
  const origCaches = globalThis.caches
  try {
    const b = await freshBackend()
    configureFresh(b)
    b.configure({ modelPath: './custom-models/' })

    // Fake cache holding only a SmolLM2 config.json key
    globalThis.caches = {
      open: async () => ({
        keys: async () => [
          { url: 'https://example.com/onnx-community/SmolLM2-135M-Instruct-ONNX/config.json' }
        ],
      }),
    }

    // isModelCached should be true
    const cached = await b.isModelCached('onnx-community/SmolLM2-135M-Instruct-ONNX')
    assert.equal(cached, true, 'isModelCached returns true with config.json in cache')

    // preloadModel without loadPipeline — uses default loader
    await b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'webgpu' })

    // Verify calls.length is 1
    assert.equal(globalThis.__fakeGen.calls.length, 1, 'pipeline called exactly once')

    // Verify the recorded env snapshot
    const call = globalThis.__fakeGen.calls[0]
    assert.equal(call.env.allowRemoteModels, false, 'allowRemoteModels is false')
    assert.equal(call.env.allowLocalModels, true, 'allowLocalModels is true')
    const expectedLocalPath = new URL('./custom-models/', repoRoot).href
    assert.equal(call.env.localModelPath, expectedLocalPath, 'localModelPath matches configured modelPath')
  } finally {
    resetFixtureEnv()
    delete globalThis.__fakeGen
    if (origCaches) globalThis.caches = origCaches
    else delete globalThis.caches
  }
})

test('UNIT 2: preload then chat — chat reuses preloaded pipeline, calls.length stays 1', async () => {
  resetFixtureEnv()
  resetFakeGen()
  try {
    const b = await freshBackend()
    configureFresh(b)

    // Preload SmolLM2
    await b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'webgpu' })
    assert.equal(globalThis.__fakeGen.calls.length, 1, 'preload builds pipeline once')

    // Chat with webgpu — should reuse the preloaded pipeline
    const result = await b.chat('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 1000,
      stallTimeoutMs: 1000,
    })

    assert.equal(result.content, 'hello world', 'chat returns expected content')
    assert.equal(result.device, 'webgpu', 'chat uses webgpu device')
    // calls.length should still be 1 — chat reused the preloaded pipeline
    assert.equal(globalThis.__fakeGen.calls.length, 1, 'chat reuses preloaded pipeline, no new pipeline call')
    assert.equal(globalThis.__fakeGen.disposed.length, 0, 'reused pipeline must not be disposed')

    // PLAN-46 defect 3: the adopted pipeline must stay alive — a second
    // chat on it still returns the expected reply.
    const result2 = await b.chat('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 1000,
      stallTimeoutMs: 1000,
    })
    assert.equal(result2.content, 'hello world', 'second chat on the reused pipeline still works')
  } finally {
    resetFixtureEnv()
    delete globalThis.__fakeGen
  }
})

test('UNIT 2: repeated preload — calling preload twice with same args leaves calls.length at 1', async () => {
  resetFixtureEnv()
  resetFakeGen()
  try {
    const b = await freshBackend()
    configureFresh(b)

    // Preload SmolLM2 twice
    await b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'webgpu' })
    await b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'webgpu' })

    // calls.length should be 1 — second preload found matching pipeline
    assert.equal(globalThis.__fakeGen.calls.length, 1, 'repeated preload does not build a second pipeline')
  } finally {
    resetFixtureEnv()
    delete globalThis.__fakeGen
  }
})

test('UNIT 2: replacing a preload — preload webgpu then wasm disposes the first pipeline', async () => {
  resetFixtureEnv()
  resetFakeGen()
  try {
    const b = await freshBackend()
    configureFresh(b)

    // Preload with webgpu
    await b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'webgpu' })
    assert.equal(globalThis.__fakeGen.calls.length, 1, 'first preload builds pipeline')

    // Preload with wasm — should dispose the webgpu pipeline and build a new one
    await b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'wasm' })

    // disposed should contain the model id from the first preload
    assert.equal(globalThis.__fakeGen.disposed.length, 1, 'first pipeline disposed')
    assert.equal(globalThis.__fakeGen.disposed[0], 'onnx-community/SmolLM2-135M-Instruct-ONNX', 'disposed model id matches')
    // calls.length should be 2 — second preload built a new pipeline
    assert.equal(globalThis.__fakeGen.calls.length, 2, 'second preload builds a new pipeline')
  } finally {
    resetFixtureEnv()
    delete globalThis.__fakeGen
  }
})

test('UNIT 2 defect 5: chat with non-matching preload disposes the abandoned preloaded pipeline', async () => {
  resetFixtureEnv()
  resetFakeGen()
  try {
    const b = await freshBackend()
    configureFresh(b)

    // Preload SmolLM2 with dtype q4 on webgpu
    await b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'webgpu' })
    assert.equal(globalThis.__fakeGen.calls.length, 1, 'preload builds one pipeline')

    // Point chat at a different modelPath so the preloaded pipeline does not
    // match (localModelPath differs). Chat must build its own pipeline and
    // dispose the abandoned preloaded one instead of leaking it.
    b.configure({ modelPath: './other-models/' })

    const result = await b.chat('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 1000,
      stallTimeoutMs: 1000,
    })
    assert.equal(result.content, 'hello world', 'chat succeeds on the newly built pipeline')
    assert.equal(globalThis.__fakeGen.calls.length, 2, 'chat builds a second pipeline (no reuse on mismatch)')
    assert.equal(globalThis.__fakeGen.disposed.length, 1, 'abandoned preloaded pipeline disposed exactly once')
    assert.equal(globalThis.__fakeGen.disposed[0], 'onnx-community/SmolLM2-135M-Instruct-ONNX', 'disposed model id matches')
  } finally {
    resetFixtureEnv()
    delete globalThis.__fakeGen
  }
})

test('REVIEW-46 defect 2(a): preload after chat holds a pipeline disposes the never-adoptable pipeline', async () => {
  // Case one from the review: chat already holds webgpuGenerator, then
  // preloadModel is called for a DIFFERENT model. That pipeline can never be
  // adopted (loadWebgpuGenerator returns early forever), so it must be
  // disposed instead of kept as an abandoned reference.
  resetFixtureEnv()
  resetFakeGen()
  try {
    const b = await freshBackend()
    configureFresh(b)
    // Chat first: builds and holds the webgpuGenerator.
    const result = await b.chat('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 1000,
      stallTimeoutMs: 1000,
    })
    assert.equal(result.content, 'hello world', 'chat succeeds')
    assert.equal(globalThis.__fakeGen.calls.length, 1, 'chat built one pipeline')
    // Preload a different known model — with chat's pipeline held, this
    // preload can never be adopted.
    const ok = await b.preloadModel('Xenova/distilgpt2', { dtype: 'q8', device: 'webgpu' })
    assert.equal(ok, true, 'preloadModel still reports success')
    assert.equal(globalThis.__fakeGen.calls.length, 2, 'preload built (then disposed) a second pipeline')
    assert.deepEqual(globalThis.__fakeGen.disposed, ['Xenova/distilgpt2'], 'never-adoptable pipeline disposed')
    // Chat's own pipeline is untouched: a second chat call builds nothing new.
    const again = await b.chat('webgpu', {
      messages: [{ role: 'user', content: 'hi again' }],
      timeoutMs: 1000,
      stallTimeoutMs: 1000,
    })
    assert.equal(again.content, 'hello world', 'second chat reuses the held pipeline')
    assert.equal(globalThis.__fakeGen.calls.length, 2, 'no third pipeline built')
  } finally {
    resetFixtureEnv()
    delete globalThis.__fakeGen
  }
})

test('REVIEW-46 defect 2(b)(c): concurrent preload + chat builds the model at most once', async () => {
  // Case two from the review: preload is still running when chat starts.
  // Chat must await the in-flight preload and adopt its pipeline (or the
  // preload's result must be disposed) — never a second silent build.
  resetFixtureEnv()
  resetFakeGen()
  try {
    const b = await freshBackend()
    configureFresh(b)
    // Start the preload WITHOUT awaiting, then immediately chat.
    const preloadPromise = b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'webgpu' })
    const chatPromise = b.chat('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 1000,
      stallTimeoutMs: 1000,
    })
    const [chatResult, preloadOk] = await Promise.all([chatPromise, preloadPromise])
    assert.equal(preloadOk, true, 'preload succeeds')
    assert.equal(chatResult.content, 'hello world', 'chat succeeds')
    // The pipeline must be built exactly once: chat adopted the preload's
    // pipeline, and the single pipeline stays in use by chat (nothing disposed).
    assert.equal(globalThis.__fakeGen.calls.length, 1, 'preload and chat built the model once')
    assert.deepEqual(globalThis.__fakeGen.disposed, [], 'the single pipeline is still in use by chat')
  } finally {
    resetFixtureEnv()
    delete globalThis.__fakeGen
  }
})

test('REVIEW-46 defect 1(a): two concurrent identical preloadModel calls build one pipeline', async () => {
  // Two overlapping identical preloadModel calls (e.g. a React StrictMode
  // effect running twice) both pass the preloaded match check because
  // preloaded is still null while the first build runs. The second call must
  // await the first's in-flight promise (pendingPreload/pendingPreloadKey)
  // instead of racing a second pipeline() call.
  resetFixtureEnv()
  resetFakeGen()
  try {
    const b = await freshBackend()
    configureFresh(b)
    const results = await Promise.all([
      b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'webgpu' }),
      b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'webgpu' }),
    ])
    assert.deepEqual(results, [true, true], 'both concurrent preloads report success')
    assert.equal(globalThis.__fakeGen.calls.length, 1, 'the two concurrent preloads built ONE pipeline')
    assert.deepEqual(globalThis.__fakeGen.disposed, [], 'the single shared pipeline is still in use — nothing disposed')
  } finally {
    resetFixtureEnv()
    delete globalThis.__fakeGen
  }
})

test('REVIEW-46 defect 1(b): preloadModel during an in-flight chat build shares the one pipeline', async () => {
  // chat('webgpu') reaches loadWebgpuGenerator synchronously, so its build is
  // in flight (pendingChatLoad set, webgpuGeneratorInfo still null) when
  // preloadModel is called for the same model. Preload must await the
  // in-flight chat build and re-check webgpuGeneratorInfo, not build a second
  // pipeline concurrently (double download, double GPU memory).
  resetFixtureEnv()
  resetFakeGen()
  try {
    const b = await freshBackend()
    configureFresh(b)
    // Start the chat WITHOUT awaiting it, then immediately preload the same model.
    const chatPromise = b.chat('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 1000,
      stallTimeoutMs: 1000,
    })
    const preloadPromise = b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'webgpu' })
    const [chatResult, preloadOk] = await Promise.all([chatPromise, preloadPromise])
    assert.equal(chatResult.content, 'hello world', 'chat still succeeds via the shared pipeline')
    assert.equal(preloadOk, true, 'preload succeeds')
    assert.equal(globalThis.__fakeGen.calls.length, 1, 'chat and preload built the model ONCE')
  } finally {
    resetFixtureEnv()
    delete globalThis.__fakeGen
  }
})

test('UNIT 2: progress events — callback receives 3 flat events, docs handler works', async () => {
  resetFixtureEnv()
  resetFakeGen()
  try {
    const b = await freshBackend()
    configureFresh(b)

    const events = []
    const progressCallback = (p) => events.push(p)

    await b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', {
      dtype: 'q4',
      device: 'webgpu',
      progress_callback: progressCallback,
    })

    // Should receive 3 flat events
    assert.equal(events.length, 3, 'callback receives 3 events')
    assert.equal(events[0].status, 'initiate', 'first event is initiate')
    assert.equal(events[0].file, 'config.json', 'initiate event has config.json')
    assert.equal(events[1].status, 'progress', 'second event is progress')
    assert.equal(events[1].loaded, 50, 'progress event has loaded=50')
    assert.equal(events[1].total, 100, 'progress event has total=100')
    assert.equal(events[2].status, 'done', 'third event is done')

    // The docs handler (flat, guarded) should work
    const ratios = []
    const docsHandler = p => {
      if (p.status === 'progress' && p.total > 0) ratios.push(p.loaded / p.total)
    }
    for (const e of events) docsHandler(e)
    assert.equal(ratios.length, 1, 'docs handler produces one ratio')
    assert.equal(ratios[0], 0.5, 'ratio is 0.5 (50/100)')
    // REVIEW-46 defect 3: the old assert.throws block here proved only that
    // the FIXTURE's events lack a nested `data` field — a property of the
    // test double, not of production code. The documented-handler check above
    // and the UNIT 3 'documented flat-event progress handler' test already
    // prove progress_callback is forwarded; deleted per review.
  } finally {
    resetFixtureEnv()
    delete globalThis.__fakeGen
  }
})

test('UNIT 2: failure propagation — preload rejects with fixture error when model is in failingModels', async () => {
  resetFixtureEnv()
  globalThis.__fakeGen = {
    mode: 'normal',
    calls: [],
    disposed: [],
    failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'],
    failingError: 'ONNX Runtime error 337749000: model not compatible',
  }
  try {
    const b = await freshBackend()
    configureFresh(b)

    await assert.rejects(
      () => b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', { dtype: 'q4', device: 'webgpu' }),
      /ONNX Runtime error 337749000/,
      'preloadModel rejects with the fixture error message'
    )
    // REVIEW-46 defect 4: the fixture now records pipeline() calls even when
    // the model is failing, so prove the default loader actually attempted
    // pipeline creation (the error came from the loader path, not before it).
    assert.equal(globalThis.__fakeGen.calls.length, 1, 'pipeline() was attempted once')
    assert.equal(globalThis.__fakeGen.calls[0].model, 'onnx-community/SmolLM2-135M-Instruct-ONNX')
  } finally {
    resetFixtureEnv()
    delete globalThis.__fakeGen
  }
})
// lifecycle (started/completed/failed), backend:fallback, inference:token,
// and detection events. All tests subscribe to the SINGLETON events emitter
// (events.js) and unsubscribe in finally; any debugMode touched is reset.
// Emits are purely additive — these tests assert observability only, never
// changed behavior.
// ---------------------------------------------------------------------------

test('chatWithFallback emits tier:selected', async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal' }
  const seen = []
  const listener = (data) => seen.push(data)
  events.on('tier:selected', listener)
  try {
    await b.chatWithFallback('webgpu', { messages: [{ role: 'user', content: 'hi' }], timeoutMs: 1000, stallTimeoutMs: 1000 })
    assert.ok(seen.length >= 1, 'tier:selected should fire at least once')
    assert.ok(['webgpu', 'ollama', 'byok'].includes(seen[0].tier), `tier:selected carries a valid tier, got ${JSON.stringify(seen[0])}`)
    assert.equal(seen[0].tier, 'webgpu', 'the requested tier is the selected one on the success path')
  } finally {
    events.off('tier:selected', listener)
    globalThis.__fakeGen = { mode: 'normal' }
  }
})

test('chatWithFallback emits inference:started + inference:completed on success', async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal' }
  const started = []
  const completed = []
  const startedListener = (data) => started.push(data)
  const completedListener = (data) => completed.push(data)
  events.on('inference:started', startedListener)
  events.on('inference:completed', completedListener)
  try {
    const result = await b.chatWithFallback('webgpu', {
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'there' }],
      timeoutMs: 1000,
      stallTimeoutMs: 1000,
    })
    assert.equal(result.content, 'hello world', 'behavior unchanged by instrumentation')
    assert.equal(started.length, 1, 'inference:started fires exactly once')
    assert.equal(typeof started[0].messageCount, 'number', 'messageCount is a number')
    assert.equal(started[0].messageCount, 2, 'messageCount matches the messages array length')
    assert.ok(!('messages' in started[0]), 'PRIVACY: inference:started must NOT carry the messages array')
    assert.equal(completed.length, 1, 'inference:completed fires exactly once')
    assert.equal(typeof completed[0].durationMs, 'number', 'durationMs is a number')
  } finally {
    events.off('inference:started', startedListener)
    events.off('inference:completed', completedListener)
    globalThis.__fakeGen = { mode: 'normal' }
  }
})

test('chatWithFallback emits inference:failed on throw', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  const failed = []
  const failedListener = (data) => failed.push(data)
  events.on('inference:failed', failedListener)
  try {
    // No saved settings -> BYOK branch skipped (no apiKey).
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    // /api/tags rejects (Ollama unreachable), other URLs 404 (BYOK fails).
    globalThis.fetch = (url, init) => {
      if (url.includes('/api/tags')) return Promise.reject(new TypeError('Failed to fetch'))
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    await assert.rejects(
      () => b.chatWithFallback('webgpu', { messages: [{ role: 'user', content: 'hi' }] }),
      /fallback attempt/
    )
    assert.equal(failed.length, 1, 'inference:failed fires exactly once')
    assert.ok(failed[0].error instanceof Error, 'inference:failed carries the Error')
    assert.equal(failed[0].tier, 'webgpu', 'inference:failed names the tier the call was for')
  } finally {
    events.off('inference:failed', failedListener)
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

test('chatWithFallback emits backend:fallback', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  const fallbacks = []
  const fallbackListener = (data) => fallbacks.push(data)
  events.on('backend:fallback', fallbackListener)
  try {
    // No saved settings; Ollama detection succeeds -> primary 'webgpu' fails,
    // ollama fallback succeeds.
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    globalThis.fetch = (url, init) => {
      if (url.includes('/api/tags')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ models: [{ name: 'llama3' }] }),
          text: () => Promise.resolve(''),
        })
      }
      if (url.includes('/api/chat')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ message: { content: 'ollama reply' } }),
          text: () => Promise.resolve(''),
        })
      }
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    const result = await b.chatWithFallback('webgpu', { messages: [{ role: 'user', content: 'hi' }], model: 'llama3' })
    assert.equal(result.content, 'ollama reply', 'fallback result returned')
    assert.equal(fallbacks.length, 1, 'backend:fallback fires exactly once')
    assert.equal(fallbacks[0].fromTier, 'webgpu', 'fromTier is the failing primary tier')
    assert.equal(fallbacks[0].toTier, 'ollama', 'toTier is the succeeding fallback tier')
    assert.ok(typeof fallbacks[0].reason === 'string' && fallbacks[0].reason.length > 0, 'backend:fallback carries a reason')
  } finally {
    events.off('backend:fallback', fallbackListener)
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

test('chatByokStream emits inference:token', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origFetch = globalThis.fetch
  const tokenEvents = []
  const tokenListener = (data) => tokenEvents.push(data)
  events.on('inference:token', tokenListener)
  try {
    // SSE stream with two content tokens plus the DONE sentinel.
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"He"}}]}\n'))
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"llo"}}]}\n'))
        controller.enqueue(encoder.encode('data: [DONE]\n'))
        controller.close()
      },
    })
    globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, body: stream, text: () => Promise.resolve('') })
    const tokens = []
    const result = await b.chatByokStream({
      messages: [{ role: 'user', content: 'hi' }],
      byok: { provider: 'groq', apiKey: 'test-key' },
      onToken: (t) => tokens.push(t),
    })
    assert.deepEqual(tokens, ['He', 'llo'], 'onToken behavior unchanged')
    assert.equal(tokenEvents.length, 2, 'inference:token fires once per emitted token')
    assert.deepEqual(tokenEvents.map((e) => e.token), ['He', 'llo'], 'each event carries { token }')
    assert.equal(result.content, 'Hello', 'full content still accumulated')
  } finally {
    events.off('inference:token', tokenListener)
    globalThis.fetch = origFetch
  }
})

test('detectBackends emits backend:detection-started + backend:detected', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  const origFetch = globalThis.fetch
  const origNavigator = globalThis.navigator
  const started = []
  const detected = []
  const startedListener = () => started.push(true)
  const detectedListener = (data) => detected.push(data)
  events.on('backend:detection-started', startedListener)
  events.on('backend:detected', detectedListener)
  try {
    // WebGPU unavailable (navigator.gpu absent — existing stub idiom),
    // Ollama reachable via the fake /api/tags fetch.
    Object.defineProperty(globalThis, 'navigator', { value: {}, writable: true, configurable: true })
    globalThis.fetch = (url, init) => {
      if (url.includes('/api/tags')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ models: [{ name: 'm' }] }),
          text: () => Promise.resolve(''),
        })
      }
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    const result = await b.detectBackends('http://127.0.0.1:11434')
    assert.equal(started.length, 1, 'backend:detection-started fires once at entry')
    assert.equal(detected.length, 1, 'backend:detected fires once before return')
    assert.deepEqual(detected[0], { webgpu: result.webgpu, ollama: result.ollama }, 'detected payload matches the real detection summary')
    assert.equal(detected[0].ollama.available, true, 'ollama reported available with the stubbed /api/tags')
    assert.equal(detected[0].webgpu.available, false, 'webgpu reported unavailable with no navigator.gpu')
  } finally {
    events.off('backend:detection-started', startedListener)
    events.off('backend:detected', detectedListener)
    globalThis.fetch = origFetch
    globalThis.navigator = origNavigator
  }
})

// PLAN-40: Prove fallbackFn observability - when fallbackFn throws, inference:failed is emitted
test('chatWithFallback emits inference:failed when fallbackFn itself throws', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  const captured = []
  const listener = (name) => (data) => captured.push([name, data])
  const listeners = {
    'tier:selected': listener('tier:selected'),
    'inference:started': listener('inference:started'),
    'backend:failed': listener('backend:failed'),
    'inference:failed': listener('inference:failed'),
  }
  for (const [name, fn] of Object.entries(listeners)) events.on(name, fn)
  try {
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    globalThis.fetch = (url) => {
      if (url.includes('/api/tags')) return Promise.reject(new TypeError('Failed to fetch'))
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    const hostError = new Error('host fallback exploded')
    await assert.rejects(
      () => b.chatWithFallback('webgpu', { messages: [{ role: 'user', content: 'hi' }], model: 'x' }, async () => {
        throw hostError
      }),
      (err) => {
        assert.equal(err, hostError, 'promise rejects with the exact host error object')
        return true
      }
    )
    const names = captured.map(([n]) => n)
    assert.ok(names.includes('backend:failed'), 'backend:failed should be captured')
    assert.ok(names.includes('inference:failed'), 'inference:failed should be captured')
    const failedEntry = captured.find(([n]) => n === 'inference:failed')
    assert.ok(failedEntry, 'inference:failed entry exists')
    assert.equal(failedEntry[1].error, hostError, 'inference:failed carries the exact host error object')
    assert.equal(failedEntry[1].tier, 'webgpu', 'inference:failed names the requested tier')
  } finally {
    for (const [name, fn] of Object.entries(listeners)) events.off(name, fn)
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

// ---------------------------------------------------------------------------
// REVIEWER DEFECT: cascade continuation via localStorage BYOK settings.
// These two tests exercise the settings?.byok fallback path (backend-selector.js
// line 652) — distinct from the args.byok path used in the tests above.
// They MUST fail when the early-throws at lines 649 and 663 are restored,
// proving they exercise the continuation logic.
// ---------------------------------------------------------------------------

test('chatWithFallback continues to BYOK when ollama fails', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  const captured = []
  const names = ['inference:completed', 'inference:failed', 'backend:failed', 'backend:fallback']
  const listeners = names.map((name) => [name, (data) => captured.push([name, data])])
  for (const [name, fn] of listeners) events.on(name, fn)
  try {
    // BYOK settings stored in localStorage (exercises settings?.byok path)
    const storedSettings = JSON.stringify({
      ollama: { url: 'http://127.0.0.1:11434' },
      byok: { provider: 'openai', apiKey: '***', model: 'gpt-4o-mini', baseUrl: 'http://127.0.0.1:9' },
    })
    globalThis.localStorage = {
      getItem: (k) => (k === 'jsai-backend-settings-v1' ? storedSettings : null),
      setItem: () => {},
      removeItem: () => {},
    }
    globalThis.fetch = (url) => {
      if (url.includes('/api/tags')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'm' }] }), text: () => Promise.resolve('') })
      if (url.includes('/api/chat')) return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('ollama boom') })
      if (url.includes('/chat/completions')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ choices: [{ message: { content: 'byok reply' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }), text: () => Promise.resolve('') })
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    const result = await b.chatWithFallback('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      model: 'm',
    })
    assert.equal(result.content, 'byok reply', 'BYOK result returned')
    assert.equal(result._fallbackFrom, 'webgpu', '_fallbackFrom names the failed primary tier')
    assert.deepEqual(captured.filter(([n]) => n === 'backend:failed').map(([, d]) => d.tier), ['webgpu', 'ollama'], 'backend:failed for webgpu then ollama')
    const fb = captured.filter(([n]) => n === 'backend:fallback')
    assert.equal(fb.length, 1, 'exactly one backend:fallback')
    assert.equal(fb[0][1].fromTier, 'webgpu', 'fallback fromTier is webgpu')
    assert.equal(fb[0][1].toTier, 'byok', 'fallback toTier is byok')
    assert.equal(captured.filter(([n]) => n === 'inference:completed').length, 1, 'inference:completed fires once')
    assert.equal(captured.filter(([n]) => n === 'inference:failed').length, 0, 'inference:failed does not fire')
  } finally {
    for (const [name, fn] of listeners) events.off(name, fn)
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

test('chatWithFallback continues to fallbackFn when ollama and BYOK both fail', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  const captured = []
  const names = ['inference:completed', 'inference:failed', 'backend:failed', 'backend:fallback']
  const listeners = names.map((name) => [name, (data) => captured.push([name, data])])
  for (const [name, fn] of listeners) events.on(name, fn)
  try {
    const storedSettings = JSON.stringify({
      ollama: { url: 'http://127.0.0.1:11434' },
      byok: { provider: 'openai', apiKey: '***', model: 'gpt-4o-mini', baseUrl: 'http://127.0.0.1:9' },
    })
    globalThis.localStorage = {
      getItem: (k) => (k === 'jsai-backend-settings-v1' ? storedSettings : null),
      setItem: () => {},
      removeItem: () => {},
    }
    globalThis.fetch = (url) => {
      if (url.includes('/api/tags')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'm' }] }), text: () => Promise.resolve('') })
      if (url.includes('/api/chat')) return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('ollama boom') })
      if (url.includes('/chat/completions')) return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('byok boom') })
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    const hostResult = { content: 'host fallback' }
    const result = await b.chatWithFallback('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      model: 'm',
    }, async () => hostResult)
    assert.strictEqual(result, hostResult, 'fallbackFn return value returned as-is')
    assert.deepEqual(captured.filter(([n]) => n === 'backend:failed').map(([, d]) => d.tier), ['webgpu', 'ollama', 'byok'], 'backend:failed for all three tiers')
    assert.equal(captured.filter(([n]) => n === 'backend:fallback').length, 0, 'no backend:fallback for fallbackFn (not a tier)')
    assert.equal(captured.filter(([n]) => n === 'inference:completed').length, 1, 'inference:completed fires once on fallbackFn success')
    assert.equal(captured.filter(([n]) => n === 'inference:failed').length, 0, 'inference:failed does not fire')
  } finally {
    for (const [name, fn] of listeners) events.off(name, fn)
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

// ---------------------------------------------------------------------------
// PLAN-40 DEFECT-1 cascade tests: chatWithFallback CONTINUES past failed
// built-in fallbacks (backend-selector.js lines ~649 and ~663). These three
// tests lock that continuation: BYOK success after Ollama failure, fallbackFn
// success after both built-ins fail, and single inference:failed on
// exhaustion. Restoring either early-throw fails at least one of them.
// ---------------------------------------------------------------------------

test('cascade continues after Ollama chat failure: BYOK succeeds and short-circuits the rest', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  const captured = []
  const fetchLog = []
  const names = ['inference:completed', 'inference:failed', 'backend:failed', 'backend:fallback']
  const listeners = names.map((name) => [name, (data) => captured.push([name, data])])
  for (const [name, fn] of listeners) events.on(name, fn)
  let fallbackFnCalls = 0
  try {
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    globalThis.fetch = (url) => {
      fetchLog.push(String(url))
      if (url.includes('/api/tags')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'llama3' }] }), text: () => Promise.resolve('') })
      if (url.includes('/api/chat')) return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('ollama boom') })
      if (url.includes('/chat/completions')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ choices: [{ message: { content: 'byok reply' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }), text: () => Promise.resolve('') })
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    const result = await b.chatWithFallback('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      model: 'llama3',
      byok: { provider: 'openai', apiKey: '***', model: 'gpt-4o-mini', baseUrl: 'http://127.0.0.1:9' },
    }, async () => { fallbackFnCalls++; return { content: 'host fallback reply' } })
    assert.equal(result.content, 'byok reply', 'BYOK result returned as-is')
    assert.equal(result._fallbackFrom, 'webgpu', '_fallbackFrom names the failed primary tier')
    assert.equal(fallbackFnCalls, 0, 'fallbackFn not reached when BYOK succeeds')
    const tagsIdx = fetchLog.findIndex((u) => u.includes('/api/tags'))
    const chatIdx = fetchLog.findIndex((u) => u.includes('/api/chat'))
    const byokIdx = fetchLog.findIndex((u) => u.includes('/chat/completions'))
    assert.ok(tagsIdx >= 0 && chatIdx > tagsIdx && byokIdx > chatIdx, 'request order: detection -> ollama chat -> byok')
    assert.deepEqual(captured.filter(([n]) => n === 'backend:failed').map(([, d]) => d.tier), ['webgpu', 'ollama'], 'backend:failed for webgpu then ollama')
    const fb = captured.filter(([n]) => n === 'backend:fallback')
    assert.equal(fb.length, 1, 'exactly one backend:fallback')
    assert.equal(fb[0][1].fromTier, 'webgpu', 'fallback fromTier is the primary tier')
    assert.equal(fb[0][1].toTier, 'byok', 'fallback toTier is byok')
    assert.equal(captured.filter(([n]) => n === 'inference:completed').length, 1, 'inference:completed fires once')
    assert.equal(captured.filter(([n]) => n === 'inference:failed').length, 0, 'inference:failed does not fire')
  } finally {
    for (const [name, fn] of listeners) events.off(name, fn)
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

test('cascade continues after both built-in fallbacks fail: fallbackFn result is returned as-is', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  const captured = []
  const names = ['inference:completed', 'inference:failed', 'backend:failed', 'backend:fallback']
  const listeners = names.map((name) => [name, (data) => captured.push([name, data])])
  for (const [name, fn] of listeners) events.on(name, fn)
  let fallbackFnCalls = 0
  const hostResult = { content: 'host fallback reply' }
  try {
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    globalThis.fetch = (url) => {
      if (url.includes('/api/tags')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'llama3' }] }), text: () => Promise.resolve('') })
      if (url.includes('/api/chat')) return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('ollama boom') })
      if (url.includes('/chat/completions')) return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('byok boom') })
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    const result = await b.chatWithFallback('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      model: 'llama3',
      byok: { provider: 'openai', apiKey: '***', model: 'gpt-4o-mini', baseUrl: 'http://127.0.0.1:9' },
    }, async () => { fallbackFnCalls++; return hostResult })
    assert.strictEqual(result, hostResult, 'fallbackFn return value returned as-is (same object)')
    assert.equal(fallbackFnCalls, 1, 'fallbackFn called exactly once')
    assert.deepEqual(captured.filter(([n]) => n === 'backend:failed').map(([, d]) => d.tier), ['webgpu', 'ollama', 'byok'], 'backend:failed for all three tiers')
    assert.equal(captured.filter(([n]) => n === 'backend:fallback').length, 0, 'no backend:fallback for fallbackFn (not a tier)')
    assert.equal(captured.filter(([n]) => n === 'inference:completed').length, 1, 'inference:completed fires once on fallbackFn success')
    assert.equal(captured.filter(([n]) => n === 'inference:failed').length, 0, 'inference:failed does not fire on fallbackFn success')
  } finally {
    for (const [name, fn] of listeners) events.off(name, fn)
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

test('all tiers exhausted without fallbackFn: inference:failed fires exactly once and primary error rethrows', { timeout: 5000 }, async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', failingModels: ['onnx-community/SmolLM2-135M-Instruct-ONNX'] }
  const origFetch = globalThis.fetch
  const origSettings = globalThis.localStorage
  const captured = []
  const names = ['inference:completed', 'inference:failed', 'backend:failed', 'backend:fallback']
  const listeners = names.map((name) => [name, (data) => captured.push([name, data])])
  for (const [name, fn] of listeners) events.on(name, fn)
  try {
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    globalThis.fetch = (url) => {
      if (url.includes('/api/tags')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'llama3' }] }), text: () => Promise.resolve('') })
      if (url.includes('/api/chat')) return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('ollama boom') })
      if (url.includes('/chat/completions')) return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('byok boom') })
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })
    }
    let rejected = null
    try {
      await b.chatWithFallback('webgpu', {
        messages: [{ role: 'user', content: 'hi' }],
        model: 'llama3',
        byok: { provider: 'openai', apiKey: '***', model: 'gpt-4o-mini', baseUrl: 'http://127.0.0.1:9' },
      })
    } catch (err) { rejected = err }
    assert.ok(rejected instanceof Error, 'call rejects with the primary error')
    assert.deepEqual(captured.filter(([n]) => n === 'backend:failed').map(([, d]) => d.tier), ['webgpu', 'ollama', 'byok'], 'backend:failed for all three tiers')
    const failed = captured.filter(([n]) => n === 'inference:failed')
    assert.equal(failed.length, 1, 'inference:failed fires exactly once on exhaustion')
    assert.equal(failed[0][1].tier, 'webgpu', 'inference:failed names the requested tier')
    const webgpuFailed = captured.find(([n, d]) => n === 'backend:failed' && d.tier === 'webgpu')
    assert.equal(failed[0][1].error, webgpuFailed[1].error, 'inference:failed carries the SAME primary error object')
    assert.equal(captured.filter(([n]) => n === 'inference:completed').length, 0, 'inference:completed does not fire on exhaustion')
    const byokFailed = captured.find(([n, d]) => n === 'backend:failed' && d.tier === 'byok')
    assert.ok(byokFailed, 'backend:failed{byok} captured')
    assert.strictEqual(rejected._fallbackError, byokFailed[1].error, 'latest _fallbackError is strictly the BYOK failure error object')
  } finally {
    for (const [name, fn] of listeners) events.off(name, fn)
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

// ---------------------------------------------------------------------------
// Issue #28 regression helpers + stall-recovery tests.
// ---------------------------------------------------------------------------

// Walk a full error chain: recursive `.cause` links plus `.details.cause`
// (OllamaClientError wraps transport errors as details.cause, not .cause).
// Cycle-safe and depth-capped so a malformed chain cannot hang the test.
function collectErrorChain(err, seen = new Set(), depth = 0) {
  const chain = []
  if (err == null || typeof err !== 'object' || depth > 64 || seen.has(err)) return chain
  seen.add(err)
  chain.push(err)
  for (const next of [err.cause, err.details?.cause]) {
    if (next != null) chain.push(...collectErrorChain(next, seen, depth + 1))
  }
  return chain
}

const STACK_OVERFLOW_RE = /maximum call stack|call stack size exceeded|stack overflow|too much recursion/i

// A stacked-fallback overflow bug can hide anywhere in the chain — a RangeError
// wrapped inside OllamaClientError.details.cause passes a top-level-only check
// unnoticed. Walk every link and reject any stack-overflow signature.
function assertNoStackOverflowSignature(err, label) {
  const chain = collectErrorChain(err)
  assert.ok(chain.length >= 1, `${label}: expected a non-empty error chain`)
  for (const node of chain) {
    assert.ok(!(node instanceof RangeError),
      `${label}: RangeError found in the error chain: ${node.message}`)
    assert.ok(!STACK_OVERFLOW_RE.test(String(node.message ?? '')),
      `${label}: stack-overflow signature in the error chain: ${node.message}`)
    for (const primitive of [node.cause, node.details?.cause]) {
      if (primitive != null && typeof primitive !== 'object') {
        assert.ok(!STACK_OVERFLOW_RE.test(String(primitive)),
          `${label}: stack-overflow signature in a primitive error cause: ${primitive}`)
      }
    }
  }
  return chain
}

// Pins the walker itself: a RangeError nested under .cause or .details.cause
// MUST be caught, otherwise the chain assertions below would be vacuous.
test('error-chain walker detects RangeError wrapped in .cause and .details.cause', () => {
  const wrappedInCause = new Error('outer')
  wrappedInCause.cause = new RangeError('Maximum call stack size exceeded')
  const wrappedInDetails = new Error('outer')
  wrappedInDetails.details = { cause: new RangeError('Maximum call stack size exceeded') }
  assert.throws(() => assertNoStackOverflowSignature(wrappedInCause, 'synthetic-cause'), /RangeError/)
  assert.throws(() => assertNoStackOverflowSignature(wrappedInDetails, 'synthetic-details'), /RangeError/)
  const clean = new Error('clean outer')
  clean.cause = new TypeError('clean inner')
  assertNoStackOverflowSignature(clean, 'clean chain') // must not throw
})

// Issue #28: single-layer stall recovery.
// A stalled WebGPU tier must fail via the production stallTimeoutMs timer with
// the exact stall-detection marker text, emit backend:failed + backend:fallback,
// and chatWithFallback must hand the caller the FALLBACK backend's result.
// If stall detection were deleted from backend-selector.js, the overall
// timeoutMs (1200ms below) would fire instead and the exact-marker assertion
// would fail — this test cannot pass without the stall path.
test('chatWithFallback recovers from single-layer stall (webgpu → ollama)', { timeout: 8000 }, async () => {
  const origSettings = globalThis.localStorage
  const captured = []
  const names = ['backend:failed', 'backend:fallback', 'inference:completed', 'inference:failed']
  const listeners = names.map((name) => [name, (data) => captured.push([name, data])])
  for (const [name, fn] of listeners) events.on(name, fn)

  // Configure a fake ollama server for the fallback
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, opts) => {
    if (typeof url === 'string' && url.includes('/api/tags')) {
      return { ok: true, json: async () => ({ models: [{ name: 'llama3.2' }] }) }
    }
    if (typeof url === 'string' && url.includes('/api/chat')) {
      return { ok: true, json: async () => ({
        model: 'llama3.2',
        message: { role: 'assistant', content: 'ollama recovery' },
        done: true,
        prompt_eval_count: 10,
        eval_count: 5,
      }) }
    }
    throw new TypeError(`unexpected fetch: ${url}`)
  }

  // localStorage: ollama available with a model
  const settings = { ollama: { url: 'http://127.0.0.1:11434', model: 'llama3.2' } }
  const store = {}
  globalThis.localStorage = {
    getItem: (k) => store[k] ?? null,
    setItem: (k, v) => { store[k] = v },
    removeItem: (k) => { delete store[k] },
  }
  globalThis.localStorage.setItem('jsai-backend-settings-v1', JSON.stringify(settings))

  try {
    // Hang mode with the interrupt flag initialized so the assertion below is
    // meaningful (the stall path must actively STOP generation).
    globalThis.__fakeGen = { mode: 'hang', interrupted: false }

    const result = await backend.chatWithFallback('webgpu', {
      messages: [{ role: 'user', content: 'hi' }],
      stallTimeoutMs: 150,
      timeoutMs: 1200, // overall timeout stays well above the 150ms stall timer
    })

    // The caller receives the FALLBACK backend's result, not the stalled tier's
    assert.strictEqual(result.content, 'ollama recovery')
    assert.strictEqual(result._fallbackFrom, 'webgpu')

    const failedEvents = captured.filter(([name]) => name === 'backend:failed')
    const fallbackEvents = captured.filter(([name]) => name === 'backend:fallback')
    const completedEvents = captured.filter(([name]) => name === 'inference:completed')
    const inferenceFailed = captured.filter(([name]) => name === 'inference:failed')

    // Exactly one tier failed (webgpu); ollama recovered the call.
    assert.strictEqual(failedEvents.length, 1, 'exactly one backend:failed (webgpu only)')
    assert.strictEqual(failedEvents[0][1].tier, 'webgpu', 'first failure is webgpu tier')
    // EXACT stall-detection marker: deleting the stall timer from
    // backend-selector.js makes this 'WebGPU generation timed out after 1200ms'
    // (the overall-timeout message) and this assertion fails.
    assert.strictEqual(
      failedEvents[0][1].error.message,
      'WebGPU generation stalled after 150ms',
      'webgpu failure is the stall-detection error, not the overall timeout'
    )
    assertNoStackOverflowSignature(failedEvents[0][1].error, 'single-layer webgpu failure')
    // The stall path actually STOPPED generation rather than abandoning it.
    assert.strictEqual(globalThis.__fakeGen.interrupted, true, 'stalled generation was interrupted')

    // Exactly one fallback hop: webgpu → ollama.
    assert.strictEqual(fallbackEvents.length, 1, 'exactly one backend:fallback hop')
    assert.strictEqual(fallbackEvents[0][1].fromTier, 'webgpu')
    assert.strictEqual(fallbackEvents[0][1].toTier, 'ollama')

    // Recovery succeeded: completed fires once, failed never fires.
    assert.strictEqual(completedEvents.length, 1, 'inference:completed fires once after recovery')
    assert.strictEqual(inferenceFailed.length, 0, 'inference:failed does not fire when a tier recovers')
  } finally {
    for (const [name, fn] of listeners) events.off(name, fn)
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

// Issue #28: multi-layer stalling fallback.
// WebGPU stalls via the production stall timer, then BOTH fallback tiers stall
// too. The fetch stubs stay PENDING until the PRODUCTION AbortController
// aborts them (short timeoutMs = 800 below), so the real timeout wiring in
// fetchJson/chatByok is what fails each tier — the stub's own timers never
// fire. The fallback chain is iterative (sequential try/catch, not recursive),
// so this must complete without any stack-overflow signature anywhere in the
// error chains. If stall detection were deleted from backend-selector.js, the
// webgpu tier would fail with the overall-timeout message instead and the
// exact-marker assertion below would fail.
test('chatWithFallback handles multi-layer stalling without stack overflow', { timeout: 15000 }, async () => {
  const origSettings = globalThis.localStorage
  const captured = []
  const names = ['backend:failed', 'backend:fallback', 'inference:completed', 'inference:failed']
  const listeners = names.map((name) => [name, (data) => captured.push([name, data])])
  for (const [name, fn] of listeners) events.on(name, fn)

  // Fake fetch: ollama detection succeeds; ollama chat and BYOK stay pending
  // until production code aborts them via the AbortSignal it passes.
  const origFetch = globalThis.fetch
  let ollamaChatCalls = 0
  let byokCalls = 0
  let ollamaChatAborted = false
  let byokAborted = false

  // AbortSignal-aware stub: resolves nothing on its own. Self-firing timers
  // are deliberately NOT used — only the production AbortController firing
  // releases these fetches, so the real timeoutMs/stall logic is exercised.
  const abortableStall = (signal, onAbort) => new Promise((_, reject) => {
    const fire = () => {
      onAbort()
      const err = new Error('The operation was aborted.')
      err.name = 'AbortError'
      reject(err)
    }
    if (!signal) {
      // Production timeout wiring missing — fail loudly instead of hanging.
      reject(new Error('fetch stub called without an AbortSignal from production code'))
      return
    }
    if (signal.aborted) { fire(); return }
    signal.addEventListener('abort', fire, { once: true })
  })

  globalThis.fetch = (url, opts) => {
    // Ollama detection succeeds
    if (typeof url === 'string' && url.includes('/api/tags')) {
      return Promise.resolve({ ok: true, json: async () => ({ models: [{ name: 'llama3.2' }] }) })
    }
    // Ollama chat: pending until the production fetchJson timeout aborts it
    if (typeof url === 'string' && url.includes('/api/chat')) {
      ollamaChatCalls++
      return abortableStall(opts && opts.signal, () => { ollamaChatAborted = true })
    }
    // BYOK: pending until the production chatByok timeout aborts it
    if (typeof url === 'string' && url.includes('/chat/completions')) {
      byokCalls++
      return abortableStall(opts && opts.signal, () => { byokAborted = true })
    }
    throw new TypeError(`unexpected fetch: ${url}`)
  }

  // localStorage: ollama available, byok configured
  const settings = {
    ollama: { url: 'http://127.0.0.1:11434', model: 'llama3.2' },
    byok: { provider: 'groq', apiKey: '***', model: 'llama-3.1-8b-instant' },
  }
  const store = {}
  globalThis.localStorage = {
    getItem: (k) => store[k] ?? null,
    setItem: (k, v) => { store[k] = v },
    removeItem: (k) => { delete store[k] },
  }
  globalThis.localStorage.setItem('jsai-backend-settings-v1', JSON.stringify(settings))

  try {
    // Hang mode with the interrupt flag initialized so the assertion below is
    // meaningful (the stall path must actively STOP generation).
    globalThis.__fakeGen = { mode: 'hang', interrupted: false }

    // chatWithFallback: webgpu stalls → ollama stalls → byok stalls → all fail.
    // timeoutMs is SHORT (800ms) so the production abort timers actually fire
    // against the stuck fetches; the chain is iterative, so this must complete
    // (reject) without any stack-overflow signature.
    let rejected = null
    try {
      await backend.chatWithFallback('webgpu', {
        messages: [{ role: 'user', content: 'hi' }],
        stallTimeoutMs: 150,
        timeoutMs: 800,
      })
    } catch (err) {
      rejected = err
    }

    assert.ok(rejected instanceof Error, 'chatWithFallback rejects when all tiers fail')

    // Exact cascade order: webgpu → ollama → byok, each failing once.
    const failedEvents = captured.filter(([name]) => name === 'backend:failed')
    const failedTiers = failedEvents.map(([, data]) => data.tier)
    assert.deepEqual(failedTiers, ['webgpu', 'ollama', 'byok'], 'all three tiers fail in cascade order')
    const [webgpuFailed, ollamaFailed, byokFailed] = failedEvents.map(([, data]) => data)

    // Each tier fails via the PRODUCTION timeout/stall path with the exact
    // error that path produces — not via the stub's own timers.
    // Deleting stall detection from backend-selector.js makes the webgpu tier
    // fail with 'WebGPU generation timed out after 800ms' and THIS fails.
    assert.strictEqual(
      webgpuFailed.error.message,
      'WebGPU generation stalled after 150ms',
      'webgpu fails via stall detection, not the overall timeout'
    )
    assert.strictEqual(
      ollamaFailed.error.message,
      'Ollama request timed out after 800ms',
      'ollama fails via the production fetchJson timeout'
    )
    assert.strictEqual(ollamaFailed.error.name, 'OllamaClientError', 'ollama timeout is an OllamaClientError')
    assert.ok(String(ollamaFailed.error.details?.url || '').endsWith('/api/chat'),
      'ollama timeout error carries the /api/chat url in details')
    assert.strictEqual(
      byokFailed.error.message,
      'BYOK chat/completions to Groq timed out after 800ms',
      'byok fails via the production chatByok timeout'
    )

    // The stubs only reject when production aborts them — these flags prove
    // the real AbortControllers fired and each backend was attempted once.
    assert.strictEqual(ollamaChatAborted, true, 'production aborted the stuck ollama fetch')
    assert.strictEqual(byokAborted, true, 'production aborted the stuck byok fetch')
    assert.strictEqual(ollamaChatCalls, 1, 'ollama chat attempted exactly once')
    assert.strictEqual(byokCalls, 1, 'byok attempted exactly once')
    assert.strictEqual(globalThis.__fakeGen.interrupted, true, 'stalled webgpu generation was interrupted')

    // No stack overflow ANYWHERE in any tier's error chain — recursive .cause
    // plus .details.cause. A RangeError wrapped inside OllamaClientError
    // details.cause would pass a top-level-only check unnoticed.
    for (const [, failure] of failedEvents) {
      assertNoStackOverflowSignature(failure.error, `backend:failed{${failure.tier}}`)
    }
    assertNoStackOverflowSignature(rejected, 'final rejection')

    // The primary (webgpu) error is what rethrows; the last fallback failure
    // rides along as _fallbackError.
    assert.strictEqual(rejected, webgpuFailed.error, 'the primary webgpu error rethrows')
    assert.strictEqual(rejected._fallbackError, byokFailed.error, '_fallbackError is the last fallback failure')

    // No tier recovered: no backend:fallback event, no inference:completed,
    // and exactly one inference:failed carrying the same primary error object.
    assert.strictEqual(captured.filter(([name]) => name === 'backend:fallback').length, 0,
      'no backend:fallback when every tier fails')
    assert.strictEqual(captured.filter(([name]) => name === 'inference:completed').length, 0,
      'inference:completed does not fire when all tiers fail')
    const failedFinal = captured.filter(([name]) => name === 'inference:failed')
    assert.strictEqual(failedFinal.length, 1, 'exactly one inference:failed at the end')
    assert.strictEqual(failedFinal[0][1].error, rejected, 'inference:failed carries the primary error object')
  } finally {
    for (const [name, fn] of listeners) events.off(name, fn)
    globalThis.__fakeGen = { mode: 'normal' }
    globalThis.fetch = origFetch
    globalThis.localStorage = origSettings
  }
})

// ---------------------------------------------------------------------------
// UNIT 3: Documentation progress handler verification (defect 2)
// ---------------------------------------------------------------------------

test('documented flat-event progress handler works with transformers.js events', async () => {
  const b = await freshBackend()
  configureFresh(b)
  globalThis.__fakeGen = { mode: 'normal', calls: [], disposed: [] }

  // Reset fixture env keys so UNIT 2's importTransformers sets them fresh
  const fixture = await import('../tests/fixtures/fake-transformers.mjs')
  delete fixture.env.allowRemoteModels
  delete fixture.env.allowLocalModels
  delete fixture.env.localModelPath

  const ratios = []
  try {
    // Use the documented handler shape from docs/preloading.md
    await b.preloadModel('onnx-community/SmolLM2-135M-Instruct-ONNX', {
      dtype: 'q4',
      device: 'webgpu',
      progress_callback: (p) => {
        // This is the handler documented in docs/preloading.md:
        if (p.status === 'progress' && p.total > 0) {
          ratios.push(p.loaded / p.total)
        }
      },
    })

    // The fixture emits flat events: initiate, progress, done
    // The progress event has loaded=50, total=100 -> ratio 0.5
    assert.ok(ratios.length >= 1, 'at least one progress ratio recorded')
    assert.equal(ratios[0], 0.5, 'first ratio is 0.5 (50/100)')
  } finally {
    globalThis.__fakeGen = { mode: 'normal' }
  }
})

// REVIEW-46 defect 3: deleted the 'nested progress.data handler throws
// TypeError on flat events' test that lived here. It asserted that a handler
// reading p.data throws on the FIXTURE's flat events — a property of the test
// double, not of production code. The 'documented flat-event progress handler
// works with transformers.js events' test above already proves
// progress_callback is forwarded and consumed correctly.
