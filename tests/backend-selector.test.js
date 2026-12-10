import { test } from 'node:test'
import assert from 'node:assert/strict'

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
      /ONNX Runtime error/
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
