import { expect, it } from 'bun:test'
import { AccountManager } from './account-manager.ts'
import type { AccountStorageStore } from './account-storage.ts'
import type { AccountStorageV4 } from './account-types.ts'
import { createQuotaManager } from './quota-manager.ts'
import { MAX_QUOTA_EXHAUSTED_BACKOFF_MS } from './rotation.ts'

const start = Date.UTC(2026, 9, 7)
const model = 'gemini-3.8-flash'
const key = `gemini:${model}`
const hour = 60 * 60_000

function memoryStore(): AccountStorageStore {
  let state: AccountStorageV4 | null = null
  return {
    load: async () => state,
    saveMerged: async (_path, next) => {
      state = next
      return next
    },
    mutate: async (_path, fn) => {
      const current = state ?? { version: 4, accounts: [], activeIndex: 0 }
      state = (await fn(current)) ?? current
      return state
    },
    clear: async () => {
      state = null
    },
  }
}

function manager(legacyDelay?: number) {
  let now = start
  const pool = new AccountManager(
    undefined,
    {
      version: 4,
      activeIndex: 0,
      accounts: [
        {
          refreshToken: 'rate-limit-reason-refresh',
          addedAt: 1,
          lastUsed: 0,
          cachedQuotaUpdatedAt: start - 1,
          ...(legacyDelay === undefined
            ? {}
            : { rateLimitResetTimes: { [key]: start + legacyDelay } }),
        },
      ],
    },
    { now: () => now, store: memoryStore() },
  )
  return {
    pool,
    row: pool.getAccounts()[0]!,
    moveTo: (at: number) => {
      now = at
    },
  }
}

const fiveHourReset = new Date(start + 5 * hour).toISOString()
const positive = {
  gemini: {
    remainingFraction: 0.8,
    modelCount: 1,
    resetTime: fiveHourReset,
    windows: [
      { window: '5h', remainingFraction: 0.8, resetTime: fiveHourReset },
      {
        window: 'weekly',
        remainingFraction: 0.8,
        resetTime: new Date(start + 7 * 24 * hour).toISOString(),
      },
    ],
  },
} satisfies NonNullable<AccountStorageV4['accounts'][number]['cachedQuota']>

const empty = {
  gemini: {
    remainingFraction: 0,
    modelCount: 1,
    resetTime: fiveHourReset,
    windows: [{ window: '5h', remainingFraction: 0, resetTime: fiveHourReset }],
  },
} satisfies typeof positive

it('a local quota check clears an earlier quota mark but not one written during the fetch', async () => {
  const { pool, row, moveTo } = manager()
  const otherModel = 'gemini-3.8-pro'
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let clock = start + 1_000
  const quota = createQuotaManager({
    keyOf: (account) => account.refreshToken,
    now: () => clock,
    fetchAccountQuota: async () => {
      entered.resolve()
      await release.promise
      return {
        index: 0,
        status: 'ok',
        quota: { groups: positive, modelCount: 1 },
      }
    },
  })

  try {
    pool.markRateLimited(row, 30_000, 'gemini', model, 'quota')
    moveTo(clock)
    const fetching = quota.refreshAccount(
      { refreshToken: 'quota-fixture', addedAt: 1, lastUsed: 0 },
      { index: 0 },
    )
    await entered.promise
    clock += 1_000
    moveTo(clock)
    pool.markRateLimited(row, 30_000, 'gemini', otherModel, 'quota')
    clock += 1_000
    moveTo(clock)
    release.resolve()
    const reading = await fetching
    expect(
      pool.updateQuotaCache(0, positive, undefined, reading.checkedAt),
    ).toBe(true)
    expect(pool.isRateLimited(row, 'gemini', model)).toBe(false)
    expect(pool.isRateLimited(row, 'gemini', otherModel)).toBe(true)
  } finally {
    release.resolve()
    quota.dispose()
    await pool.dispose()
  }
})

it('keeps a request-rate mark until its retry time despite positive quota', () => {
  const retryAfter = 30_000
  const { pool, row, moveTo } = manager()

  expect(
    pool.markRateLimitedWithReason(
      row,
      'gemini',
      model,
      'RATE_LIMIT_EXCEEDED',
      retryAfter,
    ),
  ).toBe(retryAfter)
  expect(pool.isRateLimited(row, 'gemini', model)).toBe(true)

  moveTo(start + 1_000)
  expect(pool.updateQuotaCache(0, positive, undefined, start + 1_000)).toBe(
    true,
  )
  expect(pool.isRateLimited(row, 'gemini', model)).toBe(true)

  moveTo(start + retryAfter - 1)
  expect(pool.isRateLimited(row, 'gemini', model)).toBe(true)
  moveTo(start + retryAfter)
  expect(pool.isRateLimited(row, 'gemini', model)).toBe(false)
  expect(row.rateLimitCause?.[key]).toBeUndefined()
})

it('does not replace an active rate mark with a quota mark after a dated empty reading', () => {
  const { pool, row, moveTo } = manager()
  const retryAt = start + 30_000
  pool.markRateLimitedWithReason(row, 'gemini', model, 'RATE_LIMIT_EXCEEDED')
  moveTo(start + 1_000)
  expect(pool.updateQuotaCache(0, empty)).toBe(true)
  expect(row.rateLimitResetTimes[key]).toBe(retryAt)
  expect(row.rateLimitCause?.[key]).toBe('rate')

  moveTo(start + 2_000)
  expect(pool.updateQuotaCache(0, positive)).toBe(true)
  moveTo(retryAt - 1)
  expect(pool.isRateLimited(row, 'gemini', model)).toBe(true)
  moveTo(retryAt)
  expect(pool.isRateLimited(row, 'gemini', model)).toBe(false)
})

it('clears a quota mark after the window that admitted it reports room', () => {
  const { pool, row, moveTo } = manager()
  expect(pool.updateQuotaCache(0, empty)).toBe(true)
  pool.markRateLimitedWithReason(
    row,
    'gemini',
    model,
    'QUOTA_EXHAUSTED',
    5 * hour,
  )
  expect(row.rateLimitCause?.[key]).toBe('quota')
  expect(row.rateLimitWindow?.[key]).toBe('5h')

  moveTo(start + 1_000)
  expect(
    pool.updateQuotaCache(0, {
      gemini: { ...positive.gemini, windows: [positive.gemini.windows[0]!] },
    }),
  ).toBe(true)
  expect(pool.isRateLimited(row, 'gemini', model)).toBe(false)
  expect(row.rateLimitCause?.[key]).toBeUndefined()
})

it('counts both undated windows with room as a complete reading', () => {
  const { pool, row, moveTo } = manager()
  pool.markRateLimitedWithReason(row, 'gemini', model, 'QUOTA_EXHAUSTED')
  expect(row.rateLimitCause?.[key]).toBe('quota')
  expect(row.rateLimitWindow?.[key]).toBeUndefined()
  moveTo(start + 1_000)
  expect(
    pool.updateQuotaCache(0, {
      gemini: {
        remainingFraction: 1,
        modelCount: 1,
        windows: [
          { window: '5h', remainingFraction: 1 },
          { window: 'weekly', remainingFraction: 1, resetTime: null },
        ],
      },
    }),
  ).toBe(true)
  expect(pool.isRateLimited(row, 'gemini', model)).toBe(false)
  expect(row.rateLimitCause?.[key]).toBeUndefined()
})

it('does not extend or tag a quota mark from an undated empty window', () => {
  const { pool, row, moveTo } = manager()
  const undated = {
    gemini: {
      remainingFraction: 0,
      modelCount: 1,
      windows: [
        { window: '5h', remainingFraction: 0, resetTime: null },
        { window: 'weekly', remainingFraction: 0 },
      ],
    },
  } satisfies NonNullable<AccountStorageV4['accounts'][number]['cachedQuota']>
  expect(pool.updateQuotaCache(0, undated)).toBe(true)
  const wait = pool.markRateLimitedWithReason(
    row,
    'gemini',
    model,
    'QUOTA_EXHAUSTED',
    5 * hour,
  )
  expect(wait).toBeLessThan(5 * hour)
  expect(row.rateLimitResetTimes[key]).toBe(start + wait)
  expect(row.rateLimitWindow?.[key]).toBeUndefined()

  moveTo(start + 1_000)
  expect(pool.updateQuotaCache(0, undated)).toBe(true)
  expect(row.rateLimitResetTimes[key]).toBe(start + wait)
  expect(row.rateLimitWindow?.[key]).toBeUndefined()
})

it.each([
  ['long', MAX_QUOTA_EXHAUSTED_BACKOFF_MS + hour, false],
  ['short', MAX_QUOTA_EXHAUSTED_BACKOFF_MS, true],
] as const)('handles a %s untagged legacy mark after a complete quota reading', (_label, delay, limited) => {
  const { pool, row, moveTo } = manager(delay)
  expect(row.rateLimitCause?.[key]).toBeUndefined()
  expect(row.rateLimitWindow?.[key]).toBeUndefined()
  expect(pool.isRateLimited(row, 'gemini', model)).toBe(true)

  moveTo(start + 1_000)
  expect(pool.updateQuotaCache(0, positive)).toBe(true)
  expect(pool.isRateLimited(row, 'gemini', model)).toBe(limited)
})
