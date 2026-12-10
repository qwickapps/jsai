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
