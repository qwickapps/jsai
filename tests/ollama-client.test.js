import { test } from 'node:test'
import assert from 'node:assert/strict'

const mod = await import('../ollama-client.js')

test('removed demo helpers are not exported', () => {
  assert.equal(mod.directDecisionFormat, undefined)
  assert.equal(mod.structuredDirectDecision, undefined)
  assert.equal(mod.toolCallDecision, undefined)
})

test('exports OllamaClientError with name and details', () => {
  const err = new mod.OllamaClientError('boom', { foo: 1 })
  assert.equal(err.name, 'OllamaClientError')
  assert.equal(err.message, 'boom')
  assert.equal(err.details.foo, 1)
  assert.ok(err instanceof Error)
})

test('listOllamaModels returns models array via fake fetch', async () => {
  const fakeFetch = (url) => Promise.resolve({
    ok: true,
    json: async () => ({ models: [{ name: 'a' }] }),
  })
  const result = await mod.listOllamaModels('http://x', fakeFetch)
  assert.deepEqual(result, [{ name: 'a' }])
})

test('listOllamaModels throws OllamaClientError when models is not an array', async () => {
  const fakeFetch = () => Promise.resolve({
    ok: true,
    json: async () => ({}),
  })
  await assert.rejects(
    () => mod.listOllamaModels('http://x', fakeFetch),
    mod.OllamaClientError
  )
})

test('chatOllama posts body and maps response', async () => {
  let postedInit = null
  const fakeFetch = (url, init) => {
    postedInit = init
    return Promise.resolve({
      ok: true,
      json: async () => ({ model: 'm', message: { content: 'hi' }, eval_count: 3 }),
    })
  }
  const result = await mod.chatOllama(
    'http://x',
    { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
    fakeFetch
  )
  assert.equal(postedInit.method, 'POST')
  const body = JSON.parse(postedInit.body)
  assert.equal(body.model, 'm')
  assert.ok(Array.isArray(body.messages))
  assert.equal(result.content, 'hi')
  assert.equal(result.outputTokens, 3)
})

test('chatOllama throws without model', async () => {
  const fakeFetch = () => Promise.resolve({ ok: true, json: async () => ({}) })
  await assert.rejects(
    () => mod.chatOllama(
      'http://x',
      { messages: [{ role: 'user', content: 'x' }] },
      fakeFetch
    ),
    mod.OllamaClientError
  )
})

test('ollamaTools maps MCP tool shape to Ollama function-call shape', () => {
  const input = [{ name: 'n', description: 'd', inputSchema: { type: 'object' } }]
  const output = mod.ollamaTools(input)
  assert.deepEqual(output, [
    { type: 'function', function: { name: 'n', description: 'd', parameters: { type: 'object' } } },
  ])
})
// ─── chatOllamaStream tests ──────────────────────────────────────────────────

test('chatOllamaStream accumulates tokens from NDJSON with mid-line splits', async () => {
  // Chunks split MID-LINE: first chunk ends inside a JSON value, second completes line 2
  const chunks = [
    '{"message":{"content":"He',          // mid-line (no newline)
    'llo"}}\n{"message":{"content":"!"},"model":"m"}\n',  // completes line 1, then line 2 with model
  ]
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c))
      controller.close()
    },
  })
  const fakeFetch = () => Promise.resolve({ ok: true, body: stream })

  const tokens = []
  const result = await mod.chatOllamaStream(
    'http://x',
    { model: 'fallback', messages: [{ role: 'user', content: 'hi' }], onToken: (t) => tokens.push(t) },
    fakeFetch
  )

  // onToken is called once per complete JSON line's message.content field.
  // First line yields 'Hello' (split across two stream chunks, proving buffering works).
  // Second line yields '!' with model 'm'.
  assert.deepEqual(tokens, ['Hello', '!'])
  assert.equal(result.content, 'Hello!')
  assert.equal(result.model, 'm')
})

test('chatOllamaStream throws OllamaClientError on malformed JSON line', async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{bad json}\n'))
      controller.close()
    },
  })
  const fakeFetch = () => Promise.resolve({ ok: true, body: stream })

  await assert.rejects(
    () => mod.chatOllamaStream(
      'http://x',
      { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
      fakeFetch
    ),
    /malformed JSON/
  )
})

test('chatOllamaStream stall timeout aborts and rejects', async () => {
  // Stream that never enqueues and never closes
  let streamController = null
  const stream = new ReadableStream({
    start(controller) {
      streamController = controller
      // Never enqueue, never close — simulates a stalled server
    },
  })
  const fakeFetch = () => Promise.resolve({ ok: true, body: stream })

  const testPromise = mod.chatOllamaStream(
    'http://x',
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], stallTimeoutMs: 50 },
    fakeFetch
  )

  // Promise.race watchdog so a broken impl fails fast instead of hanging
  const watchdog = new Promise((_, reject) => setTimeout(() => reject(new Error('watchdog: test timed out')), 2000))

  try {
    await assert.rejects(Promise.race([testPromise, watchdog]), /timed out/)
  } finally {
    // Clean up: close the stream so Node can GC
    if (streamController) {
      try { streamController.close() } catch {}
    }
  }
})
