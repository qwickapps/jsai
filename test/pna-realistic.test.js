/**
 * Tests for PNA detection with realistic browser errors
 * Browsers give generic TypeError, not the DevTools console message
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

describe('PNA detection (realistic browser errors)', () => {
  let originalLocation

  beforeEach(() => {
    originalLocation = global.location
  })

  afterEach(() => {
    Object.defineProperty(global, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true
    })
    vi.restoreAllMocks()
  })

  it('should detect likely PNA on hosted page with generic fetch error', async () => {
    // Simulate hosted page (not localhost)
    Object.defineProperty(global, 'location', {
      value: {
        hostname: 'myapp.com',
        href: 'https://myapp.com'
      },
      writable: true,
      configurable: true
    })

    // Browser gives generic "Failed to fetch" for PNA-blocked requests
    global.fetch = vi.fn().mockRejectedValue(
      new TypeError('Failed to fetch')
    )

    // Import the detection function
    const { detectOllama } = await import('../backend-selector.js')
    const result = await detectOllama('http://127.0.0.1:11434')
    
    // Should detect as likely PNA based on context (hosted page + loopback URL)
    expect(result.available).toBe(false)
    expect(result.isLikelyPNA).toBe(true)
    expect(result.reason).toContain('likely blocked by Chrome Private Network Access')
  })

  it('should not claim PNA for localhost page', async () => {
    // Simulate localhost page
    Object.defineProperty(global, 'location', {
      value: {
        hostname: 'localhost',
        href: 'http://localhost:3000'
      },
      writable: true,
      configurable: true
    })

    global.fetch = vi.fn().mockRejectedValue(
      new TypeError('Failed to fetch')
    )

    const { detectOllama } = await import('../backend-selector.js')
    const result = await detectOllama('http://127.0.0.1:11434')
    
    // Should NOT claim PNA - this is just Ollama not running
    expect(result.isLikelyPNA).toBe(false)
    expect(result.reason).toContain('Check that Ollama is running')
  })

  it('should handle ::1 IPv6 localhost correctly', async () => {
    Object.defineProperty(global, 'location', {
      value: {
        hostname: '::1',
        href: 'http://[::1]:3000'
      },
      writable: true,
      configurable: true
    })

    global.fetch = vi.fn().mockRejectedValue(
      new TypeError('Failed to fetch')
    )

    const { detectOllama } = await import('../backend-selector.js')
    const result = await detectOllama()
    
    // ::1 is localhost, should not claim PNA
    expect(result.isLikelyPNA).toBe(false)
  })

  it('should handle .localhost subdomain correctly', async () => {
    Object.defineProperty(global, 'location', {
      value: {
        hostname: 'app.localhost',
        href: 'http://app.localhost:3000'
      },
      writable: true,
      configurable: true
    })

    global.fetch = vi.fn().mockRejectedValue(
      new TypeError('Failed to fetch')
    )

    const { detectOllama } = await import('../backend-selector.js')
    const result = await detectOllama()
    
    // .localhost is treated as localhost
    expect(result.isLikelyPNA).toBe(false)
  })
})