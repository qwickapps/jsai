import { test } from 'node:test'
import assert from 'node:assert/strict'

const mod = await import('../events.js')

test('on/emit delivers data to listener', () => {
  const emitter = new mod.JSAIEventEmitter()
  let received = null
  emitter.on('test', (data) => { received = data })
  emitter.emit('test', { foo: 42 })
  assert.deepEqual(received, { foo: 42 })
})

test('off removes listener', () => {
  const emitter = new mod.JSAIEventEmitter()
  let called = 0
  const cb = () => { called++ }
  emitter.on('test', cb)
  emitter.off('test', cb)
  emitter.emit('test')
  assert.equal(called, 0)
})

test('emit isolates throwing listener', () => {
  const emitter = new mod.JSAIEventEmitter()
  let secondCalled = 0
  emitter.on('test', () => { throw new Error('boom') })
  emitter.on('test', () => { secondCalled++ })
  emitter.emit('test')
  assert.equal(secondCalled, 1)
})

test('debugMode logs to console', () => {
  const emitter = new mod.JSAIEventEmitter()
  emitter.debugMode = true
  const originalLog = console.log
  let captured = null
  try {
    console.log = (...args) => { captured = args }
    emitter.emit('event', { x: 1 })
    assert.ok(captured)
    assert.equal(captured[0], '[jsai] event:')
    assert.deepEqual(captured[1], { x: 1 })
  } finally {
    console.log = originalLog
  }
})

test('setDebugMode(true) logs and reflects state', () => {
  const originalLog = console.log
  let captured = null
  try {
    console.log = (...args) => { captured = args }
    mod.setDebugMode(true)
    assert.ok(captured)
    assert.equal(captured[0], '[jsai] Debug mode enabled')
    assert.equal(mod.getDebugMode(), true)
  } finally {
    console.log = originalLog
    mod.setDebugMode(false)
  }
})

test('getDebugMode defaults to false', () => {
  assert.equal(mod.getDebugMode(), false)
})