/**
 * The shared vault request pieces: selection rows built from vault routes,
 * their identity across roster re-reads, and the engine's vault credential
 * domain over an owned stand-in for the core vault account source.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  VaultAccountState,
  VaultConditionInput,
  VaultProviderStateFile,
  VaultStateAttribution,
} from '@cortexkit/antigravity-auth-core'
import {
  AccountSelector,
  AntigravityVaultSourceError,
  commitVaultProviderState,
  loadCommonAuthClaustrum,
  loadCommonAuthFs,
  readVaultProviderState,
  VaultProviderStateError,
} from '@cortexkit/antigravity-auth-core'

import { vaultWaitClock } from '../../../../../test/support/vault-wait-clock.test.ts'
import { createConfiguredAccountTrackers } from '../accounts'
import { DEFAULT_CONFIG } from '../config'
import { createRequestExecutor } from './request-executor'
import {
  CHAT_INIT,
  disposePools,
  FIXED_NOW,
  harness,
  NON_STREAM_URL,
  okJson,
} from './request-services-harness.test.ts'
import {
  cachedQuotaOf,
  checkVaultQuota,
  createVaultAccountPool,
  createVaultRequestCredentials,
  createVaultSelectionState,
  refreshVaultAccountRow,
  VAULT_REFRESH_STALL_MS,
  type VaultAccountPool,
  type VaultAccountPoolOptions,
  type VaultRequestSource,
  type VaultStateSource,
  vaultAccountRowKey,
  vaultAccountRows,
  vaultQuotaState,
} from './vault-request-credentials.ts'

const quotaWindow = (window: '5h' | 'weekly', remainingFraction: number) => ({
  window,
  remainingFraction,
  resetTime: '2030-01-08T00:00:00Z',
})

it('keeps undated windows when writing and hydrating vault quota', () => {
  const windows = [
    { window: '5h' as const, remainingFraction: 1 },
    { window: 'weekly' as const, remainingFraction: 0 },
  ]
  const weekly = { ...windows[1]!, resetTime: null }
  const state = vaultQuotaState(
    {
      modelCount: 1,
      groups: {
        gemini: {
          modelCount: 1,
          remainingFraction: 0,
          windows: [windows[0]!, weekly],
        },
      },
    },
    FIXED_NOW,
  )
  expect(state.cachedQuota?.gemini?.windows).toStrictEqual(windows)

  const hydrated = cachedQuotaOf({
    ...state,
    cachedQuota: {
      gemini: {
        modelCount: 1,
        remainingFraction: 0,
        windows: [windows[0]!, weekly],
      },
    },
  })
  expect(hydrated?.gemini?.windows).toStrictEqual(windows)
})

it('passes an abort signal to a pending selection state commit', async () => {
  const route = {
    routeId: 'route-a',
    credentialId: 'credential-1',
    accountIdentity: 'identity-a',
    label: 'Work',
  }
  const attribution = { ...route, recordVersion: 1 }
  const [row] = vaultAccountRows([route])
  if (!row) throw new Error('missing row')

  const entered = Promise.withResolvers<{ signal: AbortSignal | undefined }>()
  const reply = Promise.withResolvers<{ status: 'unchanged' }>()
  const source: VaultStateSource = {
    attribution: () => attribution,
    commitState: (_by, _update, signal) => {
      entered.resolve({ signal })
      return reply.promise
    },
  }
  const state = createVaultSelectionState({
    source,
    readState: async () => ({ schemaVersion: 1, accounts: {} }),
  })
  state.admitted(row, attribution)
  state.sink.lastUsed?.(row, Date.now())
  const flushed = state.flush()
  try {
    const commit = await Promise.race([
      entered.promise,
      flushed.then(() => null),
    ])
    expect(commit?.signal).toBeInstanceOf(AbortSignal)
  } finally {
    reply.resolve({ status: 'unchanged' })
    await flushed
  }
})

it('aborts an in-flight vault save and releases its locks at the shutdown deadline', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vault-shutdown-lock-'))
  const rosterPath = join(directory, 'roster.json')
  const statePath = join(directory, 'provider-state.json')
  const route = {
    routeId: 'vault:work',
    credentialId: 'credential-work',
    accountIdentity: 'identity-work',
    label: 'Work',
  }
  const by = {
    routeId: route.routeId,
    credentialId: route.credentialId,
    accountIdentity: route.accountIdentity,
    recordVersion: 1,
  }
  const entered = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  const errors: unknown[] = []
  let saving: Promise<void> | undefined
  let closing: Promise<void> | undefined
  try {
    await writeFile(
      rosterPath,
      JSON.stringify({
        version: 1,
        complete: true,
        rows: [
          {
            ...route,
            credentialType: 'oauth',
            state: 'active',
            enabled: true,
            addedAt: 0,
          },
        ],
        declined: [],
      }),
      { mode: 0o600 },
    )
    const commit = {
      rosterPath,
      statePath,
      fs: await loadCommonAuthFs(),
      claustrum: await loadCommonAuthClaustrum(),
    }
    const state = createVaultSelectionState({
      readState: () => readVaultProviderState(statePath),
      onError: (error) => errors.push(error),
      source: {
        commitState: (attribution, update, signal) =>
          commitVaultProviderState({
            ...commit,
            attribution,
            update,
            ...(signal ? { signal } : {}),
            async verify() {
              if (!signal) throw new Error('missing save signal')
              const stopped = Promise.withResolvers<void>()
              const abort = () => stopped.resolve()
              signal.addEventListener('abort', abort, { once: true })
              entered.resolve(signal)
              try {
                await Promise.race([stopped.promise, release.promise])
                signal.throwIfAborted()
              } finally {
                signal.removeEventListener('abort', abort)
              }
            },
          }),
      },
    })
    const [row] = vaultAccountRows([route])
    if (!row) throw new Error('missing row')
    state.admitted(row, by)
    state.sink.lastUsed?.(row, Date.now())
    saving = state.flush()
    const signal = await Promise.race([
      entered.promise,
      saving.then(() => undefined),
    ])
    if (!signal)
      throw new Error('save did not enter the locked verification', {
        cause: errors[0],
      })

    const deadline = new AbortController()
    closing = state.flush(deadline.signal)
    deadline.abort(new Error('shutdown deadline reached'))
    expect(signal.aborted).toBe(true)
    await expect(closing).rejects.toThrow('not confirmed before shutdown')
    await saving
    expect(errors).toEqual([])
    expect((await readVaultProviderState(statePath)).accounts).toEqual({})
    const next = await commitVaultProviderState({
      ...commit,
      attribution: by,
      verify: async () => {},
      update: () => ({ metadata: { addedAt: 1, lastUsed: 2 } }),
    })
    expect(next.status).toBe('written')
  } finally {
    release.resolve()
    await Promise.allSettled([saving, closing])
    await rm(directory, { recursive: true, force: true })
  }
})

it('forwards quota commit signals and supplies one when a caller does not', async () => {
  const by = {
    routeId: 'route-a',
    credentialId: 'credential-1',
    accountIdentity: 'identity-a',
    recordVersion: 1,
  }
  const signals: (AbortSignal | undefined)[] = []
  const finish = Promise.withResolvers<void>()
  const state = createVaultSelectionState({
    source: {
      commitState: async (_by, _update, signal) => {
        signals.push(signal)
        await finish.promise
        return { status: 'unchanged' }
      },
      commitStates: async (_entries, signal) => {
        signals.push(signal)
        await finish.promise
        return [{ status: 'unchanged' }]
      },
    },
    readState: async () => ({ schemaVersion: 1, accounts: {} }),
  })
  const caller = new AbortController()
  const quota = { schemaVersion: 1 as const }
  const entries = [{ attribution: by, quota }]
  const single = state.recordQuota(by, quota, caller.signal)
  const batch = state.recordQuotas(entries, caller.signal)
  try {
    const reason = new Error('caller cancelled quota check')
    expect(signals[0]?.aborted).toBe(false)
    expect(signals[1]?.aborted).toBe(false)
    caller.abort(reason)
    expect(signals[0]?.reason).toBe(reason)
    expect(signals[1]?.reason).toBe(reason)
  } finally {
    finish.resolve()
    await Promise.all([single, batch])
  }
  await state.recordQuota(by, quota)
  await state.recordQuotas(entries)
  expect(signals[2]).toBeInstanceOf(AbortSignal)
  expect(signals[3]).toBeInstanceOf(AbortSignal)
})

it('ends a pending quota commit when the caller aborts before the deadline', async () => {
  const by = {
    routeId: 'route-a',
    credentialId: 'credential-1',
    accountIdentity: 'identity-a',
    recordVersion: 1,
  }
  const caller = new AbortController()
  const deadline = new AbortController()
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  const stalled = Promise.withResolvers<{ status: 'unchanged' }>()
  let commitSignal: AbortSignal | undefined
  const state = createVaultSelectionState({
    source: {
      commitState: (_by, _update, signal) => {
        commitSignal = signal
        signal?.addEventListener('abort', () => stalled.reject(signal.reason), {
          once: true,
        })
        return stalled.promise
      },
    },
    readState: async () => ({ schemaVersion: 1, accounts: {} }),
  })
  const result = state.recordQuota(by, { schemaVersion: 1 }, caller.signal)
  try {
    expect(timeout).toHaveBeenCalledWith(30_000)
    expect(commitSignal?.aborted).toBe(false)
    const reason = new Error('caller cancelled quota check')
    caller.abort(reason)
    expect(commitSignal?.reason).toBe(reason)
    expect(deadline.signal.aborted).toBe(false)
    await expect(result).rejects.toBe(reason)
  } finally {
    stalled.resolve({ status: 'unchanged' })
    await Promise.allSettled([result])
    timeout.mockRestore()
  }
})

it('vault routes use configured tracker scores and token balances on a successful dispatch', async () => {
  const h = harness({ respond: async () => okJson() })
  const route = {
    routeId: 'route',
    credentialId: 'credential',
    accountIdentity: 'identity',
    label: 'Account',
  }
  const pool = createVaultAccountPool({
    ...createConfiguredAccountTrackers(
      {
        ...DEFAULT_CONFIG,
        health_score: {
          ...DEFAULT_CONFIG.health_score!,
          initial: 53,
          success_reward: 7,
        },
        token_bucket: {
          max_tokens: 13,
          initial_tokens: 4,
          regeneration_rate_per_minute: 0.1,
        },
      },
      () => FIXED_NOW,
    ),
    now: () => FIXED_NOW,
    source: {
      routes: () => [route],
      refresh: async () => {},
      admit: async () => ({
        ...route,
        accessToken: 'fixture',
        projectId: 'fixture',
        recordVersion: 1,
        expiresAtMs: null,
      }),
      reportServedStatus: async () => false,
    },
  })
  const { healthTracker: health, tokenTracker: token } = pool.selector
  const executor = createRequestExecutor({
    ...h.deps,
    assertAdmission: (signal) => pool.sync(signal),
    accounts: pool.selector,
    config: { ...h.deps.config, account_selection_strategy: 'hybrid' },
    credentials: pool.credentials,
    trackers: { health, token },
  })
  try {
    await pool.sync()
    const row = pool.selector.getAccounts()[0]!
    expect([health.getScore(row.index), token.getTokens(row.index)]).toEqual([
      53, 4,
    ])
    const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
    expect(response.status).toBe(200)
    await response.text()
    expect(h.calls).toHaveLength(1)
    expect([health.getScore(row.index), token.getTokens(row.index)]).toEqual([
      60, 3,
    ])
  } finally {
    await executor.dispose()
    await pool.flush()
    await disposePools()
  }
})

describe('createVaultRequestCredentials', () => {
  it('asks the source for a fresh receipt per send and reports 401 against that receipt', async () => {
    const route = {
      routeId: 'route-1',
      credentialId: 'credential-1',
      accountIdentity: 'identity-1',
      label: 'Work',
    }
    const issued: { recordVersion: number; accessToken: string }[] = []
    const reported: unknown[] = []
    const conditions: { admission: unknown; input: VaultConditionInput }[] = []
    const cleared: unknown[] = []
    const source = {
      admit: async (ref: typeof route, signal?: AbortSignal) => {
        expect(ref).toBe(route)
        expect(signal).toBeUndefined()
        const admission = {
          routeId: ref.routeId,
          credentialId: ref.credentialId,
          accountIdentity: ref.accountIdentity,
          recordVersion: issued.length + 1,
          projectId: `project-${issued.length + 1}`,
          accessToken: `token-${issued.length + 1}`,
          expiresAtMs: null,
        }
        issued.push(admission)
        return admission
      },
      reportServedStatus: async (admission: unknown, status: number) => {
        reported.push({ admission, status })
        return status === 401
      },
      reportCondition: async (
        admission: unknown,
        input: VaultConditionInput,
      ) => {
        conditions.push({ admission, input })
        return 'reported' as const
      },
      clearCondition: async (admission: unknown) => {
        cleared.push(admission)
        return 'reported' as const
      },
    }
    const credentials = createVaultRequestCredentials(source)
    const [account] = vaultAccountRows([route])
    if (!account) throw new Error('missing row')
    const first = await credentials.admit({ account, signal: undefined })
    const second = await credentials.admit({ account, signal: undefined })
    // The token is readable for the send but never copied by a spread or
    // serialization of the grant.
    expect(JSON.stringify(first)).not.toContain('token-1')
    expect('accessToken' in { ...first }).toBe(false)
    expect([first.accessToken, second.accessToken]).toEqual([
      'token-1',
      'token-2',
    ])
    expect([first.projectId, second.projectId]).toEqual([
      'project-1',
      'project-2',
    ])
    expect(first.recordVersion).toBe(1)
    await first.report401(401)
    expect(reported).toEqual([{ admission: issued[0], status: 401 }])
    const input = {
      reason: 'provider_ineligible',
      providerStatus: 403,
    } as const
    expect(await first.reportCondition?.(input)).toBe('reported')
    expect(conditions).toHaveLength(1)
    expect(conditions[0]?.admission).toBe(issued[0])
    expect(conditions[0]?.input).toBe(input)
    expect(await second.clearCondition?.()).toBe('reported')
    expect(cleared).toHaveLength(1)
    expect(cleared[0]).toBe(issued[1])
  })
})

describe('vault account rows', () => {
  const route = (credentialId: string, accountIdentity = 'identity-a') => ({
    routeId: 'route-a',
    credentialId,
    accountIdentity,
    label: 'Work',
  })

  it("keeps a route's selection state only while its credential and account stay the same", () => {
    const selector = new AccountSelector({ now: () => 1_000 })
    selector.resetAccounts(vaultAccountRows([route('credential-1')]))
    const [first] = selector.getAccounts()
    if (!first) throw new Error('missing row')
    selector.markAccountCoolingDown(first, 60_000, 'auth-failure')

    selector.replaceAccounts(vaultAccountRows([route('credential-1')]), {
      keyOf: vaultAccountRowKey,
      refresh: refreshVaultAccountRow,
    })
    expect(selector.getAccounts()[0]?.coolingDownUntil).toBe(61_000)

    selector.replaceAccounts(vaultAccountRows([route('credential-2')]), {
      keyOf: vaultAccountRowKey,
      refresh: refreshVaultAccountRow,
    })
    expect(selector.getAccounts()[0]?.coolingDownUntil).toBeUndefined()
    // Rows carry the route and selection metadata only.
    expect(Object.keys(selector.getAccounts()[0] ?? {}).sort()).toEqual([
      'enabled',
      'index',
      'lastUsed',
      'rateLimitResetTimes',
      'route',
      'touchedForQuota',
    ])
  })
})

describe('createVaultSelectionState', () => {
  const route = (credentialId: string, accountIdentity = 'identity-a') => ({
    routeId: 'route-a',
    credentialId,
    accountIdentity,
    label: 'Work',
  })
  const attribution = (recordVersion: number): VaultStateAttribution => ({
    routeId: 'route-a',
    credentialId: 'credential-1',
    accountIdentity: 'identity-a',
    recordVersion,
  })

  /** An owned stand-in for the source's fenced commit over one file. */
  function stateFile(initial: Record<string, VaultAccountState> = {}) {
    const accounts: Record<string, VaultAccountState> = { ...initial }
    const commits: VaultStateAttribution[] = []
    let refuse: Error | undefined
    return {
      accounts,
      commits,
      refuseNext(error: Error) {
        refuse = error
      },
      read: async (): Promise<VaultProviderStateFile> => ({
        schemaVersion: 1,
        accounts: { ...accounts },
      }),
      commitState: async (
        by: VaultStateAttribution,
        update: (
          current: VaultAccountState | undefined,
        ) => Omit<VaultAccountState, 'observed'> | null | undefined,
      ) => {
        commits.push(by)
        if (refuse) {
          const error = refuse
          refuse = undefined
          throw error
        }
        const next = update(accounts[by.accountIdentity])
        if (next === undefined || next === null)
          return { status: 'unchanged' as const }
        expect(Object.hasOwn(next, 'observed')).toBe(false)
        const state: VaultAccountState = {
          ...next,
          observed: {
            routeId: by.routeId,
            credentialId: by.credentialId,
            recordVersion: by.recordVersion,
          },
        }
        accounts[by.accountIdentity] = state
        return { status: 'written' as const, state }
      },
    }
  }

  function scheduledState() {
    const clock = vaultWaitClock()
    const file = stateFile()
    const report = Promise.withResolvers<unknown>()
    const state = createVaultSelectionState({
      source: file,
      readState: file.read,
      now: clock.now,
      scheduleSave: clock.schedule,
      onError: report.resolve,
    })
    const [row] = vaultAccountRows([route('credential-1')])
    if (!row) throw new Error('missing vault row')
    state.admitted(row, attribution(1))
    return { clock, file, report: report.promise, state, row }
  }

  it('saves a background-only vault limit clear one second after the mark', async () => {
    const { clock, file, state, row } = scheduledState()
    const previous = clock.now() - 10
    file.accounts['identity-a'] = {
      observed: attribution(1),
      metadata: {
        addedAt: previous,
        lastUsed: previous,
        rateLimitResetTimes: { gemini: previous + 60_000 },
        rateLimitWrittenAt: { gemini: previous },
      },
    }
    state.sink.rateLimit?.(row, 'gemini', 'clear')

    clock.advance(999)
    await Promise.resolve()
    expect(file.commits).toHaveLength(0)
    clock.advance(1)
    await Promise.resolve()
    expect(file.commits).toHaveLength(1)
    expect(
      file.accounts['identity-a']?.metadata?.rateLimitResetTimes?.gemini,
    ).toBeUndefined()
  })

  it('saves several vault marks together one second after the last mark', async () => {
    const { clock, file, state, row } = scheduledState()
    const mark = () => {
      row.lastUsed = clock.now()
      state.sink.lastUsed?.(row, row.lastUsed)
    }
    mark()
    clock.advance(400)
    mark()
    clock.advance(400)
    mark()
    clock.advance(999)
    await Promise.resolve()
    expect(file.commits).toHaveLength(0)
    expect(clock.pending()).toBe(1)

    clock.advance(1)
    await Promise.resolve()
    expect(file.commits).toHaveLength(1)
    expect(file.accounts['identity-a']?.metadata?.lastUsed).toBe(row.lastUsed)
  })

  it('cancels the vault debounce when a request asks to save', async () => {
    const { clock, file, state, row } = scheduledState()
    row.lastUsed = clock.now()
    state.sink.lastUsed?.(row, row.lastUsed)
    clock.advance(500)
    expect(clock.pending()).toBe(1)

    state.sink.requestSave?.()
    await Promise.resolve()
    expect(file.commits).toHaveLength(1)
    expect(clock.pending()).toBe(0)
    clock.advance(1_000)
    await Promise.resolve()
    expect(file.commits).toHaveLength(1)
  })

  it('reports a failed debounced vault save without scheduling a retry', async () => {
    const { clock, file, report, state, row } = scheduledState()
    const failure = new Error('ordinary vault write refused')
    file.refuseNext(failure)
    state.sink.lastUsed?.(row, clock.now())
    clock.advance(1_000)
    await Promise.resolve()
    expect(file.commits).toHaveLength(1)

    await expect(report).resolves.toBe(failure)
    expect(clock.pending()).toBe(0)
    await state.flush()
    expect(file.commits).toHaveLength(2)
  })

  it('restores state only onto the route and credential it was written for', async () => {
    const file = stateFile({
      'identity-a': {
        observed: {
          routeId: 'route-a',
          credentialId: 'credential-1',
          recordVersion: 2,
        },
        metadata: {
          addedAt: 1,
          lastUsed: 50,
          coolingDownUntil: 9_000,
          cooldownReason: 'auth-failure',
          rateLimitResetTimes: { claude: 7_000 },
        },
        quota: {
          schemaVersion: 1,
          cachedQuota: { gemini: { remainingFraction: 0.4, modelCount: 2 } },
          cachedQuotaUpdatedAt: 40,
        },
      },
    })
    const state = createVaultSelectionState({
      source: file,
      readState: file.read,
    })
    const [same] = vaultAccountRows([route('credential-1')])
    const [replaced] = vaultAccountRows([route('credential-2')])
    const [other] = vaultAccountRows([route('credential-1', 'identity-b')])
    if (!same || !replaced || !other) throw new Error('missing rows')
    await state.hydrate([same, replaced, other])
    expect(same).toMatchObject({
      lastUsed: 50,
      coolingDownUntil: 9_000,
      cooldownReason: 'auth-failure',
      rateLimitResetTimes: { claude: 7_000 },
      cachedQuota: { gemini: { remainingFraction: 0.4, modelCount: 2 } },
      cachedQuotaUpdatedAt: 40,
    })
    expect(replaced.coolingDownUntil).toBeUndefined()
    expect(replaced.lastUsed).toBe(0)
    expect(other.coolingDownUntil).toBeUndefined()
  })

  it('issue69 kept older insula evidence cannot clear a fresh vault mark, but newer quota can', async () => {
    let now = 10_000
    const file = stateFile()
    const state = createVaultSelectionState({
      source: file,
      readState: file.read,
      now: () => now,
    })
    const selector = new AccountSelector({ sink: state.sink, now: () => now })
    selector.resetAccounts(vaultAccountRows([route('credential-1')]))
    const row = selector.getAccounts()[0]!
    state.admitted(row, attribution(1))
    const key = 'gemini:gemini-3.8-flash'
    const wait = 65 * 60 * 60 * 1000
    row.cachedQuota = {
      gemini: {
        modelCount: 1,
        remainingFraction: 0,
        resetTime: new Date(now + wait).toISOString(),
      },
    }
    row.cachedQuotaUpdatedAt = now
    selector.markRateLimitedWithReason(
      row,
      'gemini',
      'gemini-3.8-flash',
      'QUOTA_EXHAUSTED',
      wait,
    )
    await state.flush()
    const reading = (at: number) => ({
      schemaVersion: 1 as const,
      cachedQuotaUpdatedAt: at,
      cachedQuota: {
        gemini: {
          remainingFraction: 0.9,
          modelCount: 1,
          windows: [quotaWindow('5h', 0.9), quotaWindow('weekly', 0.9)],
        },
      },
    })
    // A kept reading retains the producer's old checkedAt, not the poll time.
    await state.recordQuota(attribution(1), reading(now - 1))
    expect(
      file.accounts['identity-a']?.metadata?.rateLimitResetTimes?.[key],
    ).toBe(now + 65 * 60 * 60 * 1000)
    now += 1
    await state.recordQuota(attribution(1), reading(now))
    expect(
      file.accounts['identity-a']?.metadata?.rateLimitResetTimes?.[key],
    ).toBeUndefined()
    // A stale queued selection snapshot must not resurrect the cleared mark.
    state.sink.lastUsed?.(row, now)
    await state.flush()
    expect(
      file.accounts['identity-a']?.metadata?.rateLimitResetTimes?.[key],
    ).toBeUndefined()
  })

  it('issue69 vault clear rechecks the current mark inside the commit callback', async () => {
    const key = 'gemini:gemini-3.8-flash'
    const file = stateFile({
      'identity-a': {
        observed: {
          routeId: 'route-a',
          credentialId: 'credential-1',
          recordVersion: 1,
        },
        metadata: {
          addedAt: 1,
          lastUsed: 0,
          rateLimitResetTimes: { [key]: 99_000 },
          rateLimitWrittenAt: { [key]: 100 },
        },
      },
    })
    const state = createVaultSelectionState({
      source: {
        commitState: async (by, update) => {
          const current = file.accounts['identity-a']!
          file.accounts['identity-a'] = {
            ...current,
            metadata: {
              ...current.metadata!,
              rateLimitResetTimes: { [key]: 199_000 },
              rateLimitWrittenAt: { [key]: 300 },
            },
          }
          return file.commitState(by, update)
        },
      },
      readState: file.read,
      now: () => 400,
    })
    await state.recordQuota(attribution(1), {
      schemaVersion: 1,
      cachedQuotaUpdatedAt: 200,
      cachedQuota: {
        gemini: {
          remainingFraction: 1,
          modelCount: 1,
          windows: [quotaWindow('5h', 1), quotaWindow('weekly', 1)],
        },
      },
    })
    expect(
      file.accounts['identity-a']?.metadata?.rateLimitResetTimes?.[key],
    ).toBe(199_000)
  })

  it('issue69 legacy vault marks are stamped on load and clear after a newer poll', async () => {
    const key = 'gemini:gemini-3.8-flash'
    const file = stateFile({
      'identity-a': {
        observed: {
          routeId: 'route-a',
          credentialId: 'credential-1',
          recordVersion: 1,
        },
        metadata: {
          addedAt: 1,
          lastUsed: 0,
          rateLimitResetTimes: { [key]: 99_000_000 },
        },
      },
    })
    let now = 1_000
    const state = createVaultSelectionState({
      source: file,
      readState: file.read,
      now: () => now,
    })
    await state.hydrate(vaultAccountRows([route('credential-1')]))
    expect(
      file.accounts['identity-a']?.metadata?.rateLimitWrittenAt?.[key],
    ).toBe(1_000)
    now += 1
    await state.recordQuota(attribution(1), {
      schemaVersion: 1,
      cachedQuotaUpdatedAt: now,
      cachedQuota: {
        gemini: {
          remainingFraction: 1,
          modelCount: 1,
          windows: [quotaWindow('5h', 1), quotaWindow('weekly', 1)],
        },
      },
    })
    expect(
      file.accounts['identity-a']?.metadata?.rateLimitResetTimes?.[key],
    ).toBeUndefined()
  })

  it('saves selector transitions attributed to the receipt that last served the row', async () => {
    const file = stateFile()
    const state = createVaultSelectionState({
      source: file,
      readState: file.read,
      now: () => 100,
    })
    const selector = new AccountSelector({ sink: state.sink, now: () => 1_000 })
    selector.resetAccounts(vaultAccountRows([route('credential-1')]))
    const [row] = selector.getAccounts()
    if (!row) throw new Error('missing row')

    // Not yet served in this process: nothing to attribute the write to.
    selector.markAccountCoolingDown(row, 60_000, 'auth-failure')
    await state.flush()
    expect(file.commits).toEqual([])

    state.admitted(row, attribution(5))
    await state.flush()
    expect(file.commits).toEqual([attribution(5)])
    expect(file.accounts['identity-a']).toMatchObject({
      observed: { credentialId: 'credential-1', recordVersion: 5 },
      metadata: {
        addedAt: 100,
        coolingDownUntil: 61_000,
        cooldownReason: 'auth-failure',
      },
    })
  })

  for (const landed of [false, true]) {
    it(`retries an uncertain vault rate-limit write (already landed: ${landed})`, async () => {
      const file = stateFile()
      const error = new Error('lock lost')
      const errors: unknown[] = []
      let attempts = 0
      let now = 1_000
      const state = createVaultSelectionState({
        source: {
          commitState: async (by, update) => {
            if (++attempts !== 1) return file.commitState(by, update)
            if (landed) await file.commitState(by, update)
            return { status: 'uncertain', error }
          },
        },
        readState: file.read,
        now: () => now,
        onError: (failure) => errors.push(failure),
      })
      const selector = new AccountSelector({ sink: state.sink, now: () => now })
      selector.resetAccounts(vaultAccountRows([route('credential-1')]))
      const [row] = selector.getAccounts()
      if (!row) throw new Error('missing row')
      state.admitted(row, attribution(5))

      selector.markRateLimited(row, 60_000, 'gemini')
      await state.flush()
      expect(errors).toEqual([error])
      expect(attempts).toBe(1)
      const firstWrite = file.accounts['identity-a']
      expect(firstWrite?.metadata?.rateLimitResetTimes?.gemini).toBe(
        landed ? 61_000 : undefined,
      )

      now = 2_000
      await state.flush()
      expect(attempts).toBe(2)
      expect(errors).toEqual([error])
      expect(file.accounts['identity-a']?.metadata).toMatchObject({
        rateLimitResetTimes: { gemini: 61_000 },
        rateLimitWrittenAt: { gemini: 1_000 },
      })
      if (landed) expect(file.accounts['identity-a']).toEqual(firstWrite)
    })
  }

  it('retries a vault rate-limit write that returned unchanged', async () => {
    const file = stateFile()
    const errors: unknown[] = []
    let attempts = 0
    const state = createVaultSelectionState({
      source: {
        commitState: async (by, update) => {
          if (++attempts === 1) return { status: 'unchanged' }
          return file.commitState(by, update)
        },
      },
      readState: file.read,
      onError: (error) => errors.push(error),
    })
    const selector = new AccountSelector({ sink: state.sink, now: () => 1_000 })
    selector.resetAccounts(vaultAccountRows([route('credential-1')]))
    const [row] = selector.getAccounts()
    if (!row) throw new Error('missing row')
    state.admitted(row, attribution(5))

    selector.markRateLimited(row, 60_000, 'gemini')
    await state.flush()
    expect(errors).toHaveLength(1)
    expect(file.accounts['identity-a']).toBeUndefined()

    await state.flush()
    expect(errors).toHaveLength(1)
    expect(
      file.accounts['identity-a']?.metadata?.rateLimitResetTimes?.gemini,
    ).toBe(61_000)
  })

  it('keeps newer vault observations queued during an uncertain write', async () => {
    const file = stateFile()
    const error = new Error('lock lost')
    const errors: unknown[] = []
    const entered = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<void>()
    let attempts = 0
    let now = 1_000
    const state = createVaultSelectionState({
      source: {
        commitState: async (by, update) => {
          if (++attempts !== 1) return file.commitState(by, update)
          entered.resolve()
          await reply.promise
          return { status: 'uncertain', error }
        },
      },
      readState: file.read,
      now: () => now,
      onError: (failure) => errors.push(failure),
    })
    const selector = new AccountSelector({ sink: state.sink, now: () => now })
    selector.resetAccounts(vaultAccountRows([route('credential-1')]))
    const [row] = selector.getAccounts()
    if (!row) throw new Error('missing row')
    state.admitted(row, attribution(5))
    selector.markRateLimited(row, 60_000, 'gemini')
    selector.markRateLimited(row, 60_000, 'claude')
    selector.clearAllRateLimitsForFamily('gemini')
    const first = state.flush()
    try {
      await Promise.race([entered.promise, first])
      expect(attempts).toBe(1)
      now = 2_000
      selector.markRateLimited(row, 120_000, 'gemini')
    } finally {
      reply.resolve()
      await first
    }

    expect(errors).toEqual([error])
    await state.flush()
    expect(attempts).toBe(2)
    expect(errors).toEqual([error])
    expect(file.accounts['identity-a']?.metadata).toMatchObject({
      rateLimitResetTimes: { gemini: 122_000, claude: 61_000 },
      rateLimitWrittenAt: { gemini: 2_000, claude: 1_000 },
    })
  })

  it('drops a change the source refuses instead of re-attributing it', async () => {
    const file = stateFile()
    const errors: unknown[] = []
    const state = createVaultSelectionState({
      source: file,
      readState: file.read,
      onError: (error) => errors.push(error),
    })
    const selector = new AccountSelector({ sink: state.sink, now: () => 1_000 })
    selector.resetAccounts(vaultAccountRows([route('credential-1')]))
    const [row] = selector.getAccounts()
    if (!row) throw new Error('missing row')
    state.admitted(row, attribution(5))
    selector.markAccountCoolingDown(row, 60_000, 'auth-failure')
    file.refuseNext(
      new VaultProviderStateError('binding-stale', 'binding changed'),
    )
    await state.flush()
    expect(errors).toHaveLength(1)
    await state.flush()
    expect(file.commits).toHaveLength(1)
    expect(file.accounts['identity-a']).toBeUndefined()
  })

  const otherRefusals: [string, () => Error | Promise<Error>][] = [
    [
      'invalid-attribution',
      () =>
        new VaultProviderStateError(
          'invalid-attribution',
          'attribution refused',
        ),
    ],
    [
      'version-changed',
      () =>
        new AntigravityVaultSourceError(
          'state-unavailable',
          'proof refused',
          'version-changed',
        ),
    ],
    [
      'sidecar-not-configured',
      () =>
        new AntigravityVaultSourceError(
          'state-unavailable',
          'missing sidecar configuration',
          'sidecar-not-configured',
        ),
    ],
  ]
  for (const kind of [
    'route-unavailable',
    'identity-contradicted',
    'identity-unasserted',
    'api-key-refused',
    'project-missing',
    'invalid-receipt',
  ] as const) {
    otherRefusals.push([
      kind,
      () => new AntigravityVaultSourceError(kind, 'proof refused'),
    ])
  }
  for (const kind of [
    'route-unavailable',
    'route-declined',
    'identity-changed',
    'identity-unasserted',
    'invalid-material',
  ] as const) {
    otherRefusals.push([
      `Claustrum ${kind}`,
      async () => {
        const { ClaustrumConsumerError } = await loadCommonAuthClaustrum()
        return new ClaustrumConsumerError(kind, 'proof refused')
      },
    ])
  }
  for (const code of [
    'not_found',
    'declined',
    'disabled',
    'identity_changed',
    'missing_identity',
    'invalid_record_version',
  ]) {
    otherRefusals.push([
      `vault ${code}`,
      async () => {
        const { ClaustrumCredentialError } = await loadCommonAuthClaustrum()
        return new ClaustrumCredentialError(code, 'permanent', 'gone')
      },
    ])
  }
  it.each(
    otherRefusals,
  )('drops a selection write for permanent failure %s', async (_label, refusal) => {
    const file = stateFile()
    const errors: unknown[] = []
    const state = createVaultSelectionState({
      source: file,
      readState: file.read,
      onError: (error) => errors.push(error),
    })
    const [row] = vaultAccountRows([route('credential-1')])
    if (!row) throw new Error('missing row')
    const by = attribution(5)
    state.admitted(row, by)
    state.sink.lastUsed?.(row, 1_234)
    const error = await refusal()
    file.refuseNext(error)
    await state.flush()
    await state.flush(new AbortController().signal)
    expect(errors).toEqual([error])
    expect(file.commits).toEqual([by])
    expect(file.accounts).toEqual({})
  })

  it('records a quota reading without touching the stored selection state', async () => {
    const file = stateFile({
      'identity-a': {
        observed: {
          routeId: 'route-a',
          credentialId: 'credential-1',
          recordVersion: 5,
        },
        metadata: { addedAt: 1, lastUsed: 2, lastSwitchReason: 'rotation' },
      },
    })
    const state = createVaultSelectionState({
      source: file,
      readState: file.read,
    })
    const quota = {
      schemaVersion: 1 as const,
      cachedQuota: { gemini: { remainingFraction: 0.8, modelCount: 3 } },
      cachedQuotaUpdatedAt: 77,
    }
    const result = await state.recordQuota(attribution(5), quota)
    expect(result.status).toBe('written')
    expect(file.accounts['identity-a']).toMatchObject({
      metadata: { addedAt: 1, lastUsed: 2, lastSwitchReason: 'rotation' },
      quota,
    })
  })
})

describe('createVaultAccountPool', () => {
  it('owns one selector whose new rows get stored state and whose kept rows keep theirs', async () => {
    let routes = [
      {
        routeId: 'route-a',
        credentialId: 'credential-1',
        accountIdentity: 'identity-a',
        label: 'A',
      },
    ]
    let refreshes = 0
    let failNext = true
    const stored: VaultProviderStateFile = {
      schemaVersion: 1,
      accounts: {
        'identity-b': {
          observed: {
            routeId: 'route-b',
            credentialId: 'credential-b',
            recordVersion: 1,
          },
          metadata: { addedAt: 1, lastUsed: 77 },
        },
      },
    }
    const pool = createVaultAccountPool({
      source: {
        refresh: async () => {
          refreshes += 1
          if (failNext) {
            failNext = false
            throw new Error('vault unavailable')
          }
          return undefined
        },
        routes: () => routes,
        admit: async () => {
          throw new Error('no send in this test')
        },
        reportServedStatus: async () => false,
      },
      durable: {
        source: {
          attribution: () => {
            throw new Error('no admission in this test')
          },
          commitState: async () => ({ status: 'unchanged' }),
        },
        readState: async () => stored,
      },
      now: () => 1_000,
    })
    // A failed first roster read is retried by the next sync.
    await expect(pool.sync()).rejects.toThrow('vault unavailable')
    await pool.sync()
    expect(refreshes).toBe(2)
    const [a] = pool.selector.getAccounts()
    if (!a) throw new Error('missing row')
    pool.selector.markAccountCoolingDown(a, 60_000, 'auth-failure')

    routes = [
      ...routes,
      {
        routeId: 'route-b',
        credentialId: 'credential-b',
        accountIdentity: 'identity-b',
        label: 'B',
      },
    ]
    await pool.sync()
    const [keptA, addedB] = pool.selector.getAccounts()
    expect(keptA?.coolingDownUntil).toBe(61_000)
    expect(addedB?.lastUsed).toBe(77)
    expect(refreshes).toBe(2)
  })
})

describe('vault pools sharing one provider-state file', () => {
  const model = 'gemini-3.8-flash'
  const key = `gemini:${model}`
  const limitMs = 5 * 60 * 60 * 1000
  let f: Awaited<ReturnType<typeof fixture>>

  function markUntaggedQuota(
    { pool, row }: Awaited<ReturnType<typeof f.open>>,
    wait: number,
  ) {
    row.cachedQuota = {
      gemini: {
        modelCount: 1,
        remainingFraction: 0,
        resetTime: new Date(f.now() + wait).toISOString(),
      },
    }
    row.cachedQuotaUpdatedAt = f.now()
    pool.selector.markRateLimitedWithReason(
      row,
      'gemini',
      model,
      'QUOTA_EXHAUSTED',
      wait,
    )
  }

  beforeEach(async () => {
    f = await fixture()
  })

  afterEach(async () => {
    await f?.close()
  })

  async function fixture() {
    const fs = await loadCommonAuthFs()
    const dir = await mkdtemp(join(tmpdir(), 'agy-location-state-'))
    const statePath = join(dir, 'state.json')
    let by: VaultStateAttribution = {
      routeId: 'vault:a',
      credentialId: 'credential-a',
      accountIdentity: 'account-a',
      recordVersion: 1,
    }
    const route = () => ({
      routeId: by.routeId,
      credentialId: by.credentialId,
      accountIdentity: by.accountIdentity,
      label: 'Work',
    })
    let now = 1_000
    const source: VaultRequestSource = {
      refresh: async () => undefined,
      routes: () => [route()],
      admit: async () => ({
        ...by,
        accessToken: 'fixture-access',
        projectId: 'fixture-project',
        expiresAtMs: null,
      }),
      reportServedStatus: async () => false,
    }
    const readState = () => readVaultProviderState(statePath)
    let reads = 0
    let readFailure: Error | undefined
    const readDiagnostics: unknown[][] = []
    const durable: NonNullable<VaultAccountPoolOptions['durable']> = {
      stateFile: statePath,
      async readState() {
        reads++
        if (readFailure) {
          const error = readFailure
          readFailure = undefined
          throw error
        }
        return readState()
      },
      onReadFailure: (...details) => {
        readDiagnostics.push(details)
      },
      source: {
        attribution: () => by,
        commitState: (attribution, update) =>
          commitVaultProviderState({
            claustrum: {
              isDeclined: () => false,
              async mutateVaultRoster(_path, change) {
                const outcome = await change(
                  {
                    version: 1,
                    complete: true,
                    declined: [],
                    rows: [
                      {
                        ...route(),
                        credentialType: 'oauth',
                        state: 'active',
                        enabled: true,
                        addedAt: 1,
                      },
                    ],
                  },
                  { assertOwned: async () => undefined },
                )
                return outcome.result
              },
            },
            fs,
            rosterPath: join(dir, 'roster.json'),
            statePath,
            attribution,
            verify: async () => undefined,
            update,
          }),
      },
    }
    return {
      now: () => now,
      advance: (ms: number) => (now += ms),
      read: async () => (await readState()).accounts[by.accountIdentity],
      async writeLegacyRepublish(writtenAt: number, reset: number) {
        const file = await readState()
        const account = file.accounts[by.accountIdentity]!
        await fs.writeJsonAtomic(statePath, {
          ...file,
          accounts: {
            ...file.accounts,
            [by.accountIdentity]: {
              ...account,
              metadata: {
                ...account.metadata,
                rateLimitResetTimes: { [key]: reset },
                rateLimitWrittenAt: { [key]: writtenAt },
                rateLimitRemovedAt: { [key]: writtenAt },
              },
            },
          },
        })
      },
      reads: () => reads,
      readDiagnostics,
      failRead: (error: Error) => {
        readFailure = error
      },
      close: () => rm(dir, { recursive: true, force: true }),
      replaceCredential: () => {
        by = { ...by, credentialId: 'credential-b' }
      },
      async open() {
        const pool = createVaultAccountPool({ source, durable, now: () => now })
        await pool.sync()
        const [row] = pool.selector.rows
        if (!row) throw new Error('missing vault row')
        await pool.credentials.admit({ account: row, signal: undefined })
        return { pool, row }
      },
      async checkQuota(
        pool: VaultAccountPool,
        observedAt = now,
        remainingFraction = 0.8,
        window: '5h' | 'weekly' | 'both' = '5h',
      ) {
        expect(
          await checkVaultQuota({
            pool,
            fetchReading: async () => ({
              quota: {
                groups: {
                  gemini: {
                    remainingFraction,
                    modelCount: 1,
                    windows:
                      window === 'both'
                        ? [
                            quotaWindow('5h', remainingFraction),
                            quotaWindow('weekly', remainingFraction),
                          ]
                        : [quotaWindow(window, remainingFraction)],
                  },
                },
                modelCount: 1,
              },
              quotaAttribution: by,
              observedAt,
            }),
            signal: new AbortController().signal,
            now: () => now,
          }),
        ).toEqual({ checked: 1, notChecked: 0 })
        await pool.flush()
      },
      async writeUndatedQuota(pool: VaultAccountPool) {
        const result = await pool.state?.recordQuota(by, {
          schemaVersion: 1,
          cachedQuota: { gemini: { remainingFraction: 0.8, modelCount: 1 } },
        })
        expect(result?.status).toBe('written')
      },
    }
  }

  it('a kept vault row stops routing until a shared limit resets', async () => {
    const a = await f.open()
    const b = await f.open()
    const pick = () =>
      b.pool.selector.getCurrentOrNextForFamily('gemini', model)
    expect(pick()).toBe(b.row)

    const firstWrite = f.advance(100)
    a.pool.selector.markRateLimited(a.row, limitMs / 2, 'gemini', model)
    await a.pool.flush()
    await b.pool.sync()
    expect(pick()).toBeNull()
    expect(b.row.rateLimitWrittenAt?.[key]).toBe(firstWrite)

    const secondWrite = f.advance(100)
    const reset = secondWrite + limitMs
    a.pool.selector.markRateLimited(a.row, limitMs, 'gemini', model)
    await a.pool.flush()
    await b.pool.sync()
    expect(b.row.rateLimitResetTimes[key]).toBe(reset)
    expect(b.row.rateLimitWrittenAt?.[key]).toBe(secondWrite)

    f.advance(100)
    a.pool.selector.markRateLimited(a.row, 1_000, 'gemini', model)
    await a.pool.flush()
    expect((await f.read())?.metadata?.rateLimitWrittenAt?.[key]).toBe(
      secondWrite,
    )
    await b.pool.sync()
    expect(b.row.rateLimitResetTimes[key]).toBe(reset)
    expect(b.row.rateLimitWrittenAt?.[key]).toBe(secondWrite)

    f.advance(reset - f.now() - 1)
    expect(pick()).toBeNull()
    f.advance(1)
    expect(pick()).toBe(b.row)
  })

  it('keeps a longer active backoff when a new vault pool loads a later shorter mark', async () => {
    const writer = await f.open()
    const observer = await f.open()
    const pick = ({ pool }: Awaited<ReturnType<typeof f.open>>) =>
      pool.selector.getCurrentOrNextForFamily('gemini', model)
    expect(pick(observer)).toBe(observer.row)

    writer.pool.selector.markRateLimited(writer.row, 120_000, 'gemini', model)
    await writer.pool.flush()
    await observer.pool.sync()
    expect(pick(observer)).toBeNull()

    f.advance(100)
    writer.pool.selector.markRateLimited(writer.row, 1_000, 'gemini', model)
    await writer.pool.flush()
    await observer.pool.sync()

    f.advance(1_900)
    const reloaded = await f.open()
    expect(pick(observer)).toBeNull()
    expect(pick(reloaded)).toBeNull()

    f.advance(117_999)
    expect(pick(observer)).toBeNull()
    expect(pick(reloaded)).toBeNull()

    f.advance(1)
    expect(pick(observer)).toBe(observer.row)
    expect(pick(reloaded)).toBe(reloaded.row)
  })

  it('imports a longer backoff on a kept vault row even if it was observed earlier', async () => {
    const writer = await f.open()
    const observer = await f.open()
    f.advance(100)
    writer.pool.selector.markRateLimited(writer.row, 1_000, 'gemini', model)
    await writer.pool.flush()
    await observer.pool.sync()
    expect(observer.row.rateLimitResetTimes[key]).toBe(2_100)

    const earlier = f.advance(-100)
    writer.pool.selector.markRateLimited(writer.row, 120_000, 'gemini', model)
    await writer.pool.flush()
    f.advance(2_000)
    await observer.pool.sync()
    expect(observer.row.rateLimitResetTimes[key]).toBe(121_000)
    expect(observer.row.rateLimitWrittenAt?.[key]).toBe(earlier)
  })

  it('a five-hour vault reading leaves a weekly mark on disk and on the kept row', async () => {
    const a = await f.open()
    const b = await f.open()
    const weekly = 65 * 60 * 60 * 1000
    const reset = f.now() + weekly
    markUntaggedQuota(a, weekly)
    await a.pool.flush()

    f.advance(100)
    await f.checkQuota(b.pool)
    expect((await f.read())?.metadata?.rateLimitResetTimes?.[key]).toBe(reset)
    await a.pool.sync()
    expect(a.row.rateLimitResetTimes[key]).toBe(reset)
    expect(
      a.pool.selector.getCurrentOrNextForFamily('gemini', model),
    ).toBeNull()

    f.advance(100)
    await f.checkQuota(b.pool, f.now(), 0.8, 'both')
    expect(
      (await f.read())?.metadata?.rateLimitResetTimes?.[key],
    ).toBeUndefined()
    await a.pool.sync()
    expect(a.pool.selector.getCurrentOrNextForFamily('gemini', model)).toBe(
      a.row,
    )
  })

  it('a kept vault row rejects a republished mark that a reading removed', async () => {
    const a = await f.open()
    const weekly = 65 * 60 * 60 * 1000
    const oldWrite = f.now()
    markUntaggedQuota(a, weekly)
    await a.pool.flush()
    const b = await f.open()
    expect(b.row.rateLimitWrittenAt?.[key]).toBe(oldWrite)

    f.advance(100)
    await f.checkQuota(b.pool, f.now(), 0.8, 'both')
    expect(b.row.rateLimitResetTimes[key]).toBeUndefined()
    f.advance(100)
    await f.checkQuota(b.pool)
    expect(b.row.cachedQuota?.gemini?.windows?.[0]?.window).toBe('5h')

    // A has not seen the weekly reading and saves its old mark with usage.
    a.pool.selector.recordRequest(a.row.index, 'gemini')
    await a.pool.flush()
    const metadata = (await f.read())?.metadata
    expect(metadata?.rateLimitRemovedAt?.[key]).toBe(oldWrite)
    expect(metadata?.rateLimitWrittenAt?.[key]).toBeUndefined()
    await b.pool.sync()
    expect(b.pool.selector.getCurrentOrNextForFamily('gemini', model)).toBe(
      b.row,
    )
    expect(b.row.rateLimitResetTimes[key]).toBeUndefined()

    const newWrite = f.advance(100)
    a.pool.selector.markRateLimited(a.row, weekly, 'gemini', model)
    await a.pool.flush()
    await b.pool.sync()
    expect(b.row.rateLimitWrittenAt?.[key]).toBe(newWrite)
    expect(
      b.pool.selector.getCurrentOrNextForFamily('gemini', model),
    ).toBeNull()
  })

  it('another vault location and a restart reject a removed mark after a stale usage save', async () => {
    const a = await f.open()
    const c = await f.open()
    const weekly = 65 * 60 * 60 * 1_000
    markUntaggedQuota(a, weekly)
    await a.pool.flush()
    const b = await f.open()

    f.advance(100)
    await f.checkQuota(b.pool, f.now(), 0.8, 'both')
    f.advance(100)
    await f.checkQuota(b.pool)
    a.pool.selector.recordRequest(a.row.index, 'gemini')
    await a.pool.flush()

    await c.pool.sync()
    expect(c.pool.selector.getCurrentOrNextForFamily('gemini', model)).toBe(
      c.row,
    )
    const restarted = await f.open()
    expect(
      restarted.pool.selector.getCurrentOrNextForFamily('gemini', model),
    ).toBe(restarted.row)

    const newWrite = f.advance(100)
    a.pool.selector.markRateLimited(a.row, weekly, 'gemini', model)
    await a.pool.flush()
    for (const { pool, row } of [c, restarted]) {
      await pool.sync()
      expect(row.rateLimitWrittenAt?.[key]).toBe(newWrite)
      expect(
        pool.selector.getCurrentOrNextForFamily('gemini', model),
      ).toBeNull()
    }
    expect(
      (await f.read())?.metadata?.rateLimitRemovedAt?.[key],
    ).toBeUndefined()
  })

  it('kept and fresh vault rows ignore a stale mark even if an older writer put it back on disk', async () => {
    const a = await f.open()
    const oldWrite = f.now()
    const weekly = 65 * 60 * 60 * 1_000
    markUntaggedQuota(a, weekly)
    await a.pool.flush()
    const b = await f.open()

    f.advance(100)
    await f.checkQuota(b.pool, f.now(), 0.8, 'both')
    f.advance(100)
    await f.checkQuota(b.pool)
    await f.writeLegacyRepublish(oldWrite, oldWrite + weekly)

    await a.pool.sync()
    const restarted = await f.open()
    expect([
      a.pool.selector.getCurrentOrNextForFamily('gemini', model) === a.row,
      restarted.pool.selector.getCurrentOrNextForFamily('gemini', model) ===
        restarted.row,
    ]).toEqual([true, true])
  })

  it('a remembered weekly window survives vault hydration near its reset', async () => {
    const a = await f.open()
    const remaining = 4 * 60 * 60 * 1_000
    const reset = f.now() + remaining
    a.row.cachedQuota = {
      gemini: {
        remainingFraction: 0,
        modelCount: 1,
        windows: [
          {
            window: 'weekly',
            remainingFraction: 0,
            resetTime: new Date(reset).toISOString(),
          },
        ],
      },
    }
    a.row.cachedQuotaUpdatedAt = f.now()
    a.pool.selector.markRateLimitedWithReason(
      a.row,
      'gemini',
      model,
      'QUOTA_EXHAUSTED',
      remaining,
    )
    await a.pool.flush()

    const b = await f.open()
    f.advance(100)
    await f.checkQuota(b.pool)
    expect(b.row.rateLimitResetTimes[key]).toBe(reset)
    expect(b.row.rateLimitWindow?.[key]).toBe('weekly')

    f.advance(100)
    await f.checkQuota(b.pool, f.now(), 0.8, 'weekly')
    expect(b.row.rateLimitResetTimes[key]).toBeUndefined()
    expect(b.row.rateLimitWindow?.[key]).toBeUndefined()
  })

  it('preserves the request-rate cause across vault writes, quota checks and hydration', async () => {
    const writer = await f.open()
    const retryAfter = 30_000
    const retryAt = f.now() + retryAfter
    writer.pool.selector.markRateLimitedWithReason(
      writer.row,
      'gemini',
      model,
      'RATE_LIMIT_EXCEEDED',
      retryAfter,
    )
    await writer.pool.flush()
    expect((await f.read())?.metadata?.rateLimitCause?.[key]).toBe('rate')

    const reader = await f.open()
    expect(reader.row.rateLimitCause?.[key]).toBe('rate')
    f.advance(100)
    await f.checkQuota(reader.pool, f.now(), 0.8, 'both')
    expect((await f.read())?.metadata?.rateLimitResetTimes?.[key]).toBe(retryAt)
    expect(
      reader.pool.selector.isRateLimited(reader.row, 'gemini', model),
    ).toBe(true)

    reader.pool.selector.clearAllRateLimitsForFamily('gemini', model)
    await reader.pool.flush()
    expect((await f.read())?.metadata?.rateLimitCause?.[key]).toBeUndefined()
    expect(
      (await f.read())?.metadata?.rateLimitResetTimes?.[key],
    ).toBeUndefined()
  })

  it('issue77 a kept vault row becomes selectable after another pool checks quota', async () => {
    const a = await f.open()
    markUntaggedQuota(a, limitMs)
    await a.pool.flush()
    expect((await f.read())?.metadata?.rateLimitResetTimes?.[key]).toBe(
      f.now() + limitMs,
    )
    await a.pool.sync()
    expect(
      a.pool.selector.getCurrentOrNextForFamily('gemini', model),
    ).toBeNull()

    f.advance(10 * 60 * 1000)
    const p = await f.open()
    await f.checkQuota(p.pool, f.now(), 0.8, 'both')
    expect(
      (await f.read())?.metadata?.rateLimitResetTimes?.[key],
    ).toBeUndefined()
    const before = f.reads()
    await a.pool.sync()
    expect(f.reads()).toBe(before + 1)
    expect(a.pool.selector.getCurrentOrNextForFamily('gemini', model)).toBe(
      a.row,
    )
    expect(a.row.cachedQuotaUpdatedAt).toBe(f.now())
  })

  it('issue77 sync reads the unchanged state file only once for 40 syncs', async () => {
    const p = await f.open()
    await f.checkQuota(p.pool)
    const before = f.reads()
    const a = await f.open()
    for (let i = 0; i < 40; i++) await a.pool.sync()
    expect(f.reads() - before).toBe(1)
    expect(a.row.cachedQuotaUpdatedAt).toBe(f.now())
  })

  it('issue77 sync keeps live selection on a kept-row read failure and retries', async () => {
    const a = await f.open()
    const p = await f.open()
    await f.checkQuota(p.pool)
    const before = f.reads()
    f.failRead(new Error('fixture error with file details'))

    await a.pool.sync()
    expect(f.reads()).toBe(before + 1)
    expect(f.readDiagnostics).toEqual([[]])
    expect(a.row.cachedQuota).toBeUndefined()
    expect(a.pool.selector.getCurrentOrNextForFamily('gemini', model)).toBe(
      a.row,
    )

    await a.pool.sync()
    expect(f.reads()).toBe(before + 2)
    expect(a.row.cachedQuotaUpdatedAt).toBe(f.now())
    expect(f.readDiagnostics).toEqual([[]])
  })

  it('issue77 sync still rejects a state read failure when adding a row', async () => {
    const a = await f.open()
    f.replaceCredential()
    const failure = new Error('fixture error for the new row')
    f.failRead(failure)
    await expect(a.pool.sync()).rejects.toBe(failure)
    expect(a.pool.selector.rows).toEqual([a.row])
    expect(f.readDiagnostics).toEqual([])
  })

  it('issue77 a stale vault writer cannot shorten another pool’s cooldown', async () => {
    const a = await f.open()
    a.pool.selector.markAccountCoolingDown(a.row, 100, 'auth-failure')
    await a.pool.flush()
    const b = await f.open()
    expect(b.row.coolingDownUntil).toBe(1_100)

    f.advance(200)
    a.pool.selector.markAccountCoolingDown(a.row, 500, 'network-error')
    await a.pool.flush()
    const newer = { coolingDownUntil: 1_700, cooldownReason: 'network-error' }
    expect((await f.read())?.metadata).toMatchObject(newer)

    b.pool.selector.recordRequest(b.row.index, 'gemini')
    await b.pool.flush()
    expect((await f.read())?.metadata).toMatchObject(newer)
  })

  it('keeps the newer stored reading and limit when an older write arrives later', async () => {
    const a = await f.open()
    const p = await f.open()
    const older = f.now()
    const newer = f.advance(100)
    await f.checkQuota(a.pool)
    const markedAt = f.advance(100)
    a.pool.selector.markRateLimited(a.row, limitMs, 'gemini', model)
    await a.pool.flush()
    await f.checkQuota(p.pool, older, 0.9)
    expect((await f.read())?.quota?.cachedQuotaUpdatedAt).toBe(newer)

    await a.pool.sync()
    expect(a.row.cachedQuotaUpdatedAt).toBe(newer)
    expect(a.row.cachedQuota?.gemini?.remainingFraction).toBe(0.8)
    expect(a.row.rateLimitResetTimes[key]).toBe(markedAt + limitMs)
  })

  it('replaces a future vault reading without letting it clear a backoff', async () => {
    const writer = await f.open()
    const reset = f.now() + limitMs
    writer.pool.selector.markRateLimited(writer.row, limitMs, 'gemini', model)
    await writer.pool.flush()

    const future = f.now() + 3 * 24 * 60 * 60 * 1_000
    await f.checkQuota(writer.pool, future)
    expect((await f.read())?.metadata?.rateLimitResetTimes?.[key]).toBe(reset)
    const observer = await f.open()
    expect(observer.row.cachedQuotaUpdatedAt).toBe(future)
    expect(observer.row.rateLimitResetTimes[key]).toBe(reset)

    const checkedAt = f.advance(100)
    await f.checkQuota(writer.pool)
    await observer.pool.sync()
    expect((await f.read())?.quota?.cachedQuotaUpdatedAt).toBe(checkedAt)
    expect(observer.row.cachedQuotaUpdatedAt).toBe(checkedAt)

    await f.checkQuota(writer.pool, future)
    expect((await f.read())?.quota?.cachedQuotaUpdatedAt).toBe(checkedAt)
  })

  it('adopts a newer reading without clearing a limit written after the reading', async () => {
    const a = await f.open()
    const p = await f.open()
    const checkedAt = f.now()
    const markedAt = f.advance(100)
    a.pool.selector.markRateLimited(a.row, limitMs, 'gemini', model)
    // The background poll writes before the request pool saves its new mark.
    await f.checkQuota(p.pool, checkedAt)
    await a.pool.sync()
    expect(a.row.cachedQuotaUpdatedAt).toBe(checkedAt)
    expect(a.row.rateLimitResetTimes[key]).toBe(markedAt + limitMs)
    expect(
      a.pool.selector.getCurrentOrNextForFamily('gemini', model),
    ).toBeNull()
    await a.pool.flush()
    expect((await f.read())?.metadata?.rateLimitResetTimes?.[key]).toBe(
      markedAt + limitMs,
    )
  })

  it('ignores an undated reading on a kept row', async () => {
    const a = await f.open()
    a.pool.selector.markRateLimited(a.row, limitMs, 'gemini', model)
    await a.pool.flush()
    const p = await f.open()
    await f.writeUndatedQuota(p.pool)

    await a.pool.sync()
    expect(a.row.cachedQuota).toBeUndefined()
    expect(a.row.rateLimitResetTimes[key]).toBe(f.now() + limitMs)
  })

  it('adopts another pool’s explicit limit clear without dropping later marks', async () => {
    const a = await f.open()
    a.pool.selector.markRateLimited(a.row, limitMs, 'gemini', model)
    await a.pool.flush()
    const p = await f.open()
    const clearedAt = f.advance(100)
    await p.pool.clearLimits(p.row)
    const markedAt = f.advance(100)
    a.pool.selector.markRateLimited(a.row, limitMs, 'claude')

    await a.pool.sync()
    expect(a.row.rateLimitClearedAt).toBe(clearedAt)
    expect(a.row.rateLimitResetTimes).toEqual({ claude: markedAt + limitMs })
    await a.pool.flush()
    expect((await f.read())?.metadata?.rateLimitResetTimes).toEqual({
      claude: markedAt + limitMs,
    })
  })

  it('does not resurrect a longer vault limit after another pool clears it', async () => {
    const a = await f.open()
    const firstWrite = f.now()
    a.pool.selector.markRateLimited(a.row, limitMs, 'gemini', model)
    await a.pool.flush()
    expect((await f.read())?.metadata?.rateLimitResetTimes?.[key]).toBe(
      firstWrite + limitMs,
    )

    const b = await f.open()
    const clearedAt = f.advance(100)
    await b.pool.clearLimits(b.row)
    expect((await f.read())?.metadata?.rateLimitClearedAt).toBe(clearedAt)
    expect(
      (await f.read())?.metadata?.rateLimitResetTimes?.[key],
    ).toBeUndefined()

    const secondWrite = f.advance(100)
    const shortLimit = 1_000
    b.pool.selector.markRateLimited(b.row, shortLimit, 'gemini', model)
    await b.pool.flush()
    expect((await f.read())?.metadata?.rateLimitResetTimes?.[key]).toBe(
      secondWrite + shortLimit,
    )

    f.advance(100)
    a.pool.selector.markRateLimited(a.row, limitMs, 'claude')
    await a.pool.flush()
    const metadata = (await f.read())?.metadata
    expect(metadata?.rateLimitResetTimes?.[key]).toBe(secondWrite + shortLimit)
    expect(metadata?.rateLimitWrittenAt?.[key]).toBe(secondWrite)
  })

  it('does not adopt a reading written for the previous credential', async () => {
    const a = await f.open()
    const p = await f.open()
    await f.checkQuota(p.pool)
    expect((await f.read())?.quota?.cachedQuotaUpdatedAt).toBe(f.now())

    await a.pool.sync()
    const before = f.reads()
    f.replaceCredential()
    await a.pool.sync()
    expect(f.reads()).toBe(before + 1)
    const [replacement] = a.pool.selector.rows
    expect(replacement?.route.credentialId).toBe('credential-b')
    expect(replacement).not.toBe(a.row)
    expect(replacement?.cachedQuota).toBeUndefined()
    expect(replacement?.cachedQuotaUpdatedAt).toBeUndefined()
  })

  it('keeps newer ineligibility instead of a stale verification snapshot', async () => {
    const a = await f.open()
    a.pool.selector.markAccountVerificationRequired(
      a.row.index,
      'Verify login',
      'https://example.com/verify',
    )
    await a.pool.flush()
    const b = await f.open()
    expect(b.row.verificationRequired).toBe(true)
    const writtenAt = f.advance(100)
    a.pool.selector.markAccountIneligible(a.row.index, 'Ineligible login')
    await a.pool.flush()

    b.pool.selector.recordRequest(b.row.index, 'gemini')
    await b.pool.flush()
    const metadata = (await f.read())?.metadata
    expect(metadata).toMatchObject({
      accountIneligible: true,
      accountIneligibleAt: writtenAt,
      accountIneligibleReason: 'Ineligible login',
      eligibilityStateUpdatedAt: writtenAt,
      verificationRequired: false,
    })
    expect(metadata?.verificationRequiredAt).toBeUndefined()
    expect(metadata?.verificationRequiredReason).toBeUndefined()
    expect(metadata?.verificationUrl).toBeUndefined()
  })

  it('keeps a newer verification clear when an older verdict arrives late', async () => {
    const a = await f.open()
    const b = await f.open()
    a.pool.selector.markAccountVerificationRequired(a.row.index, 'Verify login')
    await a.pool.flush()
    const older = f.advance(100)
    const clearedAt = f.advance(100)
    a.pool.selector.clearAccountAccessBlocks(a.row.index, true)
    await a.pool.flush()

    b.pool.state?.sink.accessVerdict?.(b.row, {
      kind: 'ineligible',
      observedAt: older,
      reason: 'Stale verdict',
    })
    await b.pool.flush()
    const metadata = (await f.read())?.metadata
    expect(metadata).toMatchObject({
      verificationRequired: false,
      accountIneligible: false,
      eligibilityStateUpdatedAt: clearedAt,
    })
    expect(metadata?.verificationRequiredAt).toBeUndefined()
    expect(metadata?.accountIneligibleAt).toBeUndefined()
  })
})

describe('checkVaultQuota', () => {
  const routeOf = (n: number) => ({
    routeId: `route-${n}`,
    credentialId: `credential-${n}`,
    accountIdentity: `identity-${n}`,
    label: `Account ${n}`,
  })
  const attributionOf = (n: number, recordVersion = 1) => ({
    routeId: `route-${n}`,
    credentialId: `credential-${n}`,
    accountIdentity: `identity-${n}`,
    recordVersion,
  })
  const summary = (fraction: number) => ({
    groups: { gemini: { remainingFraction: fraction, modelCount: 2 } },
    modelCount: 2,
  })

  it('counts a row as checked only when its attributed reading was written', async () => {
    const written: { by: VaultStateAttribution; quota: unknown }[] = []
    const errors: unknown[] = []
    const routes = [routeOf(1), routeOf(2), routeOf(3), routeOf(4), routeOf(5)]
    const pool = createVaultAccountPool({
      source: {
        refresh: async () => undefined,
        routes: () => routes,
        admit: async () => {
          throw new Error('no send in this test')
        },
        reportServedStatus: async () => false,
      },
      durable: {
        source: {
          attribution: () => {
            throw new Error('no admission in this test')
          },
          commitState: async (by, update) => {
            if (by.accountIdentity === 'identity-3')
              throw new Error('binding-stale')
            // A write that may or may not have landed is not a reading.
            if (by.accountIdentity === 'identity-5')
              return { status: 'uncertain', error: new Error('torn write') }
            const next = update(undefined)
            written.push({ by, quota: next?.quota })
            return {
              status: 'written',
              state: {
                observed: {
                  routeId: by.routeId,
                  credentialId: by.credentialId,
                  recordVersion: by.recordVersion,
                },
                ...(next?.quota ? { quota: next.quota } : {}),
              },
            }
          },
        },
        readState: async () => ({ schemaVersion: 1, accounts: {} }),
      },
    })
    await pool.sync()
    const report = await checkVaultQuota({
      pool,
      fetchReading: async (ref) => {
        switch (ref.routeId) {
          case 'route-1':
            return { quota: summary(0.5), quotaAttribution: attributionOf(1) }
          case 'route-2':
            // No admission answered: nothing to attribute the reading to.
            return { quota: summary(0.9) }
          case 'route-3':
            return { quota: summary(0.1), quotaAttribution: attributionOf(3) }
          case 'route-5':
            return { quota: summary(0.7), quotaAttribution: attributionOf(5) }
          default:
            return {
              quota: { groups: {}, modelCount: 0, error: 'unavailable' },
              quotaAttribution: attributionOf(4),
            }
        }
      },
      signal: new AbortController().signal,
      now: () => 500,
      onError: (error) => errors.push(error),
    })
    expect(report).toEqual({ checked: 1, notChecked: 4 })
    expect(written).toEqual([
      {
        by: attributionOf(1),
        quota: {
          schemaVersion: 1,
          cachedQuota: { gemini: { remainingFraction: 0.5, modelCount: 2 } },
          cachedQuotaUpdatedAt: 500,
        },
      },
    ])
    expect(errors).toHaveLength(1)
    const [one, two] = pool.selector.getAccounts()
    expect(one?.cachedQuota).toEqual({
      gemini: { remainingFraction: 0.5, modelCount: 2 },
    })
    expect(two?.cachedQuota).toBeUndefined()
  })

  it('checks nothing without durable state or after the signal aborts', async () => {
    let fetched = 0
    const pool = createVaultAccountPool({
      source: {
        refresh: async () => undefined,
        routes: () => [routeOf(1)],
        admit: async () => {
          throw new Error('no send in this test')
        },
        reportServedStatus: async () => false,
      },
    })
    await pool.sync()
    const report = await checkVaultQuota({
      pool,
      fetchReading: async () => {
        fetched += 1
        return { quota: summary(1), quotaAttribution: attributionOf(1) }
      },
      signal: new AbortController().signal,
    })
    expect(report).toEqual({ checked: 0, notChecked: 1 })
    expect(fetched).toBe(0)
  })
})

async function flushRosterWork(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

function rosterClock() {
  let now = 0
  const timers = new Set<{ at: number; callback: () => void }>()
  return {
    now: () => now,
    schedule(callback: () => void, delayMs: number) {
      const timer = { at: now + delayMs, callback }
      timers.add(timer)
      return () => {
        timers.delete(timer)
      }
    },
    pending: () => timers.size,
    async advance(ms: number) {
      const end = now + ms
      while (true) {
        const next = [...timers].sort((a, b) => a.at - b.at)[0]
        if (!next || next.at > end) break
        now = next.at
        timers.delete(next)
        next.callback()
        await flushRosterWork()
      }
      now = end
      await flushRosterWork()
    },
  }
}

function rosterSource() {
  const reads: ReturnType<typeof Promise.withResolvers<void>>[] = []
  const refreshArgs: unknown[][] = []
  const source: VaultRequestSource = {
    refresh: async (...args: unknown[]) => {
      refreshArgs.push(args)
      const read = Promise.withResolvers<void>()
      reads.push(read)
      await read.promise
    },
    routes: () => [
      {
        routeId: 'route',
        credentialId: 'credential',
        accountIdentity: 'identity',
        label: 'Work',
      },
    ],
    admit: async () => {
      throw new Error('no send')
    },
    reportServedStatus: async () => false,
  }
  return { source, reads, refreshArgs }
}

describe('display vault roster wait', () => {
  it('renders accounts from a quick first read without a second refresh', async () => {
    const clock = rosterClock()
    const { source, reads } = rosterSource()
    const committedRoutes = source.routes
    source.routes = () => []
    const pool = createVaultAccountPool({ source, ...clock })
    const display = pool.syncForDisplay()
    await clock.advance(100)
    source.routes = committedRoutes
    reads[0]!.resolve()
    await display
    expect(pool.selector.rows).toHaveLength(1)
    expect(reads).toHaveLength(1)
    expect(clock.now()).toBe(100)
    expect(clock.pending()).toBe(0)
    await pool.syncForDisplay()
    expect(reads).toHaveLength(1)
    expect(clock.pending()).toBe(0)
  })

  it('returns committed routes at two seconds while discovery stays pending and shared', async () => {
    const clock = rosterClock()
    const { source, reads, refreshArgs } = rosterSource()
    const pool = createVaultAccountPool({ source, ...clock })
    let displayed = false
    const display = pool.syncForDisplay().then(() => {
      displayed = true
    })
    let requested = false
    const request = pool.sync().then(() => {
      requested = true
    })
    await clock.advance(1_999)
    expect(displayed).toBe(false)
    expect(requested).toBe(false)
    await clock.advance(1)
    await display
    expect(pool.selector.rows).toHaveLength(1)
    expect(clock.now()).toBe(2_000)
    expect(requested).toBe(false)
    expect(reads).toHaveLength(1)
    expect(refreshArgs).toEqual([[]])
    expect(clock.pending()).toBe(1)

    // Further sections must not add another short wait to the same menu.
    const section = pool.syncForDisplay()
    await clock.advance(0)
    await section
    expect(clock.now()).toBe(2_000)
    expect(requested).toBe(false)
    expect(reads).toHaveLength(1)
    await clock.advance(1_000)
    source.routes = () => []
    reads[0]!.resolve()
    await request
    expect(pool.selector.rows).toHaveLength(0)
    expect(reads).toHaveLength(1)
    expect(clock.pending()).toBe(0)
  })

  it('renders committed routes without throwing on a read error', async () => {
    const clock = rosterClock()
    const { source, reads } = rosterSource()
    const pool = createVaultAccountPool({ source, ...clock })
    const display = pool.syncForDisplay()
    reads[0]!.reject(new Error('vault unavailable'))
    await display
    expect(pool.selector.rows).toHaveLength(1)
    expect(clock.now()).toBe(0)
    expect(clock.pending()).toBe(0)
    const request = pool.sync()
    expect(reads).toHaveLength(2)
    reads[1]!.resolve()
    await request
  })

  it('returns immediately on abort without throwing or cancelling shared discovery', async () => {
    const clock = rosterClock()
    const { source, reads, refreshArgs } = rosterSource()
    const pool = createVaultAccountPool({ source, ...clock })
    const controller = new AbortController()
    const display = pool.syncForDisplay(controller.signal)
    await clock.advance(100)
    controller.abort(new DOMException('Menu closed', 'AbortError'))
    await display
    expect(pool.selector.rows).toHaveLength(1)
    expect(clock.now()).toBe(100)
    expect(clock.pending()).toBe(0)
    const request = pool.sync()
    expect(reads).toHaveLength(1)
    expect(refreshArgs).toEqual([[]])
    reads[0]!.resolve()
    await request
    expect(clock.pending()).toBe(0)
  })

  it('renders committed routes for an already aborted display without starting discovery', async () => {
    const clock = rosterClock()
    const { source, reads } = rosterSource()
    const pool = createVaultAccountPool({ source, ...clock })
    await pool.syncForDisplay(AbortSignal.abort())
    expect(pool.selector.rows).toHaveLength(1)
    expect(reads).toHaveLength(0)
    expect(clock.now()).toBe(0)
    expect(clock.pending()).toBe(0)
  })
})

describe('first vault roster wait', () => {
  it('accepts a first roster settling at 3 seconds', async () => {
    const { source, reads } = rosterSource()
    const pool = createVaultAccountPool({
      source,
      now: () => performance.now(),
    })
    const pending = pool.sync()
    const timer = setTimeout(() => reads[0]?.resolve(), 3_000)
    try {
      await pending
      expect(pool.selector.rows).toHaveLength(1)
      expect(reads).toHaveLength(1)
    } finally {
      clearTimeout(timer)
      reads[0]?.resolve()
    }
  })

  it('shares discovery between concurrent first requests and clears their timers', async () => {
    const clock = rosterClock()
    const { source, reads } = rosterSource()
    const pool = createVaultAccountPool({ source, ...clock })
    const first = pool.sync()
    const second = pool.sync()
    await clock.advance(3_000)
    expect(reads).toHaveLength(1)
    reads[0]!.resolve()
    await Promise.all([first, second])
    expect(pool.selector.rows).toHaveLength(1)
    expect(clock.pending()).toBe(0)
  })

  it('renders cached routes without starting or waiting on discovery', async () => {
    const clock = rosterClock()
    const { source, reads } = rosterSource()
    const pool = createVaultAccountPool({ source, ...clock })
    await pool.syncCached()
    expect(pool.selector.rows).toHaveLength(1)
    expect(reads).toHaveLength(0)
    const pending = pool.sync()
    await pool.syncCached()
    expect(reads).toHaveLength(1)
    expect(clock.now()).toBe(0)
    reads[0]!.resolve()
    await pending
    expect(clock.pending()).toBe(0)
  })

  it('gives a caller joining at 25 seconds only the remaining 5 seconds before retry', async () => {
    const clock = rosterClock()
    const { source, reads } = rosterSource()
    const pool = createVaultAccountPool({ source, ...clock })
    const first = pool.sync()
    await clock.advance(25_000)
    const late = pool.sync()
    await clock.advance(4_999)
    expect(reads).toHaveLength(1)
    await clock.advance(1)
    expect(reads).toHaveLength(2)
    reads[1]!.resolve()
    await Promise.all([first, late])
    expect(clock.now()).toBe(30_000)
    expect(pool.selector.rows).toHaveLength(1)
    expect(clock.pending()).toBe(0)
  })

  for (const method of ['sync', 'refresh'] as const) {
    it(`${method} does not start a read for an already cancelled caller`, async () => {
      const clock = rosterClock()
      const { source, reads } = rosterSource()
      const pool = createVaultAccountPool({ source, ...clock })
      const controller = new AbortController()
      controller.abort()
      await expect(pool[method](controller.signal)).rejects.toBe(
        controller.signal.reason,
      )
      expect(reads).toHaveLength(0)
      expect(clock.pending()).toBe(0)
    })

    it(`${method} retries a stalled first read once and accepts the fresh read`, async () => {
      const clock = rosterClock()
      const { source, reads } = rosterSource()
      const pool = createVaultAccountPool({ source, ...clock })
      const pending = pool[method]()
      await clock.advance(VAULT_REFRESH_STALL_MS)
      expect(reads).toHaveLength(2)
      reads[1]!.resolve()
      await pending
      expect(pool.selector.rows).toHaveLength(1)
      // An abandoned read settling later must not reset the fresh roster.
      source.routes = () => []
      reads[0]!.resolve()
      await flushRosterWork()
      expect(pool.selector.rows).toHaveLength(1)
      expect(reads).toHaveLength(2)
      expect(clock.pending()).toBe(0)
    })

    it(`${method} refuses after two stalled reads without starting a third`, async () => {
      const clock = rosterClock()
      const { source, reads } = rosterSource()
      const pool = createVaultAccountPool({ source, ...clock })
      const outcome = pool[method]().catch((error: unknown) => error)
      await clock.advance(VAULT_REFRESH_STALL_MS)
      expect(reads).toHaveLength(2)
      await clock.advance(VAULT_REFRESH_STALL_MS)
      expect(await outcome).toMatchObject({
        message:
          'The vault roster is not available yet. Check vault access and try the request again.',
      })
      await clock.advance(VAULT_REFRESH_STALL_MS)
      expect(reads).toHaveLength(2)
      expect(clock.pending()).toBe(0)
    })

    it(`${method} cancels only the caller wait and preserves discovery for a later request`, async () => {
      const clock = rosterClock()
      const { source, reads, refreshArgs } = rosterSource()
      const pool = createVaultAccountPool({ source, ...clock })
      const controller = new AbortController()
      const reason = new DOMException('Request cancelled', 'AbortError')
      const outcome = pool[method](controller.signal).catch(
        (error: unknown) => error,
      )
      await clock.advance(3_000)
      controller.abort(reason)
      expect(await outcome).toBe(reason)
      expect(clock.now()).toBe(3_000)
      expect(clock.pending()).toBe(0)
      expect(refreshArgs).toEqual([[]])
      reads[0]!.resolve()
      await pool.sync()
      expect(pool.selector.rows).toHaveLength(1)
      expect(reads).toHaveLength(1)
      expect(clock.pending()).toBe(0)
    })
  }

  it('cancels a later explicit refresh without cancelling its shared source read', async () => {
    const clock = rosterClock()
    const { source, reads, refreshArgs } = rosterSource()
    const pool = createVaultAccountPool({ source, ...clock })
    const first = pool.sync()
    reads[0]!.resolve()
    await first
    const controller = new AbortController()
    const reason = new DOMException('Request cancelled', 'AbortError')
    const outcome = pool
      .refresh(controller.signal)
      .catch((error: unknown) => error)
    await flushRosterWork()
    expect(reads).toHaveLength(2)
    controller.abort(reason)
    expect(await outcome).toBe(reason)
    expect(refreshArgs).toEqual([[], []])
    reads[1]!.resolve()
    await pool.sync()
    expect(clock.pending()).toBe(0)
  })

  it('preserves a read error or refusal immediately without waiting for a timer', async () => {
    for (const failure of [
      new Error('vault unavailable'),
      new Error('vault refused'),
    ]) {
      const clock = rosterClock()
      const { source, reads } = rosterSource()
      const pool = createVaultAccountPool({ source, ...clock })
      const outcome = pool.sync().catch((error: unknown) => error)
      reads[0]!.reject(failure)
      expect(await outcome).toBe(failure)
      expect(clock.now()).toBe(0)
      expect(reads).toHaveLength(1)
      expect(clock.pending()).toBe(0)
    }
  })

  it('returns an empty roster immediately so the engine can report its own refusal', async () => {
    const clock = rosterClock()
    const { source, reads } = rosterSource()
    source.routes = () => []
    const pool = createVaultAccountPool({
      source,
      ...clock,
      emptyRosterRefusal: () => 'No usable vault account',
    } satisfies VaultAccountPoolOptions)
    const pending = pool.sync()
    reads[0]!.resolve()
    await pending
    expect(pool.selector.rows).toHaveLength(0)
    expect(pool.credentials.emptyRosterRefusal?.()).toBe(
      'No usable vault account',
    )
    expect(clock.now()).toBe(0)
    expect(clock.pending()).toBe(0)
  })
})
