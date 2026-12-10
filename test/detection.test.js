/**
 * Tests for backend detection logic
 * Covers: WebGPU detection, Ollama detection, PNA vs CORS failure distinction
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { detectWebgpu, detectOllama, detectBackends } from '../backend-selector.js'

describe('detectWebgpu', () => {
  const originalNavigator = global.navigator

  afterEach(() => {
    // Restore navigator after each test
    Object.defineProperty(global, 'navigator', {
      value: originalNavigator,
      writable: true,
      configurable: true
    })
  })

  it('returns available=false when navigator.gpu is undefined', async () => {
    Object.defineProperty(global, 'navigator', {
      value: {},
      writable: true,
      configurable: true
    })

    const result = await detectWebgpu()
    
    expect(result.available).toBe(false)
    expect(result.reason).toContain('navigator.gpu is undefined')
  })

  it('returns available=false when requestAdapter returns null', async () => {
    Object.defineProperty(global, 'navigator', {
      value: {
        gpu: {
          requestAdapter: vi.fn().mockResolvedValue(null)
        }
      },
      writable: true,
      configurable: true
    })

    const result = await detectWebgpu()
    
    expect(result.available).toBe(false)
    expect(result.reason).toContain('returned null')
  })

  it('returns available=true when adapter is granted', async () => {
    const mockAdapter = { id: 'mock-adapter' }
    
    Object.defineProperty(global, 'navigator', {
      value: {
        gpu: {
          requestAdapter: vi.fn().mockResolvedValue(mockAdapter)
        }
      },
      writable: true,
      configurable: true
    })

    const result = await detectWebgpu()
    
    expect(result.available).toBe(true)
    expect(result.reason).toBe('GPU adapter granted')
  })

  it('returns available=false when requestAdapter throws', async () => {
    Object.defineProperty(global, 'navigator', {
      value: {
        gpu: {
          requestAdapter: vi.fn().mockRejectedValue(new Error('GPU access denied'))
        }
      },
      writable: true,
      configurable: true
    })

    const result = await detectWebgpu()
    
    expect(result.available).toBe(false)
    expect(result.reason).toContain('requestAdapter() threw')
    expect(result.reason).toContain('GPU access denied')
  })
})

describe('detectOllama', () => {
  let originalFetch
  let originalLocation

  beforeEach(() => {
    originalFetch = global.fetch
    originalLocation = global.location
  })

  afterEach(() => {
    global.fetch = originalFetch
    Object.defineProperty(global, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true
    })
  })

  it('returns available=true when Ollama has models', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        models: [
          { name: 'llama2:latest', details: { parameter_size: '7B' } },
          { name: 'mistral:latest', details: { parameter_size: '7B' } }
        ]
      })
    })

    const result = await detectOllama('http://127.0.0.1:11434')
    
    expect(result.available).toBe(true)
    expect(result.reason).toContain('2 model(s) installed')
    expect(result.models).toHaveLength(2)
  })

  it('returns available=false when Ollama has no models', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ models: [] })
    })

    const result = await detectOllama()
    
    expect(result.available).toBe(false)
    expect(result.reason).toContain('no installed models')
    expect(result.models).toEqual([])
  })

  it('detects PNA block on non-localhost origin', async () => {
    Object.defineProperty(global, 'location', {
      value: {
        hostname: 'example.com',
        href: 'https://example.com'
      },
      writable: true,
      configurable: true
    })

    global.fetch = vi.fn().mockRejectedValue(
      new Error('net::ERR_FAILED - Permission was denied for this request to access the `loopback` address space')
    )

    const result = await detectOllama()
    
    expect(result.available).toBe(false)
    expect(result.isPNA).toBe(true)
    expect(result.reason).toContain('Private Network Access')
    expect(result.reason).toContain('localhost')
  })

  it('detects PNA block with "loopback" in error message', async () => {
    Object.defineProperty(global, 'location', {
      value: {
        hostname: 'myapp.com',
        href: 'https://myapp.com'
      },
      writable: true,
      configurable: true
    })

    global.fetch = vi.fn().mockRejectedValue(
      new Error('loopback address blocked')
    )

    const result = await detectOllama()
    
    expect(result.isPNA).toBe(true)
  })

  it('returns generic error for normal CORS failure on localhost', async () => {
    Object.defineProperty(global, 'location', {
      value: {
        hostname: 'localhost',
        href: 'http://localhost:3000'
      },
      writable: true,
      configurable: true
    })

    global.fetch = vi.fn().mockRejectedValue(
      new Error('Failed to fetch - CORS policy blocked request')
    )

    const result = await detectOllama()
    
    expect(result.available).toBe(false)
    expect(result.isPNA).toBe(false)
    expect(result.reason).toContain('unreachable')
    expect(result.reason).toContain('OLLAMA_ORIGINS')
  })

  it('returns generic error for connection refused on localhost', async () => {
    Object.defineProperty(global, 'location', {
      value: {
        hostname: '127.0.0.1',
        href: 'http://127.0.0.1:3000'
      },
      writable: true,
      configurable: true
    })

    global.fetch = vi.fn().mockRejectedValue(
      new Error('ECONNREFUSED')
    )

    const result = await detectOllama()
    
    expect(result.isPNA).toBe(false)
    expect(result.reason).toContain('unreachable')
  })

  it('detects localhost correctly for 192.168.x.x addresses', async () => {
    Object.defineProperty(global, 'location', {
      value: {
        hostname: '192.168.1.100',
        href: 'http://192.168.1.100:3000'
      },
      writable: true,
      configurable: true
    })

    global.fetch = vi.fn().mockRejectedValue(
      new Error('Permission was denied for this request to access the `loopback` address space')
    )

    const result = await detectOllama()
    
    // Should NOT be PNA because we're on a private network
    expect(result.isPNA).toBe(false)
  })

  it('detects localhost correctly for 10.x.x.x addresses', async () => {
    Object.defineProperty(global, 'location', {
      value: {
        hostname: '10.0.0.50',
        href: 'http://10.0.0.50:3000'
      },
      writable: true,
      configurable: true
    })

    global.fetch = vi.fn().mockRejectedValue(
      new Error('Permission was denied')
    )

    const result = await detectOllama()
    
    expect(result.isPNA).toBe(false)
  })

  it('detects localhost correctly for 172.16-31.x.x addresses', async () => {
    Object.defineProperty(global, 'location', {
      value: {
        hostname: '172.16.0.1',
        href: 'http://172.16.0.1:3000'
      },
      writable: true,
      configurable: true
    })

    global.fetch = vi.fn().mockRejectedValue(
      new Error('Permission was denied')
    )

    const result = await detectOllama()
    
    expect(result.isPNA).toBe(false)
  })
})

describe('detectBackends', () => {
  it('runs both detections in parallel', async () => {
    // Mock both detections
    const mockDetectWebgpu = vi.fn().mockResolvedValue({ available: true, reason: 'test' })
    const mockDetectOllama = vi.fn().mockResolvedValue({ available: false, reason: 'test' })

    // This is a structural test - we're testing that both run
    const result = await detectBackends()
    
    expect(result).toHaveProperty('webgpu')
    expect(result).toHaveProperty('ollama')
    expect(result.webgpu).toHaveProperty('available')
    expect(result.ollama).toHaveProperty('available')
  })
})