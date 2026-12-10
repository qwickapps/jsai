// events.js is a zero-dependency leaf module (imports nothing) — no cycle
// is possible with this import. Emitting is purely additive; the emitter
// isolates throwing listeners per-call.
import { events } from './events.js'

export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434'

export class OllamaClientError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'OllamaClientError'
    this.details = details
  }
}

function endpoint(baseUrl, path) {
  return `${String(baseUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, '')}${path}`
}

async function fetchJson(url, init, fetchImpl, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchImpl(url, { ...init, signal: controller.signal })
  } catch (error) {
    if (error.name === 'AbortError') throw new OllamaClientError(`Ollama request timed out after ${timeoutMs}ms`, { url })
    throw new OllamaClientError(`Cannot reach local Ollama at ${new URL(url).origin}: ${error.message}`, { url, cause: error })
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new OllamaClientError(`Ollama ${new URL(url).pathname} -> HTTP ${response.status}${detail ? `: ${detail.slice(0, 240)}` : ''}`, { url, status: response.status })
  }
  return response.json()
}

export async function listOllamaModels(baseUrl = DEFAULT_OLLAMA_URL, fetchImpl = fetch) {
  const result = await fetchJson(endpoint(baseUrl, '/api/tags'), { method: 'GET' }, fetchImpl, 5000)
  if (!Array.isArray(result.models)) throw new OllamaClientError('Ollama /api/tags did not return a models array')
  return result.models
}

export async function preloadOllamaModel(baseUrl, model, fetchImpl = fetch) {
  if (!model) throw new OllamaClientError('An Ollama model name is required')
  const result = await fetchJson(
    endpoint(baseUrl, '/api/chat'),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: false, keep_alive: '10m' }),
    },
    fetchImpl,
    300000
  )
  return {
    model: result.model || model,
    loadDurationMs: Math.round((result.load_duration || 0) / 1e6),
    totalDurationMs: Math.round((result.total_duration || 0) / 1e6),
  }
}

export function ollamaModelLabel(model) {
  const details = [model.details?.parameter_size, model.details?.quantization_level].filter(Boolean).join(' · ')
  return details ? `${model.name} — ${details}` : model.name
}

export async function chatOllama(baseUrl, request, fetchImpl = fetch) {
  if (!request?.model) throw new OllamaClientError('An Ollama model name is required')
  if (!Array.isArray(request.messages) || !request.messages.length) throw new OllamaClientError('Ollama chat requires at least one message')

  const body = {
    model: request.model,
    messages: request.messages,
    stream: false,
    options: { temperature: 0, ...(request.options || {}) },
  }
  if (request.tools?.length) body.tools = request.tools
  if (request.format) body.format = request.format
  if (request.keepAlive !== undefined) body.keep_alive = request.keepAlive

  const result = await fetchJson(
    endpoint(baseUrl, '/api/chat'),
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    fetchImpl,
    request.timeoutMs || 300000
  )

  return {
    model: result.model || request.model,
    content: result.message?.content || '',
    thinking: result.message?.thinking || '',
    toolCalls: result.message?.tool_calls || [],
    totalDurationMs: Math.round((result.total_duration || 0) / 1e6),
    loadDurationMs: Math.round((result.load_duration || 0) / 1e6),
    promptTokens: result.prompt_eval_count || 0,
    outputTokens: result.eval_count || 0,
    raw: result,
  }
}

export async function chatOllamaStream(baseUrl, request, fetchImpl = fetch) {
  if (!request?.model) throw new OllamaClientError('An Ollama model name is required')
  if (!Array.isArray(request.messages) || !request.messages.length) throw new OllamaClientError('Ollama chat requires at least one message')

  const url = endpoint(baseUrl, '/api/chat')
  const body = {
    model: request.model,
    messages: request.messages,
    stream: true,
    options: { temperature: 0, ...(request.options || {}) },
  }
  if (request.tools?.length) body.tools = request.tools
  if (request.format) body.format = request.format
  if (request.keepAlive !== undefined) body.keep_alive = request.keepAlive

  const controller = new AbortController()
  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
  } catch (error) {
    throw new OllamaClientError(`Cannot reach local Ollama at ${new URL(url).origin}: ${error.message}`, { url, cause: error })
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new OllamaClientError(`Ollama ${new URL(url).pathname} -> HTTP ${response.status}${detail ? `: ${detail.slice(0, 240)}` : ''}`, { url, status: response.status })
  }

  let loadDurationMs = 0
  let totalDurationMs = 0
  let promptTokens = 0
  let outputTokens = 0
  let modelName = request.model
  let thinking = ''
  const toolCalls = []
  const rawChunks = []
  let fullContent = ''

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const stallTimeoutMs = request.stallTimeoutMs || 60000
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

  const processLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let chunk
    try {
      chunk = JSON.parse(trimmed)
    } catch (error) {
      throw new OllamaClientError(`Ollama stream: malformed JSON line: ${trimmed}`, { cause: error })
    }
    if (typeof chunk.model === 'string') modelName = chunk.model
    const content = chunk.message?.content
    if (typeof content === 'string' && content.length > 0) {
      if (typeof request.onToken === 'function') request.onToken(content)
      // UNIT 2 (PLAN-8): observability only — the onToken call above is the
      // behavior path; this emit carries the token for host logging.
      events.emit('inference:token', { token: content })
      fullContent += content
    }
    if (typeof chunk.message?.thinking === 'string') thinking = chunk.message.thinking
    if (Array.isArray(chunk.message?.tool_calls)) toolCalls.push(...chunk.message.tool_calls)
    if (chunk.prompt_eval_count !== undefined) promptTokens = chunk.prompt_eval_count
    if (chunk.eval_count !== undefined) outputTokens = chunk.eval_count
    if (chunk.total_duration !== undefined) totalDurationMs = Math.round(chunk.total_duration / 1e6)
    if (chunk.load_duration !== undefined) loadDurationMs = Math.round(chunk.load_duration / 1e6)
    rawChunks.push(chunk)
  }

  // Race the read against abort so stall timeout works even with stubbed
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

  try {
    resetStallTimer()
    let buffer = ''
    let done = false
    while (!done) {
      const { value, done: readerDone } = await readWithStallGuard()
      done = readerDone
      if (!done) {
        resetStallTimer()
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop()
        for (const line of lines) processLine(line)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) processLine(buffer)
    clearStallTimer()
  } catch (error) {
    clearStallTimer()
    try { reader.cancel().catch(() => {}) } catch {}
    if (error.name === 'AbortError') {
      throw new OllamaClientError(`Ollama stream timed out after ${stallTimeoutMs}ms`, { url, stallTimeoutMs })
    }
    throw error
  }

  return {
    model: modelName,
    content: fullContent,
    thinking,
    toolCalls,
    totalDurationMs,
    loadDurationMs,
    promptTokens,
    outputTokens,
    raw: rawChunks.length === 1 ? rawChunks[0] : rawChunks,
  }
}

export function ollamaTools(mcpTools) {
  return mcpTools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description || '',
      parameters: tool.inputSchema || { type: 'object', properties: {} },
    },
  }))
}
