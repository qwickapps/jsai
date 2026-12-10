/**
 * Tests for tier selection logic
 */

import { describe, it, expect } from 'vitest'
import { pickTier } from '../backend-selector.js'

describe('pickTier', () => {
  it('picks webgpu when available', () => {
    const detection = {
      webgpu: { available: true, reason: 'test' },
      ollama: { available: false, reason: 'test' }
    }
    const settings = {}

    const tier = pickTier(detection, settings)
    
    expect(tier).toBe('webgpu')
  })

  it('picks ollama when webgpu unavailable but ollama available', () => {
    const detection = {
      webgpu: { available: false, reason: 'test' },
      ollama: { available: true, reason: 'test' }
    }
    const settings = {}

    const tier = pickTier(detection, settings)
    
    expect(tier).toBe('ollama')
  })

  it('picks byok when webgpu and ollama unavailable but byok key exists', () => {
    const detection = {
      webgpu: { available: false, reason: 'test' },
      ollama: { available: false, reason: 'test' }
    }
    const settings = {
      byok: {
        provider: 'groq',
        apiKey: 'test-key'
      }
    }

    const tier = pickTier(detection, settings)
    
    expect(tier).toBe('byok')
  })

  it('returns null when no tiers available', () => {
    const detection = {
      webgpu: { available: false, reason: 'test' },
      ollama: { available: false, reason: 'test' }
    }
    const settings = {}

    const tier = pickTier(detection, settings)
    
    expect(tier).toBe(null)
  })

  it('prefers webgpu over byok when both available', () => {
    const detection = {
      webgpu: { available: true, reason: 'test' },
      ollama: { available: false, reason: 'test' }
    }
    const settings = {
      byok: {
        provider: 'groq',
        apiKey: 'test-key'
      }
    }

    const tier = pickTier(detection, settings)
    
    expect(tier).toBe('webgpu')
  })

  it('prefers ollama over byok when both available', () => {
    const detection = {
      webgpu: { available: false, reason: 'test' },
      ollama: { available: true, reason: 'test' }
    }
    const settings = {
      byok: {
        provider: 'groq',
        apiKey: 'test-key'
      }
    }

    const tier = pickTier(detection, settings)
    
    expect(tier).toBe('ollama')
  })

  it('handles undefined settings gracefully', () => {
    const detection = {
      webgpu: { available: false, reason: 'test' },
      ollama: { available: false, reason: 'test' }
    }

    const tier = pickTier(detection, undefined)
    
    expect(tier).toBe(null)
  })

  it('handles byok without apiKey', () => {
    const detection = {
      webgpu: { available: false, reason: 'test' },
      ollama: { available: false, reason: 'test' }
    }
    const settings = {
      byok: {
        provider: 'groq'
        // no apiKey
      }
    }

    const tier = pickTier(detection, settings)
    
    expect(tier).toBe(null)
  })
})