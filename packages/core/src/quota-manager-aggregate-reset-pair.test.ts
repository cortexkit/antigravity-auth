import { expect, it } from 'bun:test'
import { aggregateQuota } from './quota-manager.ts'

it('pairs the Gemini minimum remaining fraction with that model’s reset in either input order', () => {
  const emptyReset = '2099-01-01T06:00:00Z'
  const empty = {
    'gemini-3.1-pro-low': {
      quotaInfo: { remainingFraction: 0, resetTime: emptyReset },
      displayName: 'Gemini 3.1 Pro',
      modelName: 'Gemini 3.1 Pro',
    },
  }
  const available = {
    'gemini-3.5-flash-low': {
      quotaInfo: { remainingFraction: 0.7, resetTime: '2099-01-01T00:20:00Z' },
      displayName: 'Gemini Flash',
      modelName: 'Gemini Flash',
    },
  }

  const emptyFirst = aggregateQuota({ ...empty, ...available }).groups.gemini
  const availableFirst = aggregateQuota({ ...available, ...empty }).groups
    .gemini

  expect([
    emptyFirst?.remainingFraction,
    availableFirst?.remainingFraction,
  ]).toEqual([0, 0])
  expect([emptyFirst?.resetTime, availableFirst?.resetTime]).toEqual([
    emptyReset,
    emptyReset,
  ])
})

it('uses the latest reset when models tie for minimum remaining quota', () => {
  const laterReset = '2099-01-01T06:00:00Z'
  const earlier = {
    'gemini-3.1-pro-low': {
      quotaInfo: { remainingFraction: 0.1, resetTime: '2099-01-01T00:20:00Z' },
    },
  }
  const later = {
    'gemini-3.5-flash-low': {
      quotaInfo: { remainingFraction: 0.1, resetTime: laterReset },
    },
  }
  expect(
    aggregateQuota({ ...earlier, ...later }).groups.gemini?.resetTime,
  ).toBe(laterReset)
  expect(
    aggregateQuota({ ...later, ...earlier }).groups.gemini?.resetTime,
  ).toBe(laterReset)
})

it.each([
  {},
  { resetTime: null },
])('does not borrow a reset from a less constrained model (%o)', (undated) => {
  const empty = {
    'gemini-3.1-pro-low': { quotaInfo: { remainingFraction: 0, ...undated } },
  }
  const available = {
    'gemini-3.5-flash-low': {
      quotaInfo: { remainingFraction: 0.7, resetTime: '2099-01-01T06:00:00Z' },
    },
  }
  for (const models of [
    { ...empty, ...available },
    { ...available, ...empty },
  ]) {
    const quota = aggregateQuota(models)
    expect(quota.groups.gemini?.remainingFraction).toBe(0)
    expect(quota.groups.gemini?.resetTime).toBeUndefined()
    expect(
      quota.perModel?.find((entry) => entry.remainingFraction === 0)?.resetTime,
    ).toBeUndefined()
  }
})
