// @qwickapps/jsai — a narrow, separable in-browser inference resolver.
// The calling app's orchestration code calls chat(tier, ...) and never
// touches a specific backend directly, so orchestration logic is fully
// portable across whichever backend actually ends up running.
//
// Cascade, in order: in-browser WebGPU (no network, no setup) -> local
// Ollama (detected, offered) -> user-supplied API key (Groq/OpenRouter,
// stored in the browser only). There is deliberately no "our hosted LLM"
// tier — a public static page cannot hold a server credential without
// exposing it to everyone who loads the page. A host app that wants a
// server-proxied tier must add it itself, server-side, with its own
// budget/rate-limit controls; this library will not ship one by default.
//
// Every detection result carries WHY, not just whether — capability
// detection failing silently (the same app worked on an 8GB MacBook Air
// and failed on a strictly-better 12GB Lenovo Legion) is the actual
// problem this exists to diagnose, not just work around. See
// docs/availability-vs-capability.md for why capability detection is
// expensive and must not be probed at runtime the way availability is.

import { chatOllama, chatOllamaStream, listOllamaModels, ollamaTools as toOpenAiTools, DEFAULT_OLLAMA_URL } from './ollama-client.js'
// events.js is a zero-dependency leaf module (imports nothing), so this import
// can never create a cycle. Every emit site below is purely additive: the
// emitter wraps EACH listener call in its own try/catch, so a throwing host
// listener can never propagate out of emit() or change control flow here.
import { events } from './events.js'

// Call configure() once, before any other export, to namespace localStorage
// per host app and/or pick a different default WebGPU model. Optional —
// sensible defaults work out of the box for a single-app page whose own
// origin hosts vendor/transformers.min.js and models/ at those paths.
//
// transformersUrl/modelPath are resolved against the HOST PAGE's URL
// (window.location.href), not against this module's own URL — this
// module is commonly loaded cross-origin (e.g. from a CDN), and a plain
// relative import/path here would otherwise resolve against the CDN's
// origin instead of the app's, 404ing on vendor/model assets that only
// exist on the app's own origin.
let SETTINGS_KEY = 'jsai-backend-settings-v1'
let WEBGPU_MODEL = 'onnx-community/SmolLM2-135M-Instruct-ONNX'
let TRANSFORMERS_URL = './vendor/transformers.min.js'
let MODEL_PATH = './models/'
let MODEL_FALLBACKS = []
let MAX_FALLBACK_ATTEMPTS = 3

// Registry of models this library knows how to load and run. Used by
// validateModel() to fail fast on typos/unsupported dtypes before any
// pipeline() call, and by the fallback chain in loadWebgpuGenerator.
export const KNOWN_MODELS = {
  'onnx-community/SmolLM2-135M-Instruct-ONNX': { size: '135M', dtype: ['q4','q8'], task: 'text-generation', requiresChatTemplate: true, sizeBytes: 135_000_000, speed: 'fast', quality: 'medium', recommended: true },
  'Xenova/distilgpt2': { size: '82M', dtype: ['q8'], task: 'text-generation', requiresChatTemplate: false, sizeBytes: 164_000_000, speed: 'medium', quality: 'low', recommended: false }
}

export const ONNX_ERROR_CODES = Object.freeze({
  337749000: 'Model too large for WASM heap. Try q4 quantization or a smaller model.',
  1: 'ONNX Runtime failure (ORT_FAIL) — check model files exist and are not corrupted.',
  2: 'Invalid argument (ORT_INVALID_ARGUMENT) — the runtime rejected an input or option; check the dtype, device and generation options for this model.',
  3: 'File not found (ORT_NO_SUCHFILE) — a model file is missing; check the model ID/path and that all ONNX files downloaded.',
  4: 'No model loaded (ORT_NO_MODEL) — the model failed to load; check the model ID and that its ONNX weights are available.',
})

export function formatOnnxError(err, modelId, dtype) {
  let code = null
  if (typeof err === 'number') {
    code = err
  } else {
    // Extract text from Error or other input before parsing.
    const text = (err instanceof Error) ? err.message : String(err)
    // Check if the entire text is just a number (possibly with whitespace).
    if (/^\s*\d+\s*$/.test(text)) {
      code = Number(text.trim())
    } else {
      // Try to find a 6+ digit code anywhere in the text.
      const match = text.match(/(\d{6,})/)
      if (match) {
        code = parseInt(match[1], 10)
      } else {
        // Try to find a labelled short code (1-2 digits after error/status/code).
        const shortMatch = text.match(/\b(?:error|status|code)\s*(?:code)?\s*[:#=]?\s*(\d{1,2})\b/i)
        if (shortMatch) {
          code = parseInt(shortMatch[1], 10)
        }
      }
    }
  }

  // Use hasOwnProperty to avoid prototype chain lookups.
  if (code !== null && Object.prototype.hasOwnProperty.call(ONNX_ERROR_CODES, code)) {
    return ONNX_ERROR_CODES[code]
  }

  const errStr = err instanceof Error ? err.message : String(err)
  return `Model ${modelId} failed to initialize (${dtype}): ${errStr}`
}

function getKnownModel(modelId) { return Object.hasOwn(KNOWN_MODELS, modelId) ? KNOWN_MODELS[modelId] : undefined }

export function validateModel(modelId, dtype = 'q4', task = 'text-generation') {
  const entry = getKnownModel(modelId)
  if (!entry) throw new Error(`Unknown model: ${modelId}. Add it to KNOWN_MODELS or use a known model.`)
  if (!entry.dtype.includes(dtype)) throw new Error(`Model ${modelId} does not support dtype "${dtype}". Supported: ${entry.dtype.join(', ')}.`)
  if (entry.task !== task) throw new Error(`Model ${modelId} is configured for task "${entry.task}", but requested "${task}".`)
  return true
}

export function configure({ namespace, webgpuModel, transformersUrl, modelPath, modelFallbacks, maxFallbackAttempts } = {}) {
  if (namespace) SETTINGS_KEY = `jsai-backend-settings-${namespace}-v1`
  if (webgpuModel) WEBGPU_MODEL = webgpuModel
  if (transformersUrl) TRANSFORMERS_URL = transformersUrl
  if (modelPath) MODEL_PATH = modelPath
  if (modelFallbacks !== undefined) MODEL_FALLBACKS = modelFallbacks
  if (maxFallbackAttempts !== undefined) MAX_FALLBACK_ATTEMPTS = maxFallbackAttempts
}

let webgpuGenerator = null // lazily loaded transformers.js pipeline
let webgpuModule = null // the vendored transformers.js module namespace — one cached dynamic import, shared with chatWebgpu

// PLAN-46 UNIT 2: shared pipeline state for preload/chat reuse. Both carry
// the shape { modelId, dtype, device, localModelPath, generator }. A preload
// "matches" when modelId, dtype and localModelPath are equal.
let webgpuGeneratorInfo = null // metadata about the current chat pipeline
let preloaded = null           // a pipeline built by preloadModel, reusable by chat

// REVIEW-46 defect 2: the in-flight default-branch preload promise (or null).
// loadWebgpuGenerator awaits it so a chat call that races preloadModel can
// adopt the preload's pipeline instead of racing to build a second one.
let pendingPreload = null
// REVIEW-46 defect 1(a): identity (modelId|dtype|device|localModelPath) of the
// in-flight preload. A second overlapping identical preloadModel call awaits
// pendingPreload instead of racing a second pipeline build.
let pendingPreloadKey = null

// REVIEW-46 defect 1(b): the in-flight chat build promise (set by
// loadWebgpuGenerator). Concurrent chat callers await the SAME promise, and
// preloadModel awaits it before re-checking webgpuGeneratorInfo — one model,
// one pipeline, ever.
let pendingChatLoad = null

// PLAN-46 UNIT 2: import the transformers module and configure its env for
// local-only model loading. Shared by loadWebgpuGenerator and preloadModel's
// default branch so both paths see identical settings (defect 1).
async function importTransformers() {
  webgpuModule = await import(transformersModuleUrl())
  const { env } = webgpuModule
  env.allowRemoteModels = false
  env.allowLocalModels = true
  env.localModelPath = new URL(MODEL_PATH, window.location.href).href
  return webgpuModule
}

// PLAN-46 UNIT 2: dispose a pipeline, guarding for missing dispose method.
async function disposePipeline(g) {
  if (g && typeof g.dispose === 'function') await g.dispose()
}

// ---- settings (tier choice + BYO key) -------------------------------
// localStorage only. A BYO key never leaves the browser except to the
// provider the user chose it for — never logged, never sent to our infra,
// never included in run-metrics payloads (see index.html's metrics.record
// call sites: they pass structured numeric/text fields only, never the
// settings object).

export function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')
  } catch (_) {
    return {}
  }
}

export function saveSettings(settings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
}

export const BYOK_PROVIDERS = {
  groq: { label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', defaultModel: 'llama-3.1-8b-instant' },
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', defaultModel: 'meta-llama/llama-3.1-8b-instruct' },
}

// ---- detection --------------------------------------------------------
// Each result: { available, reason }. reason is always populated, even
// when available is true (e.g. "adapter granted"), so a caller can log why
// a tier was or was not usable on this specific machine.

export async function detectWebgpu() {
  if (!('gpu' in navigator)) return { available: false, reason: 'navigator.gpu is undefined (no WebGPU support in this browser)' }
  try {
    const adapter = await navigator.gpu.requestAdapter()
    if (!adapter) return { available: false, reason: 'navigator.gpu.requestAdapter() returned null (no compatible GPU adapter)' }
    return { available: true, reason: 'GPU adapter granted' }
  } catch (error) {
    return { available: false, reason: `requestAdapter() threw: ${error.message}` }
  }
}

// A hostname counts as "local" when it is a loopback address (or a
// subdomain of .localhost, which browsers resolve to loopback). Used by
// detectOllama to decide whether the page itself is on the same machine
// as the Ollama target.
function isLocalhost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '0.0.0.0' || hostname === '::1' || hostname.endsWith('.localhost')
}

// If the calling page is not served from localhost/a private-network address,
// a fetch to a loopback Ollama URL can fail for two reasons that look
// identical from here: Chrome's Private Network Access policy blocking the
// request before Ollama is ever asked (Ollama's server does not implement
// the preflight response that would allow it; no OLLAMA_ORIGINS setting
// fixes this), or Ollama simply not running on the target machine. Both
// surface as a network-level TypeError wrapped by ollama-client.js. The
// isLikelyPNA field on the detection result is a heuristic for exactly
// that combination — it flags the situation, it does NOT prove a PNA
// block: from a non-local page, "PNA blocked" and "Ollama down" cannot be
// told apart. HTTP-status errors and the request-timeout path are never
// flagged (they carry no TypeError cause). See README "Known limitation".
export async function detectOllama(baseUrl = DEFAULT_OLLAMA_URL) {
  try {
    const models = await listOllamaModels(baseUrl)
    if (!models.length) return { available: false, reason: 'Ollama reachable but has no installed models', models: [], isLikelyPNA: false }
    return { available: true, reason: `Ollama reachable, ${models.length} model(s) installed`, models, isLikelyPNA: false }
  } catch (error) {
    // Tests fake the browser with only window.location.href set, so derive
    // the page hostname by parsing the href (identical to location.hostname
    // in real browsers) instead of reading location.hostname directly.
    let pageIsLocal = false
    try {
      pageIsLocal = isLocalhost(new URL(window.location.href).hostname)
    } catch (_) {
      pageIsLocal = false
    }
    let targetIsLoopback = false
    try {
      targetIsLoopback = isLocalhost(new URL(baseUrl).hostname)
    } catch (_) {
      targetIsLoopback = false
    }
    // ollama-client.js only attaches a .cause for network-level failures
    // (the original TypeError); HTTP-status errors and timeouts have none.
    const isNetworkError = error?.details?.cause instanceof TypeError
    const isLikelyPNA = !pageIsLocal && targetIsLoopback && isNetworkError
    const reason = isLikelyPNA
      ? `Ollama unreachable at ${baseUrl}: cannot tell apart from here whether this is a Private Network Access block or Ollama simply not running — both look identical to this code (see README)`
      : `Ollama unreachable at ${baseUrl}: ${error.message}`
    return { available: false, reason, models: [], isLikelyPNA }
  }
}

export async function detectBackends(ollamaUrl) {
  events.emit('backend:detection-started')
  const [webgpu, ollama] = await Promise.all([detectWebgpu(), detectOllama(ollamaUrl)])
  // Payload carries exactly the detection summary detectBackends really
  // returns — no extra fields invented (BYO-key availability is never
  // probed by detection, so nothing byok-shaped is emitted here).
  events.emit('backend:detected', { webgpu, ollama })
  return { webgpu, ollama }
}

// Auto-pick the best available tier per the cascade order. BYO key is
// never auto-picked — it requires the user to have already entered one.
//
// Emits 'tier:selected' with the chosen tier — this is the one place in the
// module where the auto-selected tier is known (PLAN-8 UNIT 2). When a caller
// picks a tier explicitly, chatWithFallback emits 'tier:selected' for the
// requested tier at its entry instead (see there).
export function pickTier(detection, settings) {
  let tier = null
  if (detection.webgpu.available) tier = 'webgpu'
  else if (detection.ollama.available) tier = 'ollama'
  else if (settings?.byok?.apiKey) tier = 'byok'
  if (tier) events.emit('tier:selected', { tier })
  return tier
}

// ---- WebGPU adapter -----------------------------------------------------

let webgpuActualDevice = null // 'webgpu' or 'wasm' — which one actually initialized, not which was requested

// Resolve the vendored transformers.js URL against the host page's href —
// this module may be loaded cross-origin (e.g. from a CDN), so a plain
// relative path would resolve against the wrong origin.
function transformersModuleUrl() {
  return new URL(TRANSFORMERS_URL, window.location.href).href
}

async function loadWebgpuGenerator(onProgress) {
  if (webgpuGenerator) return webgpuGenerator
  // REVIEW-46 defect 2: if a default-branch preloadModel is still running,
  // await it first — its pipeline may be adoptable below, so chat and preload
  // build the model at most once. A failed preload must not break chat:
  // swallow the error and fall through to the normal build path.
  if (pendingPreload) {
    try { await pendingPreload } catch {}
    if (webgpuGenerator) return webgpuGenerator
  }
  // REVIEW-46 defect 1(b): a chat build is already in flight — concurrent chat
  // callers must await the SAME promise instead of racing a second pipeline
  // build (the model would be downloaded and initialized twice: double GPU
  // memory). The build below runs as one promise stored in pendingChatLoad;
  // the check-to-assignment window is fully synchronous, so no caller can
  // slip between them.
  if (pendingChatLoad) {
    return await pendingChatLoad
  }
  const p = buildWebgpuGenerator(onProgress)
  pendingChatLoad = p
  try {
    return await p
  } finally {
    if (pendingChatLoad === p) pendingChatLoad = null
  }
}

// REVIEW-46 defect 1(b): the chat build, extracted from loadWebgpuGenerator so
// its promise can be stored in pendingChatLoad and shared by concurrent
// callers. Build logic unchanged: shared import + env config, then the
// bounded fallback chain.
async function buildWebgpuGenerator(onProgress) {
  // PLAN-46 UNIT 2: shared import + env config for both preload and chat paths.
  const mod = await importTransformers()
  const { pipeline } = mod

  // Fallback chain: the configured model first, then any modelFallbacks,
  // bounded by maxFallbackAttempts. For each model: validate, then try
  // webgpu pipeline, then wasm pipeline (existing device-fallback logic).
  // A validation failure advances the chain (it might not help a later
  // model), but an invalid configured model with an empty fallback chain
  // still throws before any pipeline() call — fail fast.
  const chain = [WEBGPU_MODEL, ...MODEL_FALLBACKS].slice(0, MAX_FALLBACK_ATTEMPTS)
  const tried = []
  const errors = []
  for (const modelId of chain) {
    tried.push(modelId)
    // Determine the dtype to use: the first dtype the model supports from its
    // registry entry (q4 for SmolLM2, q8 for distilgpt2, etc.). If the model
    // is unknown, validation will throw and we advance.
    const entry = getKnownModel(modelId)
    const dtype = entry ? entry.dtype[0] : 'q4'
    try {
      validateModel(modelId, dtype, 'text-generation')
    } catch (validationError) {
      errors.push(`validation failed for ${modelId}: ${validationError.message}`)
      continue
    }

    // PLAN-46 UNIT 2: reuse a preloaded pipeline when modelId, dtype and
    // localModelPath match. Avoids re-building the pipeline; ownership of
    // the generator moves to webgpuGenerator, so nothing is disposed here.
    const currentLocalPath = new URL(MODEL_PATH, window.location.href).href
    if (preloaded && preloaded.modelId === modelId && preloaded.dtype === dtype && preloaded.localModelPath === currentLocalPath) {
      webgpuGenerator = preloaded.generator
      webgpuActualDevice = preloaded.device
      webgpuGeneratorInfo = { modelId, dtype, device: preloaded.device, localModelPath: currentLocalPath, generator: webgpuGenerator }
      events.emit('model:loading', { modelId, dtype, device: preloaded.device })
      events.emit('model:loaded', { modelId, dtype, device: preloaded.device, actualDevice: webgpuActualDevice })
      preloaded = null
      return webgpuGenerator
    }

    try {
      // UNIT 3 (PLAN-8): announce the pipeline attempt before it starts —
      // 'device' here is the device REQUESTED for this attempt ('webgpu').
      events.emit('model:loading', { modelId, dtype, device: 'webgpu' })
      webgpuGenerator = await pipeline('text-generation', modelId, { dtype, device: 'webgpu', progress_callback: onProgress })
      webgpuActualDevice = 'webgpu'
      // webgpuActualDevice records which device ACTUALLY initialized (#19
      // observability): a 'webgpu' request that genuinely ran on wasm is a
      // silent failure mode worth surfacing, so both fields travel.
      events.emit('model:loaded', { modelId, dtype, device: 'webgpu', actualDevice: webgpuActualDevice })
      webgpuGeneratorInfo = { modelId, dtype, device: 'webgpu', localModelPath: currentLocalPath, generator: webgpuGenerator }
      // PLAN-46 defect 5: a preloaded pipeline that does not match this build
      // is abandoned — dispose it so its resources are not leaked.
      if (preloaded && preloaded.generator !== webgpuGenerator) {
        await disposePipeline(preloaded.generator)
        preloaded = null
      }
      return webgpuGenerator
    } catch (webgpuError) {
      errors.push(`webgpu pipeline failed for ${modelId} (dtype ${dtype}): ${formatOnnxError(webgpuError, modelId, dtype)}`)
      try {
        // Adapter probed available but device init still failed (driver-level) — fall back once, same as before.
        events.emit('model:loading', { modelId, dtype, device: 'wasm' })
        webgpuGenerator = await pipeline('text-generation', modelId, { dtype, device: 'wasm', progress_callback: onProgress })
        webgpuActualDevice = 'wasm'
        events.emit('model:loaded', { modelId, dtype, device: 'wasm', actualDevice: webgpuActualDevice })
        webgpuGeneratorInfo = { modelId, dtype, device: 'wasm', localModelPath: currentLocalPath, generator: webgpuGenerator }
        // PLAN-46 defect 5: same abandonment disposal as the webgpu path.
        if (preloaded && preloaded.generator !== webgpuGenerator) {
          await disposePipeline(preloaded.generator)
          preloaded = null
        }
        return webgpuGenerator
      } catch (wasmError) {
        errors.push(`wasm pipeline failed for ${modelId} (dtype ${dtype}): ${formatOnnxError(wasmError, modelId, dtype)}`)
      }
    }
  }
  // Chain exhausted: throw an error listing every tried model and the last
  // recorded failure, so the caller can diagnose which model/dtype to fix.
  throw new Error(`All ${tried.length} fallback attempt(s) failed [${tried.join(', ')}]. Last error: ${errors[errors.length - 1]}`)
}

// Generation runs through transformers.js v3's streamer contract: the
// generator calls streamer.put(all_input_ids) once first (the prompt —
// must be discarded, not appended), then puts each generated token, then
// streamer.end(). A hang is stopped — not abandoned — via
// InterruptableStoppingCriteria: its _call returns once interrupted, so
// the generation loop breaks and the awaited generator call actually
// resolves. Both timers are cleared on every exit path.
async function chatWebgpu({ messages, maxTokens = 60, onProgress, timeoutMs = 60000, stallTimeoutMs = 20000 }) {
  const generator = await loadWebgpuGenerator(onProgress)
  // The vendored bundle comes from the host app; an older one without
  // InterruptableStoppingCriteria means no timeout support at all — fail
  // loudly before any generation rather than silently hang.
  if (!webgpuModule || typeof webgpuModule.InterruptableStoppingCriteria !== 'function') {
    throw new Error('vendored transformers bundle does not export InterruptableStoppingCriteria — timeout support requires a transformers.js 3.x bundle')
  }
  const stopping = new webgpuModule.InterruptableStoppingCriteria()
  let sawPromptPut = false
  let text = ''
  let lastActivityAt = Date.now()
  let stopReason = null
  const streamer = {
    put(tokenIdsOrText) {
      // The first put() is always the prompt (v3 contract) — discard it.
      if (!sawPromptPut) {
        sawPromptPut = true
        return
      }
      lastActivityAt = Date.now()
      text += typeof tokenIdsOrText === 'string' ? tokenIdsOrText : ''
    },
    end() {},
  }
  const stallInterval = setInterval(() => {
    if (Date.now() - lastActivityAt > stallTimeoutMs) {
      stopReason = 'stalled'
      stopping.interrupt()
      clearInterval(stallInterval)
    }
  }, Math.min(stallTimeoutMs, 250))
  const overallTimer = setTimeout(() => {
    stopReason = 'timed out'
    stopping.interrupt()
  }, timeoutMs)
  const started = performance.now()
  try {
    const out = await generator(messages, { max_new_tokens: maxTokens, do_sample: false, streamer, stopping_criteria: stopping })
    if (stopReason) throw new Error(`WebGPU generation ${stopReason} after ${stopReason === 'stalled' ? stallTimeoutMs : timeoutMs}ms`)
    return {
      content: out[0].generated_text.at(-1).content,
      thinking: '',
      toolCalls: [],
      totalDurationMs: Math.round(performance.now() - started),
      loadDurationMs: 0,
      promptTokens: 0,
      outputTokens: 0,
      // Design requirement from docs/availability-vs-capability.md: which
      // backend actually executed must be observable, not just which tier
      // was selected. 'webgpu' requested but genuinely got 'wasm' (~100x
      // slower) is a real, silent-until-now failure mode this surfaces.
      device: webgpuActualDevice,
    }
  } finally {
    clearInterval(stallInterval)
    clearTimeout(overallTimer)
  }
}

// ---- Ollama adapter -----------------------------------------------------
// Thin pass-through to the existing, already-tested ollama-client.js.
// When onToken is a function, route to chatOllamaStream instead; onToken and
// stallTimeoutMs ride through chat()/chatWithFallback inside `args` untouched.

async function chatOllamaAdapter({ messages, tools, format, maxTokens = 60, model, ollamaUrl, timeoutMs, onToken, stallTimeoutMs }) {
  if (!model) throw new Error('No Ollama model selected')
  // Streaming paths use an inactivity timeout (stallTimeoutMs, default 60000
  // inside chatOllamaStream), NOT the overall timeoutMs, so long generations
  // that keep producing tokens are never killed by a wall-clock budget.
  if (typeof onToken === 'function') {
    return chatOllamaStream(ollamaUrl || DEFAULT_OLLAMA_URL, {
      model,
      messages,
      tools: tools?.length ? toOpenAiTools(tools) : undefined,
      format,
      options: { num_predict: maxTokens },
      keepAlive: '10m',
      onToken,
      stallTimeoutMs,
    })
  }
  return chatOllama(ollamaUrl || DEFAULT_OLLAMA_URL, {
    model,
    messages,
    tools: tools?.length ? toOpenAiTools(tools) : undefined,
    format,
    options: { num_predict: maxTokens },
    keepAlive: '10m',
    timeoutMs,
  })
}

// ---- BYO-key adapter (Groq / OpenRouter, OpenAI-compatible) -------------
// format (JSON-schema constrained decoding) is Ollama-specific and not
// honored here — same graceful-degrade-to-plain-text the app already
// relies on for direct-agent failures, and it's a real, measured data
// point per the project's own methodology, not a hidden gap.

async function chatByok({ messages, tools, maxTokens = 60, byok, timeoutMs = 60000, onToken, stallTimeoutMs, fetchImpl = fetch }) {
  // Streaming path: when onToken is a function, delegate to chatByokStream
  // below. The non-streaming path below stays byte-identical to before.
  if (typeof onToken === 'function') {
    return chatByokStream({ messages, tools, maxTokens, byok, timeoutMs, stallTimeoutMs, onToken, fetchImpl })
  }
  if (!byok?.apiKey) throw new Error('No API key configured for the selected provider')
  const provider = BYOK_PROVIDERS[byok.provider] || { baseUrl: byok.baseUrl }
  const baseUrl = byok.baseUrl || provider.baseUrl
  const model = byok.model || provider.defaultModel
  const started = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let res
  try {
    res = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${byok.apiKey}` },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages,
        max_tokens: maxTokens,
        temperature: 0,
        tools: tools?.length ? toOpenAiTools(tools) : undefined,
      }),
    })
  } catch (error) {
    if (error.name === 'AbortError') throw new Error(`BYOK chat/completions to ${provider.label || byok.provider} timed out after ${timeoutMs}ms`)
    throw error
  } finally {
    clearTimeout(timer)
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`${provider.label || byok.provider} chat/completions -> HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
  }
  const data = await res.json()
  const choice = data.choices?.[0]?.message
  return {
    content: choice?.content || '',
    thinking: '',
    toolCalls: (choice?.tool_calls || []).map((tc) => ({ function: { name: tc.function?.name, arguments: tc.function?.arguments } })),
    totalDurationMs: Math.round(performance.now() - started),
    loadDurationMs: 0,
    promptTokens: data.usage?.prompt_tokens || 0,
    outputTokens: data.usage?.completion_tokens || 0,
  }
}

// Streaming BYO chat: same endpoint/headers/body resolution as chatByok, with
// `stream: true` and SSE (server-sent events) response parsing. Same
// partial-line buffering pattern as UNIT 1's chatOllamaStream: a string buffer
// across reader.read() iterations, split on '\n', complete lines processed,
// remainder carried, buffer flushed at done.
//
// stallTimeoutMs (default 60000) is an INACTIVITY timeout that resets on every
// chunk — not the overall timeoutMs — so long generations that keep producing
// deltas are never killed by a wall-clock budget. It is implemented by racing
// reader.read() against the abort signal (same readWithStallGuard approach as
// chatOllamaStream), which also works with stubbed ReadableStreams that have
// no connection to the AbortController.
export async function chatByokStream({ messages, tools, maxTokens = 60, byok, timeoutMs = 60000, stallTimeoutMs = 60000, onToken, fetchImpl = fetch }) {
  if (!byok?.apiKey) throw new Error('No API key configured for the selected provider')
  const provider = BYOK_PROVIDERS[byok.provider] || { baseUrl: byok.baseUrl }
  const baseUrl = byok.baseUrl || provider.baseUrl
  const model = byok.model || provider.defaultModel
  const started = performance.now()
  const controller = new AbortController()
  let res
  try {
    res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${byok.apiKey}` },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages,
        max_tokens: maxTokens,
        temperature: 0,
        tools: tools?.length ? toOpenAiTools(tools) : undefined,
        stream: true,
      }),
    })
  } catch (error) {
    if (error.name === 'AbortError') throw new Error(`BYOK chat/completions to ${provider.label || byok.provider} timed out after ${timeoutMs}ms`)
    throw error
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`${provider.label || byok.provider} chat/completions -> HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
  }

  // Streaming tool-call fragments (delta.tool_calls) are out of scope for
  // this streaming path — toolCalls is always returned as [].
  const toolCalls = []
  let fullContent = ''

  const reader = res.body.getReader()
  const decoder = new TextDecoder()

  const processLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed) return // skip blank lines (SSE keep-alives / separators)
    if (trimmed === 'data: [DONE]') return // end-of-stream sentinel
    if (!trimmed.startsWith('data: ')) return
    let chunk
    try {
      chunk = JSON.parse(trimmed.slice(6))
    } catch (error) {
      throw new Error(`BYOK stream: malformed JSON line: ${trimmed}`)
    }
    const delta = chunk.choices?.[0]?.delta
    const content = delta?.content
    if (typeof content === 'string' && content.length > 0) {
      if (typeof onToken === 'function') onToken(content)
      // UNIT 2 (PLAN-8): observability only — the token is emitted for host
      // logging/analytics; the onToken call above is the behavior path.
      events.emit('inference:token', { token: content })
      fullContent += content
    }
  }

  // Race the read against abort so the stall timeout fires even with stubbed
  // ReadableStreams that have no connection to the AbortController.
  const readWithStallGuard = () => {
    return new Promise((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        if (!settled) { settled = true; reject(new DOMException('The operation was aborted.', 'AbortError')) }
      }
      controller.signal.addEventListener('abort', onAbort, { once: true })
      reader.read().then(
        (r) => { if (!settled) { settled = true; controller.signal.removeEventListener('abort', onAbort); resolve(r) } },
        (e) => { if (!settled) { settled = true; controller.signal.removeEventListener('abort', onAbort); reject(e) } }
      )
    })
  }

  let stallTimer = null
  const resetStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      controller.abort()
      reader.cancel().catch(() => {})
    }, stallTimeoutMs)
  }
  const clearStallTimer = () => {
    if (stallTimer) { clearTimeout(stallTimer); stallTimer = null }
  }

  try {
    resetStallTimer()
    let buffer = ''
    let done = false
    while (!done) {
      const { value, done: readerDone } = await readWithStallGuard()
      done = readerDone
      if (!done) {
        resetStallTimer() // inactivity timer resets on every chunk
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() // carry partial-line remainder
        for (const line of lines) processLine(line)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) processLine(buffer) // flush trailing partial line
    clearStallTimer()
  } catch (error) {
    clearStallTimer()
    try { reader.cancel().catch(() => {}) } catch {}
    if (error.name === 'AbortError') {
      throw new Error(`BYOK stream timed out after ${stallTimeoutMs}ms`)
    }
    throw error
  }

  return {
    content: fullContent, // empty stream -> content ''
    thinking: '',
    toolCalls, // streaming tool-call fragments are out of scope
    totalDurationMs: Math.round(performance.now() - started),
    loadDurationMs: 0,
    // Usage tokens are not sent in SSE deltas without include_usage — out of
    // scope, reported as 0 like the other streaming paths.
    promptTokens: 0,
    outputTokens: 0,
  }
}

// ---- unified dispatch -----------------------------------------------------

// No change needed here: tiers dispatch to the adapters (chatOllamaAdapter /
// chatByok), which branch to their stream variants when args.onToken is a
// function. chatWithFallback also passes `args` through unchanged to
// chat()/adapters, so onToken rides along untouched. WebGPU already streams
// natively via its streamer — no change.
export async function chat(tier, args) {
  if (tier === 'webgpu') return chatWebgpu(args)
  if (tier === 'ollama') return chatOllamaAdapter(args)
  if (tier === 'byok') return chatByok(args)
  throw new Error(`Unknown or unavailable backend tier: ${tier}`)
}

// Settings shape: { ollama?: { url, model }, byok?: { provider, apiKey, model, baseUrl } }
// fallbackFn (optional): host-app-supplied last resort when every built-in
// tier fails. Called with `args` only when primary AND all built-in
// fallbacks are exhausted; its return value is returned as-is. Defaults to
// null, so existing two-arg calls are unaffected.
export async function chatWithFallback(tier, args = {}, fallbackFn = null) {
  // UNIT 2 (PLAN-8): this is the site where the requested tier is known —
  // 'resolveBackend()' does not exist under that name; the tier arrives as
  // chatWithFallback's first argument (auto-picked tiers come from
  // pickTier(), which emits its own 'tier:selected' when it chooses).
  events.emit('tier:selected', { tier })
  // PRIVACY: emit messageCount ONLY — never the messages array. Debug-mode
  // console logging must not dump user content to the console.
  events.emit('inference:started', { tier, messageCount: args.messages?.length ?? 0 })
  const startedAt = Date.now()
  try {
    const result = await chat(tier, args)
    // tokenCount when cheaply available: adapters report promptTokens/
    // outputTokens from the backend response (WebGPU streaming reports 0/0 —
    // its generator exposes no usage data; the field is still emitted so
    // hosts can rely on the shape). content token-count would be a proxy,
    // not a real token count, so usage fields win where present.
    const tokenCount = (result?.promptTokens ?? 0) + (result?.outputTokens ?? 0)
    events.emit('inference:completed', { durationMs: Date.now() - startedAt, tokenCount })
    return result
  } catch (primaryError) {
    // Every tier that fails on the way out is reported individually.
    events.emit('backend:failed', { tier, error: primaryError })
    const settings = loadSettings()
    const ollamaUrl = settings?.ollama?.url || DEFAULT_OLLAMA_URL
    const detection = await detectOllama(ollamaUrl)
    if (detection.available) {
      const model = args.model || settings?.ollama?.model // caller's explicit model wins over saved settings
      try {
        const result = await chatOllamaAdapter({ ...args, model, ollamaUrl })
        events.emit('backend:fallback', { reason: 'primary tier failed', fromTier: tier, toTier: 'ollama' })
        result._fallbackFrom = tier
        events.emit('inference:completed', { durationMs: Date.now() - startedAt, tokenCount: (result?.promptTokens ?? 0) + (result?.outputTokens ?? 0) })
        return result
      } catch (fallbackError) {
        events.emit('backend:failed', { tier: 'ollama', error: fallbackError })
        primaryError._fallbackError = fallbackError
        // Continue to BYOK check (do not throw yet)
      }
    }
    const byok = (args.byok?.apiKey ? args.byok : settings?.byok) // caller's explicit byok wins
    if (byok?.apiKey) {
      try {
        const result = await chatByok({ ...args, byok })
        events.emit('backend:fallback', { reason: 'primary tier failed', fromTier: tier, toTier: 'byok' })
        result._fallbackFrom = tier
        events.emit('inference:completed', { durationMs: Date.now() - startedAt, tokenCount: (result?.promptTokens ?? 0) + (result?.outputTokens ?? 0) })
        return result
      } catch (fallbackError) {
        events.emit('backend:failed', { tier: 'byok', error: fallbackError })
        primaryError._fallbackError = fallbackError
        // Continue to fallbackFn check (do not throw yet)
      }
    }
    if (fallbackFn) {
      // Host-supplied last resort: falls through to a non-built-in tier, so
      // no 'backend:fallback' is emitted for it (fromTier/toTier name tiers;
      // fallbackFn is not a tier). A throw from fallbackFn would otherwise
      // escape without any 'inference:failed' — the emit below (line ~677)
      // lives past every rethrow path, so a host observer would never learn
      // the inference failed (PLAN-40 UNIT 1).
      try {
        const result = await fallbackFn(args)
        events.emit('inference:completed', { durationMs: Date.now() - startedAt })
        return result
      } catch (fallbackFnError) {
        events.emit('inference:failed', { error: fallbackFnError, tier })
        throw fallbackFnError
      }
    }
    // The whole call threw — every path above rethrows the primary error
    // after recording its backend:failed, so this is the single exit that
    // means "inference failed".
    events.emit('inference:failed', { error: primaryError, tier })
    throw primaryError
  }
}

// ---- Model catalog helpers (UNITS 1+2, PLAN-7) --------------------------
// These three functions expose the KNOWN_MODELS registry to host apps for
// UI display, model picker integration, and size/speed comparisons.

/**
 * Returns the full model catalog as an array with copied dtype arrays.
 * Exactly one entry has recommended===true (the SmolLM2 model).
 * dtype arrays are copied so mutating a returned entry's dtype cannot alter KNOWN_MODELS.
 * KNOWN_MODELS is not frozen — it remains a plain mutable object.
 */
export async function getModelCatalog() {
  const recommendedId = await detectRecommendedModel()
  return Object.entries(KNOWN_MODELS).map(([id, meta]) => ({
    id,
    size: meta.size,
    sizeBytes: meta.sizeBytes,
    dtype: [...meta.dtype], // copy: isolates the registry's dtype array from callers
    task: meta.task,
    speed: meta.speed,
    quality: meta.quality,
    recommended: id === recommendedId,
  }))
}

/**
 * Detects and returns the recommended model ID. Currently returns the same
 * model (SmolLM2) regardless of WebGPU availability, because SmolLM2 q4
 * (~135MB) fits comfortably in WASM heap (see ONNX error code 337749000).
 * 
 * The detection result affects dtype choice by the host, not the model id:
 * a host might choose q4 vs q8 based on device capability, but the model
 * recommendation itself is state-independent. If detectWebgpu() throws,
 * we treat that as "unavailable" and still return the recommended model.
 */
export async function detectRecommendedModel() {
  try {
    await detectWebgpu()
  } catch (_) {
    // Treat throw as unavailable — same result either way
  }
  // Return the id whose registry entry has recommended===true
  return Object.keys(KNOWN_MODELS).find(id => KNOWN_MODELS[id].recommended)
}

/**
 * Compares multiple models by size and estimated download time.
 * Useful for host-app model picker UIs. downloadTimeEstimateSec assumes
 * ~5MB/s network throughput (rough estimate, not a guarantee).
 * 
 * @param {string[]} modelIds - Array of model IDs from KNOWN_MODELS
 * @returns {Array<{id: string, sizeMB: number, downloadTimeEstimateSec: number, inferenceSpeed: string, quality: string}>}
 * @throws {Error} if any modelId is not in KNOWN_MODELS
 */
export function compareModels(modelIds) {
  return modelIds.map(id => {
    const meta = getKnownModel(id)
    if (!meta) throw new Error(`Unknown model in catalog: ${id}`)
    
    // Rough download estimate: sizeBytes / (5MB/s) with 1 decimal precision
    const downloadTimeEstimateSec = Math.round((meta.sizeBytes / 5_000_000) * 10) / 10
    
    return {
      id,
      sizeMB: Math.round(meta.sizeBytes / 1e6),
      downloadTimeEstimateSec,
      inferenceSpeed: meta.speed,
      quality: meta.quality,
    }
  })
}

// ---- Model preloading and cache inspection (UNITS 1+2, PLAN-11) ----------

const TRANSFORMERS_CACHE_NAME = 'transformers-cache'

/**
 * Preload a model pipeline without blocking app startup. Validates first, then
 * loads via injectable loadPipeline (test seam) or default transformers.js import.
 * The default path shares chat's local-only env settings and its loaded pipeline,
 * so a subsequent chat call reuses the preloaded pipeline instead of rebuilding.
 * Pipelines are disposed when replaced or abandoned.
 * 
 * NO timeout in v1: pipeline build is not abortable mid-download — a watchdog would
 * only mask progress, as transformers.js does not expose an abort mechanism for the
 * download phase itself. The progress_callback receives flat event objects from
 * Transformers.js (status: initiate, download, progress, done, ready; loaded, total
 * and progress appear on 'progress' events).
 * 
 * @param {string} modelId - Model identifier from KNOWN_MODELS
 * @param {Object} opts - Configuration
 * @param {string} [opts.dtype='q4'] - Quantization dtype to use
 * @param {string} [opts.device] - Device preference (defaults to 'webgpu')
 * @param {Function} [opts.progress_callback] - Flat callback for download progress
 * @param {Function} [opts.loadPipeline] - Injectable test seam (same pattern as fetchImpl)
 * @returns {Promise<boolean>} true on success, throws on validation or load error
 */
export async function preloadModel(modelId, opts = {}) {
  const { dtype = 'q4', device, progress_callback, loadPipeline } = opts
  // Validate FIRST — throws before any loader work if model/dtype unknown
  validateModel(modelId, dtype, 'text-generation')
  
  if (loadPipeline) {
    // Test seam: injected loader (same convention as fetchImpl injection)
    // Stays unchanged — keeps nothing, builds nothing (defect 3 fix).
    await loadPipeline(modelId, { dtype, device: device || 'webgpu', progress_callback })
  } else {
    const device_ = device || 'webgpu'
    const currentLocalPath = new URL(MODEL_PATH, window.location.href).href

    // REVIEW-46 defect 1(b): a chat build is in flight — await it, then the
    // webgpuGeneratorInfo check below re-runs before any build: chat may have
    // completed (or adopted) the very model this preload wants. A failed chat
    // build must not break preload: swallow the error and fall through.
    if (pendingChatLoad) {
      try { await pendingChatLoad } catch {}
    }

    // PLAN-46 UNIT 2: check if we already have a matching pipeline.
    // "Matches" when modelId, dtype and localModelPath are equal.
    // If webgpuGeneratorInfo matches (chat already loaded this model), return true.
    if (webgpuGeneratorInfo && webgpuGeneratorInfo.modelId === modelId &&
        webgpuGeneratorInfo.dtype === dtype && webgpuGeneratorInfo.localModelPath === currentLocalPath) {
      return true
    }
    // If preloaded matches with the same device, return true without building.
    if (preloaded && preloaded.modelId === modelId && preloaded.dtype === dtype &&
        preloaded.localModelPath === currentLocalPath && preloaded.device === device_) {
      return true
    }

    // REVIEW-46 defect 1(a): two overlapping identical preloadModel calls (e.g.
    // a React StrictMode effect running twice) both pass the checks above —
    // preloaded is still null while the first build runs — and would each call
    // pipeline(). The second call awaits the first's in-flight promise instead.
    // The key covers model, dtype, device and local path, so a genuinely
    // different configuration is NOT deduplicated.
    const key = modelId + '|' + dtype + '|' + device_ + '|' + currentLocalPath
    if (pendingPreload && pendingPreloadKey === key) {
      await pendingPreload
      return true
    }

    // REVIEW-46 defect 2(b): the build is wrapped in an inner async function so
    // a concurrent chat call can await it via pendingPreload and adopt the
    // pipeline instead of racing to build a second one.
    async function run() {
      // Build the pipeline via the shared import (configures env for local-only).
      const mod = await importTransformers()
      const { pipeline } = mod
      const generator = await pipeline('text-generation', modelId, { dtype, device: device_, progress_callback })

      // REVIEW-46 defect 2(a): chat already holds a pipeline — this preload can
      // never be adopted (loadWebgpuGenerator returns early forever). Dispose
      // it immediately instead of keeping a reference nothing will ever use.
      if (webgpuGenerator) {
        await disposePipeline(generator)
        return
      }

      // Dispose the old preloaded pipeline if it exists and is different.
      if (preloaded && preloaded.generator !== generator) {
        await disposePipeline(preloaded.generator)
      }

      // Store the new result in preloaded.
      preloaded = { modelId, dtype, device: device_, localModelPath: currentLocalPath, generator }
    }
    const p = run()
    pendingPreload = p
    pendingPreloadKey = key
    try {
      await p
    } finally {
      if (pendingPreload === p) {
        pendingPreload = null
        pendingPreloadKey = null
      }
    }
  }
  
  return true
}

/**
 * Check if a model is cached in Cache Storage. Transformers.js's browser build
 * opens and populates the 'transformers-cache' Cache Storage entry itself, so
 * these helpers inspect and delete its default entries. This does NOT touch the
 * HTTP cache, filesystem or custom caches, or pipelines already loaded in memory.
 * 
 * @param {string} modelId - Model identifier to check
 * @returns {Promise<boolean>} true if any cache key includes modelId (a hint, not
 *   readiness — any matching entry returns true, even a partial cache), false otherwise
 */
export async function isModelCached(modelId) {
  if (!globalThis.caches) return false // graceful: Node and browsers without Cache Storage
  const cache = await caches.open(TRANSFORMERS_CACHE_NAME)
  const keys = await cache.keys()
  return keys.some(key => key.url.includes(modelId))
}

/**
 * Clear model cache entries. When modelId provided, deletes only keys including it;
 * when null — or when called with no argument at all — deletes all. An explicit
 * `undefined`, an empty string or any non-string throws a TypeError: a default
 * parameter would turn `clearModelCache(maybeUnset)` into a destructive clear-all.
 * Never throws on missing cache (debug utility).
 *
 * @param {string|null} [modelId] - Model to clear, or null/no-argument for all
 * @returns {Promise<number>} Count of deleted keys
 */
export async function clearModelCache(...args) {
  // REVIEW-46 defect 1: only a truly absent argument means "clear everything".
  // `clearModelCache(undefined)` (e.g. an unset host variable) must throw, not
  // wipe the whole cache.
  const modelId = args.length === 0 ? null : args[0]
  if (modelId !== null && (typeof modelId !== 'string' || modelId === '')) throw new TypeError('clearModelCache: modelId must be a non-empty string or null')
  if (!globalThis.caches) return 0 // debug utility: never throws
  const cache = await caches.open(TRANSFORMERS_CACHE_NAME)
  const keys = await cache.keys()
  
  let deleted = 0
  const toDelete = modelId === null ? keys : keys.filter(key => key.url.includes(modelId))
  
  for (const key of toDelete) {
    if (await cache.delete(key)) deleted++
  }
  
  return deleted
}
