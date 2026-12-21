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
//
// PLAN-46 UNIT 2: when globalThis.__fakeGen exists, pipeline() records each
// call ({task, model, opts, env: {...env}}) into __fakeGen.calls, delivers
// flat progress events to opts.progress_callback (the real Transformers.js
// v3 callback shape — there is no nested `data` object), and attaches a
// dispose() to the returned generator that records into __fakeGen.disposed.
// Every feature is opt-in on __fakeGen, so tests that only use
// { mode: 'normal' } are unaffected.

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
  // PLAN-46 UNIT 2: opt-in call recording. Snapshot `env` by value so later
  // mutations cannot rewrite a record made earlier. REVIEW-46 defect 4: the
  // recording runs BEFORE the failingModels check below — the old comment
  // claimed failing attempts were recorded, but the throw ran first. Now a
  // failing attempt is recorded too, so tests can prove pipeline() was
  // actually attempted.
  const fakeGen = globalThis.__fakeGen
  if (fakeGen && Array.isArray(fakeGen.calls)) {
    fakeGen.calls.push({ task, model, opts, env: { ...env } })
  }
  // failingModels mode: models listed in globalThis.__fakeGen.failingModels
  // throw here, simulating a raw ONNX Runtime failure at pipeline-creation
  // time (before any generator call). Read at pipeline() call time so
  // tests can switch modes without reloading this module.
  const failingModels = globalThis.__fakeGen && globalThis.__fakeGen.failingModels
  if (failingModels && failingModels.includes(model)) {
    throw new Error((globalThis.__fakeGen && globalThis.__fakeGen.failingError) || 'ONNX Runtime error 337749000: model not compatible')
  }
  // PLAN-46 UNIT 2: opt-in flat progress events. Transformers.js v3 passes
  // the callback a FLAT object per event ({ status, name, file, ... }) —
  // there is no nested `data` field. Order mirrors the hub download path:
  // initiate -> progress -> done, with loaded/total/progress only on
  // 'progress' events.
  if (fakeGen && Array.isArray(fakeGen.calls) && typeof opts.progress_callback === 'function') {
    opts.progress_callback({ status: 'initiate', name: model, file: 'config.json' })
    opts.progress_callback({ status: 'progress', name: model, file: 'onnx/model_q4.onnx', loaded: 50, total: 100, progress: 50 })
    opts.progress_callback({ status: 'done', name: model, file: 'onnx/model_q4.onnx' })
  }
  // PLAN-46 UNIT 2: the returned generator carries a dispose() method so
  // the backend's disposePipeline guard (typeof g.dispose === 'function')
  // finds it. When a test set __fakeGen.disposed, the dispose records the
  // model id there; otherwise it is a no-op.
  // PLAN-46 defect 2: track disposal so a disposed generator throws when
  // used — tests can then catch chat running on a disposed pipeline.
  let isDisposed = false
  const gen = async function generate(messages, genOpts) {
    if (isDisposed) throw new Error('generator used after dispose')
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
      if (globalThis.__fakeGen) globalThis.__fakeGen.interrupted = true
      return [{ generated_text: [...messages, { role: 'assistant', content: '' }] }]
    }

    // mode 'normal' (and any unknown mode): happy path with two streamed tokens.
    genOpts.streamer.put('hello')
    genOpts.streamer.put(' world')
    genOpts.streamer.end()
    await new Promise((r) => setTimeout(r, 5))
    return [{ generated_text: [...messages, { role: 'assistant', content: 'hello world' }] }]
  }

  gen.dispose = async () => {
    isDisposed = true
    const dg = globalThis.__fakeGen
    if (dg && Array.isArray(dg.disposed)) dg.disposed.push(model)
  }

  return gen
}