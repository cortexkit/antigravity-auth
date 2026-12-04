import { describe, expect, it } from 'bun:test'
import { ToolIdMismatchError } from '@cortexkit/antigravity-auth-core/engine'

// ─── ToolIdMismatchError ──────────────────────────────────────────────────────

describe('ToolIdMismatchError', () => {
  it('is an instance of Error', () => {
    const err = new ToolIdMismatchError(['tool_1'], ['tool_2'])
    expect(err).toBeInstanceOf(Error)
  })

  it('has name ToolIdMismatchError', () => {
    const err = new ToolIdMismatchError(['a'], ['b'])
    expect(err.name).toBe('ToolIdMismatchError')
  })

  it('stores expectedIds and foundIds on the instance', () => {
    const expected = ['tool_a', 'tool_b']
    const found = ['tool_c']
    const err = new ToolIdMismatchError(expected, found)
    expect(err.expectedIds).toEqual(expected)
    expect(err.foundIds).toEqual(found)
  })

  it('generates a default message mentioning both id lists', () => {
    const err = new ToolIdMismatchError(['x', 'y'], ['z'])
    expect(err.message).toContain('x')
    expect(err.message).toContain('y')
    expect(err.message).toContain('z')
  })

  it('uses a custom message when provided', () => {
    const err = new ToolIdMismatchError(['a'], ['b'], 'my custom message')
    expect(err.message).toBe('my custom message')
  })

  it('handles empty arrays without throwing', () => {
    const err = new ToolIdMismatchError([], [])
    expect(err.expectedIds).toEqual([])
    expect(err.foundIds).toEqual([])
  })

  it('can be thrown and caught as an Error', () => {
    expect(() => {
      throw new ToolIdMismatchError(['a'], ['b'])
    }).toThrow(ToolIdMismatchError)
  })

  it('preserves array references exactly', () => {
    const expected = ['id-1']
    const found = ['id-2']
    const err = new ToolIdMismatchError(expected, found)
    expect(err.expectedIds).toBe(expected)
    expect(err.foundIds).toBe(found)
  })
})
