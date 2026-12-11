// Fake transformers.js v3 module used by tests/backend-selector.test.js.
// Mirrors the parts of the real vendored bundle that backend-selector.js
// exercises: `env`, `pipeline()`, and `InterruptableStoppingCriteria`.
// TextStreamer is deliberately NOT exported -- backend-selector.js only
// destructures `{ pipeline, env }` and accesses InterruptableStoppingCriteria
// as a property, so nothing imports TextStreamer as a named export.
//
// Mode is read from globalThis.__fakeGen.mode AT CALL TIME (not at pipeline()
// time) so the module-level cached generator respects mode switches between
// tests that reload nothing.

export const env = {}

export class InterruptableStoppingCriteria {
  constructor() {
    this.interrupted = false
  }

  interrupt() {
    this.interrupted = true
  }
}

export async function pipeline(task, model, opts) {
  // failingModels mode: models listed in globalThis.__fakeGen.failingModels
  // throw here, simulating a raw ONNX Runtime failure at pipeline-creation
  // time (before any generator call). Read at pipeline() call time so
  // tests can switch modes without reloading this module.
  const failingModels = globalThis.__fakeGen && globalThis.__fakeGen.failingModels
  if (failingModels && failingModels.includes(model)) {
    throw new Error((globalThis.__fakeGen && globalThis.__fakeGen.failingError) || 'ONNX Runtime error 337749000: model not compatible')
  }
  // The real pipeline is async; the returned generator is what chatWebgpu awaits.
  return async function generate(messages, genOpts) {
    // transformers.js v3 contract: the first streamer.put() is the prompt --
    // backend-selector.js discards it. Emit it exactly once.
    genOpts.streamer.put('PROMPT')

    const mode = globalThis.__fakeGen && globalThis.__fakeGen.mode

    if (mode === 'hang') {
      // Hang forever until the stopping criteria is interrupted -- proves the
      // timeout path actually STOPS generation rather than abandoning it.
      while (!genOpts.stopping_criteria.interrupted) {
        await new Promise((r) => setTimeout(r, 10))
      }
      globalThis.__fakeGen.interrupted = true
      const accumulated = ''
      return [{ generated_text: [...messages, { role: 'assistant', content: accumulated }] }]
    }

    // mode 'normal' (and any unknown mode): happy path with two streamed tokens.
    genOpts.streamer.put('hello')
    genOpts.streamer.put(' world')
    genOpts.streamer.end()
    await new Promise((r) => setTimeout(r, 5))
    return [{ generated_text: [...messages, { role: 'assistant', content: 'hello world' }] }]
  }
}

