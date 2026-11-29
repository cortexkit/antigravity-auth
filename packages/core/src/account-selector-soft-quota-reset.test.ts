import { expect, it } from 'bun:test'
import {
  AccountSelector,
  currentSoftQuotaReading,
  type SelectableAccount,
} from './account-selector.ts'

it('selects a Gemini account after its only soft-quota window resets', () => {
  const start = 1_700_000_000_000
  let now = start
  const threshold = 80
  const ttl = 10 * 60 * 1000
  const model = 'gemini-3-flash'
  const selector = new AccountSelector<SelectableAccount>({ now: () => now })
  const account = (index: number, resetDelay: number): SelectableAccount => {
    const resetTime = new Date(start + resetDelay).toISOString()
    return {
      index,
      enabled: true,
      lastUsed: 0,
      rateLimitResetTimes: {},
      touchedForQuota: {},
      cachedQuotaUpdatedAt: start,
      cachedQuota: {
        gemini: {
          remainingFraction: 0.1,
          modelCount: 1,
          resetTime,
          windows: [{ window: '5h', remainingFraction: 0.1, resetTime }],
        },
      },
    }
  }
  const laterReset = account(1, 3_600_000)
  selector.resetAccounts([account(0, 1000), laterReset])
  const select = () =>
    selector.getCurrentOrNextForFamily(
      'gemini',
      model,
      'sticky',
      false,
      threshold,
      ttl,
    )

  expect(select()).toBeNull()
  expect(
    selector.getMinSelectableWaitTimeForFamily('gemini', threshold, ttl, model),
  ).toBe(1000)

  now = start + 999
  expect(select()).toBeNull()
  now = start + 1000
  expect(
    selector.isAccountOverSoftQuota(
      laterReset,
      'gemini',
      threshold,
      ttl,
      model,
    ),
  ).toBe(true)
  expect(select()?.index ?? null).toBe(0)
  expect(
    selector.getMinSelectableWaitTimeForFamily('gemini', threshold, ttl, model),
  ).toBe(0)
  expect(
    selector.getMinWaitTimeForSoftQuota('gemini', threshold, ttl, model),
  ).toBe(0)
})

it('uses the remaining current window after the most constrained window resets', () => {
  const now = 1_700_000_000_000
  const resetTime = new Date(now - 1).toISOString()
  const weeklyResetTime = new Date(now + 5_000).toISOString()
  const selector = new AccountSelector<SelectableAccount>({ now: () => now })
  const accounts = [0, 1].map(
    (index): SelectableAccount => ({
      index,
      enabled: true,
      lastUsed: 0,
      rateLimitResetTimes: {},
      touchedForQuota: {},
      cachedQuotaUpdatedAt: now - 2,
      cachedQuota: {
        gemini: {
          modelCount: 1,
          remainingFraction: 0,
          resetTime,
          windows: [
            { window: '5h', remainingFraction: 0, resetTime },
            {
              window: 'weekly',
              remainingFraction: 0.25,
              resetTime: weeklyResetTime,
            },
          ],
        },
      },
    }),
  )
  selector.resetAccounts(accounts)
  const model = 'gemini-3-flash'
  expect(
    selector.isAccountOverSoftQuota(accounts[0]!, 'gemini', 80, 1000, model),
  ).toBe(false)
  expect(
    selector.isAccountOverSoftQuota(accounts[0]!, 'gemini', 70, 1000, model),
  ).toBe(true)
  expect(
    selector.getMinSelectableWaitTimeForFamily('gemini', 70, 1000, model),
  ).toBe(5_000)
})

it.each([
  {},
  { resetTime: null },
])('keeps an undated soft-quota reading without offering a reset wait (%o)', (undated) => {
  const now = 1_700_000_000_000
  const selector = new AccountSelector<SelectableAccount>({ now: () => now })
  selector.resetAccounts(
    [0, 1].map((index) => ({
      index,
      enabled: true,
      lastUsed: 0,
      rateLimitResetTimes: {},
      touchedForQuota: {},
      cachedQuotaUpdatedAt: now - 1,
      cachedQuota: {
        gemini: {
          modelCount: 1,
          remainingFraction: 0.1,
          windows: [
            { window: '5h', remainingFraction: 0.1, ...undated },
            {
              window: 'weekly',
              remainingFraction: 1,
              resetTime: new Date(now + 5_000).toISOString(),
            },
          ],
        },
      },
    })),
  )
  const model = 'gemini-3-flash'
  const reading = currentSoftQuotaReading(
    selector.rows[0]?.cachedQuota?.gemini,
    now,
  )
  expect(reading?.remainingFraction).toBe(0.1)
  expect(reading?.resetTime).toBeUndefined()
  expect(
    selector.isAccountOverSoftQuota(
      selector.rows[0]!,
      'gemini',
      80,
      1000,
      model,
    ),
  ).toBe(true)
  expect(
    selector.getMinWaitTimeForSoftQuota('gemini', 80, 1000, model),
  ).toBeNull()
  expect(
    selector.getMinSelectableWaitTimeForFamily('gemini', 80, 1000, model),
  ).toBeNull()
})
