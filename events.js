/**
 * events.js — lightweight event emitter for host-app observability.
 *
 * Purpose: host apps subscribe to this emitter for logging and analytics
 * (tier selection, inference lifecycle, backend detection, model loading).
 * When `debugMode` is enabled, every emitted event is ALSO captured to the
 * console as `[jsai] <event>: <data>`.
 *
 * Listener-isolation guarantee: emit() wraps EACH listener call in its own
 * try/catch — a throwing host listener can NEVER propagate out of emit()
 * or prevent other listeners from running.
 *
 * Privacy: instrumentation payloads carry only counts/metadata (e.g.
 * `inference:started` sends messageCount), never user message content.
 */

export class JSAIEventEmitter {
  constructor() {
    this.debugMode = false
    this._listeners = {}
  }

  /**
   * Append a listener for `event`. Non-function callbacks are ignored
   * defensively (no throw — a bad subscribe must not break the caller).
   */
  on(event, cb) {
    if (typeof cb !== 'function') return
    if (!this._listeners[event]) this._listeners[event] = []
    this._listeners[event].push(cb)
  }

  /**
   * Remove a listener. No-op if `cb` is not registered for `event`.
   */
  off(event, cb) {
    const list = this._listeners[event]
    if (!list) return
    this._listeners[event] = list.filter((listener) => listener !== cb)
  }

  /**
   * Emit `event` to all registered listeners. Each listener call is wrapped
   * in its own try/catch so a throwing host listener never propagates or
   * stops other listeners. When debugMode is true, the event is ALSO logged
   * to the console AFTER all listeners have run (documented choice).
   */
  emit(event, data) {
    const list = this._listeners[event]
    if (list) {
      for (const cb of [...list]) {
        try {
          cb(data)
        } catch (error) {
          // Listener isolation: swallow per-listener failures.
        }
      }
    }
    if (this.debugMode) {
      console.log('[jsai] ' + event + ':', data)
    }
  }
}

export const events = new JSAIEventEmitter()

/**
 * Enable/disable debug mode on the singleton. When turning on, logs
 * '[jsai] Debug mode enabled' so hosts can confirm capture is active.
 */
export function setDebugMode(enabled) {
  events.debugMode = Boolean(enabled)
  if (events.debugMode) {
    console.log('[jsai] Debug mode enabled')
  }
}

export function getDebugMode() {
  return events.debugMode
}