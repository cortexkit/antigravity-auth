import { describe, expect, it } from 'bun:test'
import { RELEASE_MODEL_IDS } from '../__fixtures__/release-model-ids'

import { OPENCODE_MODEL_DEFINITIONS } from './models'

const getModel = (name: string) => {
  const model = OPENCODE_MODEL_DEFINITIONS[name]
  if (!model) {
    throw new Error(`Missing model definition for ${name}`)
  }
  return model
}

describe('OPENCODE_MODEL_DEFINITIONS', () => {
  it('includes Carbon with the declared output limit and three variants', () => {
    expect(getModel('antigravity-gemini-4-carbon')).toMatchObject({
      name: 'Gemini 4 Carbon (Antigravity)',
      limit: { context: 1048576, output: 65536 },
      variants: {
        low: { thinkingLevel: 'low' },
        medium: { thinkingLevel: 'medium' },
        high: { thinkingLevel: 'high' },
      },
    })
  })

  it('includes the full set of configured models', () => {
    const modelNames = Object.keys(OPENCODE_MODEL_DEFINITIONS).sort()

    expect(modelNames).toEqual(RELEASE_MODEL_IDS)
  })

  it('offers native adaptive Claude efforts without automatic budget variants', () => {
    expect(getModel('antigravity-claude-opus-5-5').variants).toEqual({
      low: { thinkingLevel: 'low' },
      medium: { thinkingLevel: 'medium' },
      high: { thinkingLevel: 'high' },
    })
    expect(getModel('antigravity-claude-sonnet-5-5').variants).toEqual({
      low: { thinkingLevel: 'low' },
      medium: { thinkingLevel: 'medium' },
      high: { thinkingLevel: 'high' },
    })
  })
})
