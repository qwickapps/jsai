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