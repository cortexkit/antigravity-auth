import { expect, it } from 'bun:test'
import { AccountSelector, type SelectableAccount } from './account-selector.ts'

const start = 1_700_000_000_000
const hour = 60 * 60 * 1000

function row(): SelectableAccount {
  return {
    index: 0,
    enabled: true,
    lastUsed: 0,
    rateLimitResetTimes: {},
    touchedForQuota: {},
  }
}

it('reports no rate limit when the clock reaches the reset after cleanup', () => {
  let nextRead = start
  const selector = new AccountSelector<SelectableAccount>({
    now: () => nextRead++,
  })
  const account = row()
  selector.resetAccounts([account])
  nextRead = start
  selector.markRateLimited(account, hour, 'gemini')

  const reset = start + hour
  expect(account.rateLimitResetTimes.gemini).toBe(reset)
  nextRead = reset - 1
  expect(selector.isRateLimited(account, 'gemini')).toBe(false)
  expect(account.rateLimitResetTimes.gemini).toBe(reset)
})

it('requires a quota reading strictly newer than the quota mark to clear it', () => {
  let now = start
  const selector = new AccountSelector<SelectableAccount>({ now: () => now })
  const account = row()
  selector.resetAccounts([account])
  selector.markRateLimited(account, hour, 'gemini', undefined, 'quota')
  account.cachedQuota = {
    gemini: {
      modelCount: 1,
      remainingFraction: 1,
      windows: [
        { window: '5h', remainingFraction: 1 },
        { window: 'weekly', remainingFraction: 1 },
      ],
    },
  }

  now = start + 1
  account.cachedQuotaUpdatedAt = start
  selector.reconcileQuotaReading(account)
  expect(account.rateLimitResetTimes.gemini).toBe(start + hour)

  account.cachedQuotaUpdatedAt = now
  selector.reconcileQuotaReading(account)
  expect(account.rateLimitResetTimes.gemini).toBeUndefined()
})

it('tags a quota mark from the empty weekly window, not a matching 5-hour reset with room', () => {
  const selector = new AccountSelector<SelectableAccount>({ now: () => start })
  const account = row()
  const weeklyReset = new Date(start + 7 * 24 * hour).toISOString()
  account.cachedQuotaUpdatedAt = start
  account.cachedQuota = {
    gemini: {
      modelCount: 1,
      remainingFraction: 0,
      resetTime: weeklyReset,
      windows: [
        {
          window: '5h',
          remainingFraction: 0.5,
          resetTime: new Date(start + 5 * hour).toISOString(),
        },
        { window: 'weekly', remainingFraction: 0, resetTime: weeklyReset },
      ],
    },
  }
  selector.resetAccounts([account])

  selector.markRateLimited(account, 5 * hour, 'gemini', undefined, 'quota')

  expect(account.rateLimitWindow?.gemini).toBe('weekly')
})
