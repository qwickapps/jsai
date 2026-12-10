#!/bin/bash
set -euo pipefail

# Standalone verification script for UNIT 2:
# 1. BYOK hang → abort → 'timed out' rejection under 500ms watchdog
# 2. Ollama timeoutMs=1234 forwarded to scheduled setTimeout delay

cd "$(dirname "$0")/.."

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
    // TEST 1: BYOK hang → abort → 'timed out' rejection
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
        console.error('FAIL: BYOK rejection did not contain \"timed out\":', err.message)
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

