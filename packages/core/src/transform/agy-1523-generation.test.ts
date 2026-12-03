import { describe, expect, it } from 'bun:test'
import projection from '../../../../test-fixtures/agy-cli-1.5.23/identity-projection.json'
import { applyAgyNativeGenerationConfig } from './agy-generation.ts'

describe('agy 1.5.23 captured generation tiers', () => {
  for (const id of ['034', '087', '127', 'r2-030'] as const) {
    const capture = projection.runs[id]
    it(`${capture.model} preserves the captured generation config`, () => {
      const config: Record<string, unknown> = {}
      applyAgyNativeGenerationConfig(capture.model, config)
      expect(config).toEqual(capture.generation_config)
    })
  }
})
