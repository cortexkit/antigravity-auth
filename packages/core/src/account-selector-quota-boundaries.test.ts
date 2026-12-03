import { expect, it } from 'bun:test'
import { AccountSelector, type SelectableAccount } from './account-selector.ts'

const start = 1_700_000_000_000

function row(
  index: number,
  cachedQuota: SelectableAccount['cachedQuota'],
): SelectableAccount {
  return {
    index,
    enabled: true,
    lastUsed: 0,
    rateLimitResetTimes: {},
    touchedForQuota: {},
    cachedQuota,
    cachedQuotaUpdatedAt: start,
  }
}

it('uses a Claude reading through its TTL, with distinct soft cap and proactive thresholds', () => {
  const ttl = 1000
  let now = start + ttl
  const selector = new AccountSelector<SelectableAccount>({ now: () => now })
  const accounts = [5000, 8000].map((delay, index) =>
    row(index, {
      'non-gemini': {
        modelCount: 1,
        remainingFraction: 0.25,
        resetTime: new Date(start + delay).toISOString(),
      },
    }),
  )
  selector.resetAccounts(accounts, { claude: 0 })

  expect(selector.getMinWaitTimeForSoftQuota('claude', 75, ttl)).toBe(4000)
  expect(selector.shouldProactivelyRotate('claude', undefined, 25, ttl)).toBe(
    false,
  )
  expect(selector.shouldProactivelyRotate('claude', undefined, 26, ttl)).toBe(
    true,
  )

  now += 1
  expect(selector.getMinWaitTimeForSoftQuota('claude', 75, ttl)).toBe(0)
  expect(selector.shouldProactivelyRotate('claude', undefined, 26, ttl)).toBe(
    false,
  )
})

it('skips a rate-limited Argon reporter for both sticky selection and proactive rotation', () => {
  // Argon routes are retired; this case covers historical selector behavior.
  const model = 'gemini-4-argon-medium'
  const selector = new AccountSelector<SelectableAccount>({ now: () => start })
  const other = row(0, { gemini: { modelCount: 1, remainingFraction: 0.5 } })
  const reporter = row(1, {
    'gemini-argon': { modelCount: 1, remainingFraction: 0.9 },
  })
  const current = row(2, { gemini: { modelCount: 1, remainingFraction: 0.1 } })
  selector.resetAccounts([other, reporter, current], { gemini: 2 })
  selector.markRateLimited(reporter, 30_000, 'gemini', model)

  expect(selector.getCurrentOrNextForFamily('gemini', model)).toBe(current)
  expect(selector.proactivelyRotateForFamily('gemini', model, 100, 1000)).toBe(
    other,
  )
})
