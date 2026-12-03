import { expect, it } from 'bun:test'
import {
  AccountSelector,
  type VaultAccountState,
  type VaultProviderStateFile,
} from '@cortexkit/antigravity-auth-core'

import {
  checkVaultQuota,
  createVaultAccountPool,
  createVaultSelectionState,
  type VaultAccountRow,
  type VaultStateSource,
  vaultAccountRows,
} from './vault-request-credentials'

const route = {
  routeId: 'route-a',
  credentialId: 'credential-a',
  accountIdentity: 'account-a',
  label: 'Work',
}
const attribution = { ...route, recordVersion: 1 }

it('saves pending marks with the latest receipt for the same route', async () => {
  const commits: VaultAccountState[] = []
  const now = () => 1_000
  const state = createVaultSelectionState({
    source: {
      async commitState(by, update) {
        const state = { ...update(undefined), observed: by }
        commits.push(state)
        return { status: 'written', state }
      },
    },
    readState: async () => ({ schemaVersion: 1, accounts: {} }),
    now,
  })
  const selector = new AccountSelector<VaultAccountRow>({
    sink: state.sink,
    now,
  })
  selector.resetAccounts(vaultAccountRows([route]))
  const [row] = selector.rows
  if (!row) throw new Error('missing vault row')

  state.admitted(row, attribution)
  selector.markRateLimited(row, 60_000, 'gemini')
  state.admitted(row, { ...attribution, recordVersion: 2 })
  await state.flush()

  expect(commits.map(({ observed }) => observed.recordVersion)).toEqual([2])
  expect(commits[0]?.metadata?.rateLimitResetTimes?.gemini).toBe(61_000)
})

function quotaFixture(now: () => number, onUnchanged?: () => void) {
  let stored: VaultAccountState | undefined
  const readState = async (): Promise<VaultProviderStateFile> => ({
    schemaVersion: 1,
    accounts: stored ? { [route.accountIdentity]: stored } : {},
  })
  const commitState: VaultStateSource['commitState'] = async (by, update) => {
    const value = update(stored)
    if (value === undefined) {
      onUnchanged?.()
      return stored
        ? { status: 'unchanged', state: stored }
        : { status: 'unchanged' }
    }
    if (value === null) {
      stored = undefined
      return { status: 'cleared' }
    }
    stored = { ...value, observed: by }
    return { status: 'written', state: stored }
  }
  const state = createVaultSelectionState({
    source: { commitState },
    readState,
    now,
  })
  const selector = new AccountSelector<VaultAccountRow>({ now })
  selector.resetAccounts(vaultAccountRows([route]))
  const check = (observedAt: number, remainingFraction: number) =>
    checkVaultQuota({
      pool: { selector, state },
      fetchReading: async () => ({
        quota: {
          groups: { gemini: { modelCount: 1, remainingFraction } },
          modelCount: 1,
        },
        quotaAttribution: attribution,
        observedAt,
      }),
      signal: new AbortController().signal,
      now,
    })
  return { check, readState, row: selector.rows[0] }
}

it('replaces a vault quota reading with a different reading at the same time', async () => {
  const f = quotaFixture(() => 3_000)

  expect(await f.check(2_999, 0.5)).toEqual({ checked: 1, notChecked: 0 })
  expect(await f.check(2_999, 0.9)).toEqual({ checked: 1, notChecked: 0 })
  const file = await f.readState()
  expect(
    file.accounts[route.accountIdentity]?.quota?.cachedQuota?.gemini
      ?.remainingFraction,
  ).toBe(0.9)
  expect(f.row?.cachedQuota?.gemini?.remainingFraction).toBe(0.9)
})

it('does not count an unchanged quota commit once its skipped reading is no longer in the future', async () => {
  let now = 3_000
  const f = quotaFixture(
    () => now,
    () => {
      now += 1
    },
  )

  expect(await f.check(2_999, 0.5)).toEqual({ checked: 1, notChecked: 0 })
  expect(await f.check(3_001, 0.9)).toEqual({ checked: 0, notChecked: 1 })
  expect(f.row?.cachedQuota?.gemini?.remainingFraction).toBe(0.5)
})

const availableQuota = {
  gemini: {
    modelCount: 1,
    remainingFraction: 0.8,
    windows: [
      { window: '5h' as const, remainingFraction: 0.8 },
      { window: 'weekly' as const, remainingFraction: 0.8 },
    ],
  },
}

function sharedStore() {
  let stored: VaultAccountState | undefined
  let commits = 0
  let time = 3_000
  const now = () => time
  const source: VaultStateSource = {
    attribution: () => attribution,
    async commitState(by, update) {
      commits++
      const next = update(stored)
      if (next === undefined) return { status: 'unchanged' }
      if (next === null) {
        stored = undefined
        return { status: 'cleared' }
      }
      stored = { ...next, observed: by }
      return { status: 'written', state: stored }
    },
  }
  return {
    now,
    setTime: (at: number) => (time = at),
    commits: () => commits,
    read: () => stored,
    publish: (next: Omit<VaultAccountState, 'observed'>) => {
      stored = { ...next, observed: attribution }
    },
    async open() {
      const pool = createVaultAccountPool({
        source: {
          refresh: async () => undefined,
          routes: () => [route],
          admit: async () => ({
            ...attribution,
            accessToken: 'fixture-access',
            projectId: 'fixture-project',
            expiresAtMs: null,
          }),
          reportServedStatus: async () => false,
        },
        durable: {
          source,
          readState: async () => ({
            schemaVersion: 1,
            accounts: stored ? { [route.accountIdentity]: stored } : {},
          }),
        },
        now,
      })
      await pool.syncCached()
      const [row] = pool.selector.rows
      if (!row) throw new Error('missing vault row')
      await pool.credentials.admit({ account: row, signal: undefined })
      return { pool, row }
    },
  }
}

it('keeps the later write time when stored and live backoffs expire together', async () => {
  const store = sharedStore()
  const reset = 60_000
  const backoff = (writtenAt: number) => ({
    addedAt: 1,
    lastUsed: 0,
    rateLimitResetTimes: { gemini: reset },
    rateLimitWrittenAt: { gemini: writtenAt },
  })
  store.publish({ metadata: backoff(1_000) })
  const { pool, row } = await store.open()

  store.publish({ metadata: backoff(2_000) })
  await pool.syncCached()
  expect(row.rateLimitResetTimes.gemini).toBe(reset)
  expect(row.rateLimitWrittenAt?.gemini).toBe(2_000)

  store.publish({ metadata: backoff(1_500) })
  await pool.syncCached()
  expect(row.rateLimitWrittenAt?.gemini).toBe(2_000)
})

it('reconciles an imported stale mark without flushing pending usage on reload', async () => {
  const store = sharedStore()
  const quota = {
    schemaVersion: 1 as const,
    cachedQuota: availableQuota,
    cachedQuotaUpdatedAt: 2_000,
  }
  store.publish({ quota })
  const { pool, row } = await store.open()
  expect(row.cachedQuotaUpdatedAt).toBe(2_000)
  pool.selector.recordRequest(row.index, 'gemini')
  store.publish({
    quota,
    metadata: {
      addedAt: 1,
      lastUsed: 0,
      rateLimitResetTimes: { gemini: 60_000 },
      rateLimitWrittenAt: { gemini: 1_000 },
      rateLimitCause: { gemini: 'quota' },
    },
  })

  await pool.syncCached()
  expect(row.rateLimitRemovedAt?.gemini).toBe(1_000)
  expect(store.commits()).toBe(0)

  await pool.flush()
  expect(store.read()?.metadata?.dailyRequestCounts?.gemini).toBe(1)
})

it('preserves a sibling clear stamp when a writer opened from a zero stamp saves usage', async () => {
  const store = sharedStore()
  store.publish({
    metadata: { addedAt: 1, lastUsed: 0, rateLimitClearedAt: 0 },
  })
  const writer = await store.open()
  const sibling = await store.open()

  await sibling.pool.clearLimits(sibling.row)
  writer.pool.selector.recordRequest(writer.row.index, 'gemini')
  await writer.pool.flush()

  expect(store.read()?.metadata?.dailyRequestCounts?.gemini).toBe(1)
  expect(store.read()?.metadata?.rateLimitClearedAt).toBe(3_000)
})

it('reconciles an unpublished quota mark against a sibling reading on save', async () => {
  const store = sharedStore()
  store.setTime(1_000)
  const writer = await store.open()
  const sibling = await store.open()
  writer.pool.selector.markRateLimited(
    writer.row,
    60_000,
    'gemini',
    null,
    'quota',
  )
  expect(writer.row.rateLimitWrittenAt?.gemini).toBe(1_000)
  expect(store.commits()).toBe(0)

  store.setTime(2_000)
  expect(
    await checkVaultQuota({
      pool: sibling.pool,
      fetchReading: async () => ({
        quota: { groups: availableQuota, modelCount: 1 },
        quotaAttribution: attribution,
      }),
      signal: new AbortController().signal,
      now: store.now,
    }),
  ).toEqual({ checked: 1, notChecked: 0 })
  expect(store.read()?.quota?.cachedQuotaUpdatedAt).toBe(2_000)
  expect(store.read()?.metadata?.rateLimitRemovedAt?.gemini).toBeUndefined()

  await writer.pool.flush()

  expect(store.read()?.metadata?.rateLimitResetTimes?.gemini).toBeUndefined()
  expect(store.read()?.metadata?.rateLimitRemovedAt?.gemini).toBe(1_000)
})

it('forwards cancellation to the sequential quota writer', async () => {
  const caller = new AbortController()
  const reason = new Error('quota check cancelled')
  const signals: (AbortSignal | undefined)[] = []
  const state = createVaultSelectionState({
    source: {
      async commitState(_by, _update, signal) {
        signals.push(signal)
        caller.abort(reason)
        return { status: 'unchanged' }
      },
    },
    readState: async () => ({ schemaVersion: 1, accounts: {} }),
    now: () => 3_000,
  })

  await state.recordQuotas(
    [{ attribution, quota: { schemaVersion: 1, cachedQuotaUpdatedAt: 2_000 } }],
    caller.signal,
  )

  expect(signals).toHaveLength(1)
  expect(signals[0]?.aborted).toBe(true)
  expect(signals[0]?.reason).toBe(reason)
})
