import { beforeEach, describe, expect, mock, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AccountMetadataV3,
  type AccountRepository,
  type CommonAuthStoreModules,
  createAccountRepositoryFactory,
  type VaultRouteRef,
  type VaultSendAdmission,
} from '@cortexkit/antigravity-auth-core'

import { lifetimeHooks } from '../../../../test/fixtures/lifetime-hooks.ts'
import {
  ANTIGRAVITY_ENDPOINT_PROD,
  ANTIGRAVITY_QUOTA_ENDPOINT,
} from '../constants'
import {
  DEFAULT_SIDEBAR_STATE,
  drainSidebarWrites,
  readSidebarState,
  SIDEBAR_STATE_ENV,
  SIDEBAR_STATE_VERSION,
  type SidebarStateV1,
  setSidebarMachineState,
  setSidebarMergeHooks,
} from '../sidebar-state'
import { managedStoreModules } from './__fixtures__/managed-store.test.ts'
import { loadVerifiedStoreModules } from './__fixtures__/verified-store'
import {
  createLocalAccountCredentials,
  loadAccountManagerFromRepository,
} from './accounts.ts'
import { registerQuotaManagerProducer } from './index.ts'
import { createPluginLifecycle } from './lifecycle.ts'
import type { Logger } from './logger.ts'
import { commitLogins } from './persist-account-pool.ts'
import {
  checkAccountsQuotaStandalone,
  classifyQuotaGroup,
  createAuthorizedFetchAccountQuota,
  createLocationQuotaManager,
  createOpenCodeQuotaManager,
  createStoreQuotaService,
  fetchVaultAccountQuota,
  pushSidebarQuotaSnapshot,
  type VaultQuotaSource,
} from './quota.ts'
import { initializeFreshAccountStoreFor, openAccountStore } from './storage.ts'
import type { PluginClient } from './types.ts'

interface QuotaSnapshotAccount {
  index: number
  label?: string
  enabled?: boolean
  coolingDownUntil?: number
  cachedQuota?: AccountMetadataV3['cachedQuota']
}

const hooks = lifetimeHooks()
const { it, afterEach } = hooks

it('standalone quota rechecks local authority before using a refresh token or bearer', async () => {
  const urls: string[] = []
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (
    input: Parameters<typeof fetch>[0],
  ) => {
    urls.push(String(input))
    return urls.length === 1
      ? Response.json({ access_token: 'synthetic-bearer', expires_in: 3600 })
      : new Response(null, { status: 403 })
  }) as typeof fetch)
  const account: AccountMetadataV3 = {
    refreshToken: 'synthetic-refresh',
    managedProjectId: 'synthetic-project',
    addedAt: 1,
    lastUsed: 1,
  }
  let checks = 0
  const assertAdmission = async () => {
    if (++checks > 1) throw new Error('Local quota authority changed')
  }
  try {
    await expect(
      checkAccountsQuotaStandalone([account], {
        refresh: true,
        assertAdmission,
      }),
    ).rejects.toThrow('Local quota authority changed')
    expect(urls).toEqual(['https://oauth2.googleapis.com/token'])
  } finally {
    fetchSpy.mockRestore()
  }
})

it('pool-file advisory quota skips refresh without OAuth, project or quota network work', async () => {
  let fetchCalls = 0
  let quotaCalls = 0
  const authSet = mock(async () => {})
  const client = { auth: { set: authSet } } as unknown as PluginClient
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => {
    fetchCalls++
    throw new Error('advisory quota must not start OAuth or project discovery')
  }) as unknown as typeof fetch)
  const account: AccountMetadataV3 = {
    refreshToken: 'pool-file-refresh',
    managedProjectId: 'pool-file-project',
    addedAt: 1,
    lastUsed: 1,
  }
  const manager = createOpenCodeQuotaManager(client, 'google', {
    fetchVia: async () => {
      quotaCalls++
      return Response.json({ groups: [] })
    },
  })
  try {
    const result = await manager.refreshAccount(account, {
      index: 0,
      purpose: 'advisory',
    })
    expect(result.status).toBe('skipped')
    expect(result.disabled).toBe(false)
    expect(result.checkedAt).toBeUndefined()
    expect(result.error).toBeUndefined()
    expect(manager.getCached(account)).toBeUndefined()
    expect(manager.getBackoffUntil(account)).toBe(0)
    expect(fetchCalls).toBe(0)
    expect(quotaCalls).toBe(0)
    expect(authSet).not.toHaveBeenCalled()
  } finally {
    await manager.dispose()
    fetchSpy.mockRestore()
  }
})

describe('classifyQuotaGroup', () => {
  it('uses live Antigravity model ids for quota groups', () => {
    expect(
      classifyQuotaGroup('gemini-3-flash-agent', 'Gemini 3.5 Flash (High)'),
    ).toBe('gemini')
    expect(
      classifyQuotaGroup('gemini-3.5-flash-low', 'Gemini 3.5 Flash (Low)'),
    ).toBe('gemini')
    expect(
      classifyQuotaGroup(
        'gemini-3.6-flash-medium',
        'Gemini 3.6 Flash (Medium)',
      ),
    ).toBe('gemini')
    expect(classifyQuotaGroup('gemini-pro-agent', 'Gemini 3.1 Pro')).toBe(
      'gemini',
    )
    expect(classifyQuotaGroup('claude-sonnet-4-6', 'Claude Sonnet 4.6')).toBe(
      'non-gemini',
    )
  })

  it('classifies gpt-oss models into the non-Gemini pool', () => {
    expect(classifyQuotaGroup('gpt-oss-120b', 'GPT-OSS 120B')).toBe(
      'non-gemini',
    )
    expect(classifyQuotaGroup('gpt-oss-120b-medium', 'GPT-OSS 120B')).toBe(
      'non-gemini',
    )
  })

  it('ignores unsupported non-quota models', () => {
    expect(classifyQuotaGroup('some-unknown-model', 'Unknown Model')).toBeNull()
  })
})

describe('pushSidebarQuotaSnapshot', () => {
  let dir: string
  let stateFile: string
  let savedSidebarEnv: string | undefined

  beforeEach(() => {
    // Save preload-pinned value so afterEach can restore it instead of
    // deleting — a delete drops resolution to the operator's real state dir.
    savedSidebarEnv = process.env[SIDEBAR_STATE_ENV]
    dir = mkdtempSync(join(tmpdir(), 'agy-quota-sidebar-'))
    stateFile = join(dir, 'sidebar-state.json')
    process.env[SIDEBAR_STATE_ENV] = stateFile
  })

  afterEach(() => {
    if (savedSidebarEnv !== undefined)
      process.env[SIDEBAR_STATE_ENV] = savedSidebarEnv
    else delete process.env[SIDEBAR_STATE_ENV]
    rmSync(dir, { recursive: true, force: true })
  })

  function read(): SidebarStateV1 {
    return readSidebarState(stateFile)
  }

  it('writes redacted account labels and the just-refreshed quota percentages', async () => {
    const getAccounts = (): QuotaSnapshotAccount[] => [
      {
        index: 0,
        label: 'Primary Account',
        enabled: true,
        coolingDownUntil: undefined,
        cachedQuota: {
          'non-gemini': {
            remainingFraction: 0.42,
            resetTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            modelCount: 1,
          },
          gemini: { remainingFraction: 0.85, modelCount: 1 },
        },
      },
      {
        index: 1,
        label: 'Backup Account',
        enabled: false,
        coolingDownUntil: Date.now() + 5 * 60 * 1000,
        cachedQuota: {
          gemini: { remainingFraction: 0.15, modelCount: 1 },
        },
      },
    ]

    await pushSidebarQuotaSnapshot(getAccounts, 0)

    const state = read()
    expect(state.version).toBe(SIDEBAR_STATE_VERSION)
    expect(state.accounts).toHaveLength(2)
    expect(state.accounts[0]?.label).toBe('Account 1')
    expect(JSON.stringify(state)).not.toContain('Primary Account')
    expect(JSON.stringify(state)).not.toContain('Backup Account')
    expect(state.accounts[0]?.enabled).toBe(true)
    expect(state.accounts[0]?.quota['non-gemini']?.remainingPercent).toBe(42)
    expect(state.accounts[0]?.quota.gemini?.remainingPercent).toBe(85)
    expect(state.accounts[1]?.enabled).toBe(false)
    expect(state.accounts[1]?.cooldownUntil).toBeGreaterThan(Date.now())
    expect(state.accounts[1]?.quota.gemini?.remainingPercent).toBe(15)
  })

  it('records quotaBackoffUntil when a backoff is active without losing cached quota', async () => {
    const getAccounts = (): QuotaSnapshotAccount[] => [
      {
        index: 0,
        label: 'Primary Account',
        enabled: true,
        cachedQuota: {
          'non-gemini': { remainingFraction: 0.6, modelCount: 1 },
        },
      },
    ]

    const backoffUntil = Date.now() + 30_000
    await pushSidebarQuotaSnapshot(getAccounts, backoffUntil)

    const state = read()
    expect(state.quotaBackoffUntil).toBe(backoffUntil)
    // The pre-existing cached quota is preserved — backoff must not erase
    // fresher data per the freshness-merge contract.
    expect(state.accounts[0]?.quota['non-gemini']?.remainingPercent).toBe(60)
  })

  it('is a no-op when getAccounts returns null', async () => {
    await pushSidebarQuotaSnapshot(() => null)

    const state = read()
    expect(state).toEqual({
      ...DEFAULT_SIDEBAR_STATE,
      version: SIDEBAR_STATE_VERSION,
    })
  })

  it('is a no-op when the account list is empty', async () => {
    await pushSidebarQuotaSnapshot(() => [])

    const state = read()
    expect(state.accounts).toEqual([])
  })

  it('marks the active claude account as current when getActiveIndexByFamily is passed', async () => {
    const getAccounts = (): QuotaSnapshotAccount[] => [
      {
        index: 0,
        label: 'Active',
        enabled: true,
        cachedQuota: {
          'non-gemini': { remainingFraction: 0.8, modelCount: 1 },
        },
      },
      {
        index: 1,
        label: 'Idle',
        enabled: true,
      },
    ]

    await pushSidebarQuotaSnapshot(getAccounts, 0, () => ({
      claude: 0,
      gemini: 0,
    }))

    const state = read()
    expect(state.accounts).toHaveLength(2)
    expect(state.accounts[0]?.current).toBe(true)
    expect(state.accounts[1]?.current).toBe(false)
  })

  it('marks both accounts current when each family points to a different index', async () => {
    const getAccounts = (): QuotaSnapshotAccount[] => [
      { index: 0, label: 'Claude', enabled: true },
      { index: 1, label: 'Middle', enabled: true },
      { index: 2, label: 'Gemini', enabled: true },
    ]

    await pushSidebarQuotaSnapshot(getAccounts, 0, () => ({
      claude: 0,
      gemini: 2,
    }))

    const state = read()
    expect(state.accounts).toHaveLength(3)
    expect(state.accounts[0]?.current).toBe(true)
    expect(state.accounts[1]?.current).toBe(false)
    expect(state.accounts[2]?.current).toBe(true)
  })

  it('defaults current to false when getActiveIndexByFamily is omitted (backward compat)', async () => {
    const getAccounts = (): QuotaSnapshotAccount[] => [
      { index: 0, label: 'Acc', enabled: true },
    ]

    await pushSidebarQuotaSnapshot(getAccounts, 0)

    const state = read()
    expect(state.accounts[0]?.current).toBe(false)
  })

  it('returns null from getActiveIndexByFamily → all accounts false', async () => {
    const getAccounts = (): QuotaSnapshotAccount[] => [
      { index: 0, label: 'A', enabled: true },
    ]

    await pushSidebarQuotaSnapshot(getAccounts, 0, () => null)

    const state = read()
    expect(state.accounts[0]?.current).toBe(false)
  })

  it('fences the real quota wrapper sidebar enqueue before the lifecycle drain', async () => {
    const events: string[] = []
    let releaseFetch!: () => void
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    let fetchStartedResolve!: () => void
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve
    })
    hooks.lifetime.unpark(releaseFetch)
    hooks.lifetime.unpark(fetchStartedResolve)
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      (async () =>
        new Response(
          JSON.stringify({ access_token: 'access-token', expires_in: 3600 }),
          { status: 200 },
        )) as unknown as typeof fetch,
    )
    const client = {
      auth: { set: mock(async () => {}) },
    } as unknown as PluginClient
    const account: AccountMetadataV3 = {
      refreshToken: 'refresh-token',
      managedProjectId: 'managed-project',
      addedAt: 0,
      lastUsed: 0,
    }
    const manager = createOpenCodeQuotaManager(client, 'google', {
      getAccountsForSidebar: () => [
        {
          index: 0,
          email: 'primary@example.test',
          cachedQuota: {
            'non-gemini': { remainingFraction: 0.42, modelCount: 1 },
          },
        },
      ],
      fetchVia: async () => {
        events.push('fetch:start')
        fetchStartedResolve()
        await fetchGate
        return new Response('unavailable', { status: 503 })
      },
    })
    const lifecycle = createPluginLifecycle({
      sessionRegistry: { clear: () => {} },
      shutdownDiskSignatureCache: async () => {},
      clearFetchState: () => {},
      drainSidebarWrites: async () => {
        events.push('lifecycle:drain')
        await drainSidebarWrites()
        events.push(
          readSidebarState(stateFile).accounts.length === 1
            ? 'drain:sees-sidebar-write'
            : 'drain:misses-sidebar-write',
        )
      },
    })
    registerQuotaManagerProducer(lifecycle, manager)
    setSidebarMergeHooks({
      onStep: async (step) => {
        if (step === 'await-lock') events.push('sidebar:write-start')
      },
    })

    const owner = hooks.lifetime
    const refresh = owner.operation(
      manager.refreshAccounts([account], {
        indexFor: () => 0,
        force: true,
      }),
    )
    try {
      await fetchStarted
      owner.signal.throwIfAborted()
      const dispose = owner.operation(Promise.resolve(lifecycle.dispose()))
      releaseFetch()
      await dispose
      await manager.refreshAccounts([account], {
        indexFor: () => 0,
        force: true,
      })
      await drainSidebarWrites()
      expect(events).toEqual([
        'fetch:start',
        'fetch:start',
        'sidebar:write-start',
        'lifecycle:drain',
        'drain:sees-sidebar-write',
      ])
    } finally {
      releaseFetch()
      await refresh
      await lifecycle.dispose()
      await drainSidebarWrites()
      setSidebarMergeHooks(null)
      fetchSpy.mockRestore()
    }
  })
})

describe('location-scoped quota', () => {
  let dir: string
  let processFile: string
  let locationFile: string
  let savedSidebarEnv: string | undefined

  beforeEach(() => {
    savedSidebarEnv = process.env[SIDEBAR_STATE_ENV]
    dir = mkdtempSync(join(tmpdir(), 'agy-quota-location-'))
    processFile = join(dir, 'process-sidebar.json')
    locationFile = join(dir, 'location-sidebar.json')
    // SIDEBAR_STATE_ENV names the process-wide sidebar file; snapshots for
    // one location must write their own file, never that one.
    process.env[SIDEBAR_STATE_ENV] = processFile
  })

  afterEach(() => {
    if (savedSidebarEnv !== undefined)
      process.env[SIDEBAR_STATE_ENV] = savedSidebarEnv
    else delete process.env[SIDEBAR_STATE_ENV]
    rmSync(dir, { recursive: true, force: true })
  })

  function recordingLogger(): Logger & { debugMessages: string[] } {
    const debugMessages: string[] = []
    return {
      debugMessages,
      debug: (message) => void debugMessages.push(message),
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    }
  }

  const ACCOUNTS = (): QuotaSnapshotAccount[] => [
    {
      index: 0,
      enabled: true,
      cachedQuota: { gemini: { remainingFraction: 0.5, modelCount: 1 } },
    },
  ]

  it('writes the snapshot to the given file with the given health source and clock', async () => {
    await pushSidebarQuotaSnapshot(ACCOUNTS, 0, undefined, {
      stateFile: locationFile,
      healthScore: (index) => (index === 0 ? 37 : 0),
      now: () => 1_700_000_000_000,
    })
    const state = readSidebarState(locationFile)
    expect(state.checkedAt).toBe(1_700_000_000_000)
    expect(state.accounts[0]?.health).toBe(37)
    expect(readSidebarState(processFile).checkedAt).toBe(0)
  })

  it('writes no health score when the location has no health source', async () => {
    await pushSidebarQuotaSnapshot(ACCOUNTS, 0, undefined, {
      stateFile: locationFile,
      healthScore: null,
    })
    // A missing health score is shown as the redactor's default, 100.
    expect(readSidebarState(locationFile).accounts[0]?.health).toBe(100)
  })

  it('reports a failed write to the location logger', async () => {
    const blocker = join(dir, 'not-a-directory')
    writeFileSync(blocker, 'file')
    const logger = recordingLogger()
    await pushSidebarQuotaSnapshot(ACCOUNTS, 0, undefined, {
      stateFile: join(blocker, 'sidebar.json'),
      logger,
      healthScore: null,
    })
    expect(logger.debugMessages).toEqual(['sidebar-quota-write-failed'])
  })

  it('requires a location logger and a quota fetch function', () => {
    expect(() =>
      createLocationQuotaManager({
        logger: undefined as unknown as Logger,
        fetchAccountQuota: async () => ({ index: 0, status: 'disabled' }),
      }),
    ).toThrow('location logger')
    expect(() =>
      createLocationQuotaManager({
        logger: recordingLogger(),
        fetchAccountQuota: undefined as unknown as Parameters<
          typeof createLocationQuotaManager
        >[0]['fetchAccountQuota'],
      }),
    ).toThrow('fetchAccountQuota')
  })

  it('pushes a snapshot after each refresh to its own file only', async () => {
    const manager = createLocationQuotaManager({
      logger: recordingLogger(),
      fetchAccountQuota: async (account) => ({
        index: 0,
        email: account.email,
        status: 'ok',
        disabled: false,
        quota: { groups: {}, modelCount: 0 },
      }),
      sidebar: {
        write: (state) =>
          setSidebarMachineState(state, { stateFile: locationFile }),
        getAccounts: ACCOUNTS,
        healthScore: () => 64,
        now: () => 1_700_000_000_000,
      },
    })
    try {
      await manager.refreshAccounts(
        [{ refreshToken: 'fake-refresh', addedAt: 0, lastUsed: 0 }],
        { indexFor: () => 0, force: true },
      )
    } finally {
      await manager.dispose()
    }
    await drainSidebarWrites()
    expect(readSidebarState(locationFile).accounts[0]?.health).toBe(64)
    expect(readSidebarState(processFile).checkedAt).toBe(0)
  })

  it('keeps backoff per manager, as the OpenCode 1 manager does', async () => {
    const failing = createLocationQuotaManager({
      logger: recordingLogger(),
      fetchAccountQuota: async () => ({
        index: 0,
        status: 'error',
        error: 'fake failure',
        disabled: false,
      }),
    })
    const healthy = createLocationQuotaManager({
      logger: recordingLogger(),
      fetchAccountQuota: async () => ({ index: 0, status: 'disabled' }),
    })
    const account = { refreshToken: 'fake-refresh', addedAt: 0, lastUsed: 0 }
    try {
      await failing.refreshAccount(account, { index: 0 })
      expect(failing.getBackoffUntil(account)).toBeGreaterThan(0)
      expect(healthy.getBackoffUntil(account)).toBe(0)
    } finally {
      await failing.dispose()
      await healthy.dispose()
    }
  })
})

const unrecognizedQuotaSummary = () =>
  Response.json({
    groups: [
      {
        displayName: 'Unrecognized pool',
        buckets: [
          {
            bucketId: 'unrecognized-weekly',
            displayName: 'Weekly',
            window: 'weekly',
            remainingFraction: 0.1,
            resetTime: '2026-11-30T00:00:00Z',
          },
        ],
      },
    ],
  })

const legacyGeminiQuota = () =>
  Response.json({
    models: {
      'gemini-3-flash-agent': { quotaInfo: { remainingFraction: 0.65 } },
    },
  })

describe('authorized local quota fetcher', () => {
  type Options = Parameters<typeof createAuthorizedFetchAccountQuota>[0]
  type Transport = NonNullable<Options['transport']>
  type Authorization = Awaited<ReturnType<Options['authorize']>>
  type SentRequest = {
    url: string
    authorization: string | null
    body: string
    signal: AbortSignal | null | undefined
  }

  const silent = { debug: () => undefined }
  const ACCOUNT: AccountMetadataV3 = {
    refreshToken: 'fake-refresh-never-sent',
    addedAt: 0,
    lastUsed: 0,
  }

  /** A transport that records every physical request and answers it. */
  function recordingTransport(
    requests: SentRequest[],
    summaryResponse: () => Response = () =>
      new Response(
        JSON.stringify({
          groups: [
            {
              displayName: 'Gemini',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  remainingFraction: 0.25,
                  window: 'weekly',
                },
              ],
            },
          ],
        }),
        { status: 200 },
      ),
  ): Transport {
    return () => async (url, init, extra) => {
      const headers = new Headers(init.headers)
      requests.push({
        url,
        authorization: headers.get('authorization'),
        body: String(init.body ?? ''),
        signal: extra.signal,
      })
      if (url.includes('retrieveUserQuotaSummary')) {
        return summaryResponse()
      }
      return new Response(JSON.stringify({ models: {} }), { status: 200 })
    }
  }

  function authorized(
    confirmSend: () => Promise<
      { status: 'current' } | { status: 'stale'; reason: string }
    > = async () => ({ status: 'current' }),
  ): Authorization {
    return {
      status: 'authorized',
      domain: 'local',
      accessToken: 'fake-authorized-access',
      projectId: 'fake-authorized-project',
      confirmSend,
    }
  }

  it('authorizes once, synchronously, with the exact account object before any await', async () => {
    const seen: AccountMetadataV3[] = []
    const fetchQuota = createAuthorizedFetchAccountQuota({
      authorize: async (account) => {
        seen.push(account)
        return { status: 'refused', reason: 'stale' }
      },
      logger: silent,
    })
    const pending = fetchQuota(ACCOUNT, new AbortController().signal)
    // Called during the synchronous part of the check.
    expect(seen).toEqual([ACCOUNT])
    expect(seen[0]).toBe(ACCOUNT)
    await pending
    expect(seen).toHaveLength(1)
  })

  it('answers a synchronous throw from authorize with an error and sends no request', async () => {
    const requests: SentRequest[] = []
    const fetchQuota = createAuthorizedFetchAccountQuota({
      authorize: () => {
        throw new Error('fake authorize failure')
      },
      logger: silent,
      transport: recordingTransport(requests),
    })
    const result = await fetchQuota(ACCOUNT, new AbortController().signal)
    expect(result).toEqual({
      index: 0,
      email: undefined,
      status: 'error',
      disabled: false,
      error: 'fake authorize failure',
    })
    expect(requests).toEqual([])
  })

  it('answers a refused authorization with an error and sends no request', async () => {
    const requests: SentRequest[] = []
    const fetchQuota = createAuthorizedFetchAccountQuota({
      authorize: async () => ({ status: 'refused', reason: 'unattributed' }),
      logger: silent,
      transport: recordingTransport(requests),
    })
    const result = await fetchQuota(ACCOUNT, new AbortController().signal)
    expect(result).toEqual({
      index: 0,
      email: undefined,
      status: 'error',
      disabled: false,
      error: 'quota check refused (unattributed)',
    })
    expect(requests).toEqual([])
  })

  it('answers a disabled account without authorizing it or sending a request', async () => {
    let calls = 0
    const requests: SentRequest[] = []
    const fetchQuota = createAuthorizedFetchAccountQuota({
      authorize: async () => {
        calls += 1
        return { status: 'refused', reason: 'unexpected' }
      },
      logger: silent,
      transport: recordingTransport(requests),
    })
    const result = await fetchQuota(
      { ...ACCOUNT, enabled: false },
      new AbortController().signal,
    )
    expect(result.status).toBe('disabled')
    expect(calls).toBe(0)
    expect(requests).toEqual([])
  })

  it('refuses a vault authorization at compile time and at run time, without a request', async () => {
    // Compile time: an authorization naming the vault domain is not a
    // LocalQuotaCheckAuthorization.
    type Assignable<A, B> = [A] extends [B] ? true : false
    const vaultRejected: Assignable<
      {
        status: 'authorized'
        domain: 'vault'
        accessToken: string
        projectId: string
        confirmSend: (signal: AbortSignal) => Promise<{ status: 'current' }>
      },
      Authorization
    > = false
    expect(vaultRejected).toBe(false)

    // Run time: a caller that bypasses the type still gets no request.
    const requests: SentRequest[] = []
    const vault: unknown = { ...authorized(), domain: 'vault' }
    const fetchQuota = createAuthorizedFetchAccountQuota({
      authorize: async () => vault as Authorization,
      logger: silent,
      transport: recordingTransport(requests),
    })
    const result = await fetchQuota(ACCOUNT, new AbortController().signal)
    expect(result).toEqual({
      index: 0,
      email: undefined,
      status: 'error',
      disabled: false,
      error: 'quota check refused (unsupported credential domain)',
    })
    expect(requests).toEqual([])
  })

  it('checks the grant before every physical request and sends with the check’s own signal', async () => {
    const requests: SentRequest[] = []
    let checks = 0
    const controller = new AbortController()
    const fetchQuota = createAuthorizedFetchAccountQuota({
      authorize: async () =>
        authorized(async () => {
          checks += 1
          return { status: 'current' }
        }),
      logger: silent,
      transport: recordingTransport(requests),
    })
    const result = await fetchQuota(ACCOUNT, controller.signal)
    expect(result.status).toBe('ok')
    expect('updatedAccount' in result).toBe(false)
    expect(requests.length).toBeGreaterThan(0)
    expect(checks).toBe(requests.length)
    for (const request of requests) {
      expect(request.signal).toBe(controller.signal)
      expect(request.authorization).toBe('Bearer fake-authorized-access')
      expect(request.body).not.toContain('fake-refresh-never-sent')
    }
    expect(
      requests.some((request) =>
        request.body.includes('fake-authorized-project'),
      ),
    ).toBe(true)
  })

  it('uses the legacy local quota reading when the summary has no recognized buckets', async () => {
    const requests: string[] = []
    const fetchQuota = createAuthorizedFetchAccountQuota({
      authorize: async () => authorized(),
      logger: silent,
      transport: () => async (url) => {
        requests.push(url)
        if (url.endsWith(':retrieveUserQuotaSummary'))
          return unrecognizedQuotaSummary()
        if (url.endsWith(':fetchAvailableModels')) return legacyGeminiQuota()
        throw new Error(`Unexpected quota request: ${url}`)
      },
    })

    const reading = await fetchQuota(ACCOUNT, new AbortController().signal)
    expect(requests.map((url) => url.split(':').at(-1))).toEqual([
      'retrieveUserQuotaSummary',
      'fetchAvailableModels',
    ])
    expect(reading.status).toBe('ok')
    expect(reading.quota?.groups.gemini?.remainingFraction).toBe(0.65)
  })

  it('keeps local quota failures on daily and never stores the production pool', async () => {
    for (const failure of [
      { name: '429', response: 429 },
      { name: '503', response: 503 },
      { name: 'network error', response: null },
    ]) {
      const requests: string[] = []
      const fetchQuota = createAuthorizedFetchAccountQuota({
        authorize: async () => authorized(),
        logger: silent,
        transport: () => async (url) => {
          requests.push(url)
          if (url.startsWith(ANTIGRAVITY_ENDPOINT_PROD)) {
            if (url.includes('fetchAvailableModels')) {
              return new Response(
                JSON.stringify({
                  models: {
                    'gemini-2.5-pro': {
                      quotaInfo: { remainingFraction: 0.91 },
                    },
                  },
                }),
              )
            }
            return new Response(
              JSON.stringify({
                groups: [
                  {
                    displayName: 'Gemini Models',
                    buckets: [
                      {
                        bucketId: 'gemini-weekly',
                        displayName: 'Weekly',
                        window: 'weekly',
                        remainingFraction: 0.91,
                      },
                    ],
                  },
                ],
              }),
            )
          }
          if (failure.response === null) throw new Error('daily unavailable')
          return new Response('daily unavailable', {
            status: failure.response,
          })
        },
      })

      const result = await fetchQuota(ACCOUNT, new AbortController().signal)
      expect(result.status, failure.name).toBe('error')
      expect(result.quota, failure.name).toBeUndefined()
      expect(requests.length, failure.name).toBeGreaterThan(0)
      expect(
        requests.some((url) => url.includes('fetchAvailableModels')),
        failure.name,
      ).toBe(true)
      expect(
        requests.every((url) => url.startsWith(ANTIGRAVITY_QUOTA_ENDPOINT)),
        failure.name,
      ).toBe(true)
      expect(JSON.stringify(result)).not.toContain('0.91')
    }
  })

  it('stops sending once the grant goes stale and does not apply the reading', async () => {
    const requests: SentRequest[] = []
    let checks = 0
    const fetchQuota = createAuthorizedFetchAccountQuota({
      authorize: async () =>
        authorized(async () => {
          checks += 1
          // Current for the first request only; replaced afterwards.
          return checks === 1
            ? { status: 'current' }
            : { status: 'stale', reason: 'credential replaced' }
        }),
      logger: silent,
      transport: recordingTransport(
        requests,
        () => new Response('summary unavailable', { status: 503 }),
      ),
    })
    const result = await fetchQuota(ACCOUNT, new AbortController().signal)
    expect(requests).toHaveLength(1)
    expect(result).toEqual({
      index: 0,
      email: undefined,
      status: 'error',
      disabled: false,
      error: 'quota check refused (stale grant: credential replaced)',
    })
  })

  it('stops after authorization when the check was aborted meanwhile', async () => {
    const requests: SentRequest[] = []
    const controller = new AbortController()
    const fetchQuota = createAuthorizedFetchAccountQuota({
      authorize: async () => {
        controller.abort()
        return authorized()
      },
      logger: silent,
      transport: recordingTransport(requests),
    })
    const result = await fetchQuota(ACCOUNT, controller.signal)
    expect(result).toEqual({
      index: 0,
      email: undefined,
      status: 'error',
      disabled: false,
      error: 'aborted',
    })
    expect(requests).toEqual([])
  })
})

describe('OpenCode local quota manager', () => {
  it('backs off and keeps cached quota stale when the daily host fails', async () => {
    const previousQuota = {
      gemini: { remainingFraction: 0.42, modelCount: 1 },
    }
    const account: AccountMetadataV3 = {
      refreshToken: 'local-manager-refresh-token',
      managedProjectId: 'managed-project',
      addedAt: 0,
      lastUsed: 0,
      cachedQuota: previousQuota,
    }
    const client = {
      auth: { set: mock(async () => {}) },
    } as unknown as PluginClient
    const requests: string[] = []
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      (async () =>
        new Response(
          JSON.stringify({ access_token: 'fresh-access', expires_in: 3600 }),
          { status: 200 },
        )) as unknown as typeof fetch,
    )
    const manager = createOpenCodeQuotaManager(client, 'google', {
      fetchVia: async (url) => {
        requests.push(url)
        if (url.startsWith(ANTIGRAVITY_ENDPOINT_PROD)) {
          if (url.includes('fetchAvailableModels'))
            return new Response(
              JSON.stringify({
                models: {
                  'gemini-2.5-pro': {
                    quotaInfo: { remainingFraction: 0.91 },
                  },
                },
              }),
            )
          return new Response(
            JSON.stringify({
              groups: [
                {
                  displayName: 'Gemini Models',
                  buckets: [
                    {
                      bucketId: 'gemini-weekly',
                      displayName: 'Weekly',
                      window: 'weekly',
                      remainingFraction: 0.91,
                    },
                  ],
                },
              ],
            }),
          )
        }
        return new Response('daily unavailable', { status: 503 })
      },
    })

    try {
      const result = await manager.refreshAccount(account, {
        index: 0,
        force: true,
      })
      expect(result.status).toBe('error')
      expect(manager.getBackoffUntil(account)).toBeGreaterThan(Date.now())
      expect(account.cachedQuota).toEqual(previousQuota)
      expect(requests.some((url) => url.includes('fetchAvailableModels'))).toBe(
        true,
      )
      expect(
        requests.every((url) => url.startsWith(ANTIGRAVITY_QUOTA_ENDPOINT)),
      ).toBe(true)
      expect(JSON.stringify(result)).not.toContain('0.91')
    } finally {
      await manager.dispose()
      fetchSpy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// Account-store quota checks over the genuine public store
//
// Use the store and filesystem code copied into core from the pinned
// @cortexkit/common-auth 0.45.0 archive.
// Its common-auth-embedded/source-output.json records each file's size and
// SHA-256 from the pinned archive at
// `tools/common-auth-build/inputs/cortexkit-common-auth-0.45.0.tgz`. Verify each file against that
// record before loading it with loadCommonAuthStoreModules; any difference
// fails the test. Account files live in a separate disposable directory.
// ---------------------------------------------------------------------------

let genuine: Promise<CommonAuthStoreModules> | undefined

/**
 * Loads the store and filesystem copy embedded in the core package from the
 * pinned archive. Before loading, it verifies that the embedding
 * receipt names that archive and each file matches the receipt's recorded size
 * and SHA-256.
 */
function genuineModules(): Promise<CommonAuthStoreModules> {
  genuine ??= loadVerifiedStoreModules()
  const owner = hooks.lifetime
  return owner
    .operation(genuine)
    .then((modules) => managedStoreModules(owner, modules))
}

describe('account-store quota service', () => {
  let configDir = ''
  let previousConfigDir: string | undefined
  const repositories: AccountRepository[] = []
  const silent: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  } as unknown as Logger

  beforeEach(async () => {
    previousConfigDir = process.env.OPENCODE_CONFIG_DIR
    configDir = await realpath(
      await mkdtemp(join(tmpdir(), 'agy-quota-store-')),
    )
    process.env.OPENCODE_CONFIG_DIR = configDir
  })

  afterEach(async () => {
    for (const repository of repositories.splice(0)) await repository.dispose()
    if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
    await rm(configDir, { recursive: true, force: true })
  })

  const login = (refresh: string, email: string) => ({
    type: 'success' as const,
    refresh,
    access: 'never-stored',
    expires: 1,
    email,
    projectId: '',
  })

  async function storeService(
    onRequest?: (bearer: string | null) => Promise<void> | void,
    options: {
      /** The manager's clock. */
      now?: () => number
      /** Runs before the manager is loaded, with the store's rows. */
      seed?: (repository: AccountRepository) => Promise<void>
      /** Makes every quota write the manager sends fail. */
      failQuotaWrites?: boolean
      /**
       * After real writes finish, the test fixture appends a flush failure
       * without a row ID.
       */
      unscopedFlushFailure?: boolean
      mayRun?: () => Promise<boolean>
      /**
       * Reports progress while loading modules, initializing and opening the store,
       * writing logins, and loading the manager to locate a stalled setup operation.
       */
      trace?: (phase: string) => void
      ensureProject?: ReturnType<
        typeof createLocalAccountCredentials
      >['ensureProject']
      assertGrantCurrent?: ReturnType<
        typeof createLocalAccountCredentials
      >['assertGrantCurrent']
      summaryResponse?: unknown
    } = {},
  ) {
    options.trace?.('modules-start')
    const modules = await genuineModules()
    options.trace?.('initialization-start')
    expect((await initializeFreshAccountStoreFor(modules)).status).toBe(
      'completed',
    )
    options.trace?.('open-start')
    const exchanged: string[] = []
    const opening = await openAccountStore({
      modules,
      createRepository: createAccountRepositoryFactory(modules),
      exchange: async ({ refreshToken }) => {
        exchanged.push(refreshToken)
        return {
          accessToken: `access-for-${refreshToken}`,
          refreshToken,
          expiresAt: Date.now() + 3_600_000,
        }
      },
    })
    if (opening.status !== 'ready') throw new Error('store is not ready')
    const repository = opening.repository
    repositories.push(repository)
    options.trace?.('login-commit-start')
    await commitLogins(repository, [
      login('token-a|project-a', 'a@example.test'),
      login('token-b|project-b', 'b@example.test'),
    ])
    options.trace?.('login-commit-done')
    await options.seed?.(repository)
    // The manager writes through this view; with `failQuotaWrites` its
    // quota writes fail while every other operation reaches the store.
    const managerRepository: AccountRepository =
      options.failQuotaWrites || options.unscopedFlushFailure
        ? new Proxy(repository, {
            get(target, key) {
              if (key === 'recordQuota' && options.failQuotaWrites) {
                return async () => {
                  throw new Error('quota write failed')
                }
              }
              if (key === 'flush' && options.unscopedFlushFailure) {
                return async () => {
                  const report = await target.flush()
                  return {
                    completed: report.completed,
                    failures: [
                      ...report.failures,
                      {
                        operation: 'flush',
                        kind: 'unexpected',
                        retryable: false,
                        ambiguous: true,
                        message: 'a write failed for no named row',
                      },
                    ],
                  }
                }
              }
              const value = Reflect.get(target, key)
              return typeof value === 'function' ? value.bind(target) : value
            },
          })
        : repository
    options.trace?.('manager-load-start')
    const manager = await loadAccountManagerFromRepository(managerRepository, {
      onDiagnostic: () => {},
      ...(options.now !== undefined ? { now: options.now } : {}),
    })
    options.trace?.('manager-load-done')
    const bearers: Array<string | null> = []
    const service = createStoreQuotaService({
      manager,
      repository,
      logger: silent,
      mayRun: options.mayRun,
      credentials: {
        ...createLocalAccountCredentials(manager, {
          repository: managerRepository,
          // A fixed project answer, so the check never makes the live project
          // lookup the local project cache would make.
          ensureProject: async (auth) => ({
            auth,
            effectiveProjectId: 'project-from-cache',
          }),
        }),
        ...(options.ensureProject
          ? { ensureProject: options.ensureProject }
          : {}),
        ...(options.assertGrantCurrent
          ? { assertGrantCurrent: options.assertGrantCurrent }
          : {}),
      },
      transport: () => async (url, init) => {
        const bearer = new Headers(init.headers).get('authorization')
        bearers.push(bearer)
        await onRequest?.(bearer)
        if (url.includes('retrieveUserQuotaSummary')) {
          return new Response(
            JSON.stringify(
              options.summaryResponse ?? {
                groups: [
                  {
                    displayName: 'Gemini',
                    buckets: [
                      {
                        bucketId: 'gemini-weekly',
                        remainingFraction: 0.25,
                        window: 'weekly',
                        resetTime: '2030-01-01T00:00:00Z',
                      },
                    ],
                  },
                ],
              },
            ),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ buckets: [] }), { status: 200 })
      },
    })
    const rows = async () => {
      await repository.flush()
      const read = await repository.read()
      if (read.status !== 'ready') throw new Error('store is not ready')
      return read.rows
    }
    return { repository, manager, service, bearers, exchanged, rows }
  }

  it('checks the selected row with its own repository-refreshed bearer and records the reading on that row only', async () => {
    const store = await storeService()
    const targets = store.manager.getAccountsForQuotaCheck()
    const outcome = await store.service.refreshAccount(targets[1]!, {
      force: true,
    })
    await store.service.dispose()

    expect(outcome.status).toBe('recorded')
    expect(store.exchanged).toEqual(['token-b'])
    expect(new Set(store.bearers)).toEqual(
      new Set(['Bearer access-for-token-b']),
    )
    const [rowA, rowB] = await store.rows()
    expect(rowB?.quota.status).toBe('present')
    expect(rowA?.quota.status).toBe('absent')
  })

  it('persists a quota reading when unused buckets omit resetTime', async () => {
    const store = await storeService(undefined, {
      summaryResponse: {
        groups: [
          {
            displayName: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon',
            buckets: [
              {
                bucketId: 'gemini-weekly',
                displayName: 'Weekly Limit Remaining',
                window: 'weekly',
                resetTime: '2030-01-08T00:00:00Z',
                remainingFraction: 0.875,
              },
              {
                bucketId: 'gemini-5h',
                displayName: 'Five Hour Limit Remaining',
                window: '5h',
                resetTime: '2030-01-01T05:00:00Z',
                remainingFraction: 0.94,
              },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus 5.5',
            buckets: [
              {
                bucketId: '3p-weekly',
                displayName: 'Weekly Limit Remaining',
                window: 'weekly',
                remainingFraction: 1,
              },
              {
                bucketId: '3p-5h',
                displayName: 'Five Hour Limit Remaining',
                window: '5h',
                remainingFraction: 1,
              },
            ],
          },
        ],
      },
    })
    try {
      const [rowA] = await store.rows()
      const report = await store.service.checkStoreQuota([rowA!.ref])
      expect(report).toEqual({ checked: 1, notChecked: 0 })
      const [persisted] = await store.rows()
      expect(persisted?.quota.status).toBe('present')
      if (persisted?.quota.status !== 'present')
        throw new Error('expected quota')
      expect(
        persisted.quota.quota.cachedQuota?.['non-gemini']?.windows,
      ).toEqual([
        { window: '5h', remainingFraction: 1 },
        { window: 'weekly', remainingFraction: 1 },
      ])
    } finally {
      await store.service.dispose()
    }
  })

  it('loads local-store window balances when resetTime is absent or null', async () => {
    const checkedAt = 1_700_000_000_000
    const store = await storeService(undefined, {
      seed: async (repository) => {
        const read = await repository.read()
        if (read.status !== 'ready') throw new Error('store is not ready')
        await repository.recordQuota(read.rows[0]!.ref, {
          schemaVersion: 1,
          cachedQuotaUpdatedAt: checkedAt,
          cachedQuota: {
            gemini: {
              modelCount: 1,
              remainingFraction: 0,
              windows: [
                { window: '5h', remainingFraction: 1 },
                { window: 'weekly', remainingFraction: 0, resetTime: null },
              ],
            },
          },
        })
      },
    })
    try {
      expect(
        store.manager.getAccounts()[0]?.cachedQuota?.gemini?.windows,
      ).toStrictEqual([
        { window: '5h', remainingFraction: 1 },
        { window: 'weekly', remainingFraction: 0 },
      ])
    } finally {
      await store.service.dispose()
    }
  })

  it('discards deferred quota metadata after local authority changes without vetoing an admitted successor save', async () => {
    let local = true
    let sends = 0
    const store = await storeService(
      () => {
        if (++sends === 1) local = false
      },
      { mayRun: async () => local },
    )
    const update = spyOn(store.manager, 'updateQuotaCache')
    try {
      const target = store.manager.getAccountsForQuotaCheck()[0]!
      const outcome = await store.service.refreshAccount(target, {
        force: true,
      })
      expect(sends).toBe(1)
      expect(outcome.status).toBe('discarded')
      expect(update).not.toHaveBeenCalled()
      const row = (await store.rows())[0]
      expect(row?.quota.status).toBe('absent')
      expect(store.exchanged).toEqual(['token-a'])
      expect(row?.credential?.refreshToken).toBe('token-a')
    } finally {
      await store.service.dispose()
    }
  })

  it('refuses deferred quota project metadata when authority changes during resolution', async () => {
    const started = performance.now()
    const trace =
      process.env.ANTIGRAVITY_QUOTA_PHASE_TRACE === '1'
        ? (phase: string) =>
            console.error(
              JSON.stringify({
                quotaProjectPhase: phase,
                elapsedMs: performance.now() - started,
              }),
            )
        : undefined
    let local = true
    const store = await storeService(undefined, {
      trace,
      mayRun: async () => local,
      ensureProject: async (auth) => {
        trace?.('project-authority-change')
        local = false
        return {
          auth: { ...auth, refresh: `${auth.refresh}|late-managed-project` },
          effectiveProjectId: 'late-project',
        }
      },
    })
    const update = spyOn(store.manager, 'updateFromAuth')
    try {
      const target = store.manager.getAccountsForQuotaCheck()[0]!
      trace?.('refresh-start')
      const outcome = await store.service.refreshAccount(target, {
        force: true,
      })
      trace?.('refresh-done')
      expect(outcome.status).toBe('failed')
      expect(update).not.toHaveBeenCalled()
      expect(store.bearers).toHaveLength(0)
      trace?.('rows-start')
      expect((await store.rows())[0]?.quota.status).toBe('absent')
      trace?.('rows-done')
    } finally {
      trace?.('dispose-start')
      await store.service.dispose()
      trace?.('dispose-done')
    }
  })

  it('refuses a local quota physical send after authority changes during the final grant await', async () => {
    let local = true
    const store = await storeService(undefined, {
      mayRun: async () => local,
      assertGrantCurrent: async () => {
        local = false
      },
    })
    try {
      const target = store.manager.getAccountsForQuotaCheck()[0]!
      expect(
        (await store.service.refreshAccount(target, { force: true })).status,
      ).toBe('failed')
      expect(store.bearers).toHaveLength(0)
    } finally {
      await store.service.dispose()
    }
  })

  it('never attaches a reading to the credential that replaced the checked one', async () => {
    let replaced = false
    const holder: { repository?: AccountRepository } = {}
    const store = await storeService(async () => {
      if (replaced || holder.repository === undefined) return
      replaced = true
      const read = await holder.repository.read()
      const rowB = read.status === 'ready' ? read.rows[1] : undefined
      if (rowB === undefined) throw new Error('row B is missing')
      await holder.repository.replaceCredential(rowB.ref, {
        refreshToken: 'token-b2',
        disabled: 'keep',
      })
    })
    holder.repository = store.repository
    const targets = store.manager.getAccountsForQuotaCheck()
    await store.service.refreshAccount(targets[1]!, { force: true })
    await store.service.dispose()

    const rowB = (await store.rows())[1]
    expect(rowB?.credential?.refreshToken).toBe('token-b2')
    expect(rowB?.quota.status).toBe('absent')
  })

  it('reports as checked only readings the store holds for exactly the requested credentials', async () => {
    let replaced = false
    const holder: { repository?: AccountRepository } = {}
    const store = await storeService(async (bearer) => {
      // Row A's credential is replaced while its check runs.
      if (replaced || bearer !== 'Bearer access-for-token-a') return
      if (holder.repository === undefined) return
      replaced = true
      const read = await holder.repository.read()
      const rowA = read.status === 'ready' ? read.rows[0] : undefined
      if (rowA === undefined) throw new Error('row A is missing')
      await holder.repository.replaceCredential(rowA.ref, {
        refreshToken: 'token-a2',
        disabled: 'keep',
      })
    })
    holder.repository = store.repository
    const [rowA, rowB] = await store.rows()
    const unknown = { id: 'not-a-row', credentialEpoch: 1 }

    const report = await store.service.checkStoreQuota([
      rowA!.ref,
      rowB!.ref,
      unknown,
    ])
    await store.service.dispose()

    expect(report).toEqual({ checked: 1, notChecked: 2 })
    const [afterA, afterB] = await store.rows()
    expect(afterA?.credential?.refreshToken).toBe('token-a2')
    expect(afterA?.quota.status).toBe('absent')
    expect(afterB?.quota.status).toBe('present')
  })

  it("does not count an older stored reading that shares the new reading's time when the new one was not written", async () => {
    const clock = 1_700_000_000_000
    const store = await storeService(undefined, {
      now: () => clock,
      failQuotaWrites: true,
      seed: async (repository) => {
        const read = await repository.read()
        const rowB = read.status === 'ready' ? read.rows[1] : undefined
        if (rowB === undefined) throw new Error('row B is missing')
        // A reading already stored for row B at the very same time, with
        // a different remaining fraction than the check will fetch.
        await repository.recordQuota(rowB.ref, {
          schemaVersion: 1,
          cachedQuotaAccountId: createHash('sha256')
            .update('token-b')
            .digest('hex')
            .slice(0, 16),
          cachedQuota: {
            gemini: { modelCount: 1, remainingFraction: 0.9 },
          },
          cachedQuotaUpdatedAt: clock,
        })
      },
    })
    const rowB = (await store.rows())[1]

    const report = await store.service.checkStoreQuota([rowB!.ref])
    await store.service.dispose()

    expect(report).toEqual({ checked: 0, notChecked: 1 })
    const after = (await store.rows())[1]
    expect(
      after?.quota.status === 'present'
        ? after.quota.quota.cachedQuota?.gemini?.remainingFraction
        : undefined,
    ).toBe(0.9)
  })

  it('confirms no reading when the drain reports a failure that names no row, even if the stored reading matches', async () => {
    const store = await storeService(undefined, {
      now: () => 1_700_000_000_000,
      unscopedFlushFailure: true,
    })
    const rowB = (await store.rows())[1]

    const report = await store.service.checkStoreQuota([rowB!.ref])
    await store.service.dispose()

    // The new quota reading is stored, but a failure without a row ID
    // prevents reporting the account as checked.
    const after = (await store.rows())[1]
    expect(after?.quota.status).toBe('present')
    expect(report).toEqual({ checked: 0, notChecked: 1 })
  })

  it('confirms no reading when the drain fails with a persist error that lists no failure', async () => {
    const store = await storeService(undefined, {
      now: () => 1_700_000_000_000,
    })
    const rowB = (await store.rows())[1]
    // Let real quota writes finish, then inject a persistence error with no
    // identified failed rows.
    const drain = store.manager.saveToDisk.bind(store.manager)
    store.manager.saveToDisk = async () => {
      await drain()
      throw Object.assign(new Error('persist failed'), {
        name: 'AccountManagerPersistError',
        report: { completed: 0, failures: [] },
      })
    }

    const report = await store.service.checkStoreQuota([rowB!.ref])
    await store.service.dispose()

    expect((await store.rows())[1]?.quota.status).toBe('present')
    expect(report).toEqual({ checked: 0, notChecked: 1 })
  })

  it('refuses a target whose row the manager no longer holds, without refreshing or sending', async () => {
    const store = await storeService()
    const targets = store.manager.getAccountsForQuotaCheck()
    const accountA = store.manager.getAccounts()[0]
    expect(store.manager.removeAccount(accountA!)).toBe(true)

    const outcome = await store.service.refreshAccount(targets[0]!, {
      force: true,
    })
    await store.service.dispose()
    expect(outcome.status).toBe('failed')
    expect(store.exchanged).toEqual([])
    expect(store.bearers).toEqual([])
  })
})

describe('vault quota check', () => {
  type Admission = VaultSendAdmission
  type QuotaFetch = NonNullable<
    Parameters<typeof fetchVaultAccountQuota>[0]['transport']
  >
  const ref: VaultRouteRef = {
    routeId: 'route-1',
    credentialId: 'credential-1',
    accountIdentity: 'account-1',
    label: 'Vault account',
  }
  const silent = { debug: () => {} }

  /**
   * Models vault authorization for quota requests. Each authorization supplies
   * one credential containing a token, project and record version. Each `send`
   * call gets a new authorization. If its first response is 401, the helper
   * records that credential's version and retries once with a new authorization
   * and version. At `refuseFrom` and every later `send` call, it throws before
   * authorizing or dispatching a request.
   */
  function vaultSource(options: { refuseFrom?: number } = {}) {
    const issued: Admission[] = []
    const reported401: number[] = []
    let calls = 0
    const admit = (): Admission => {
      const version = issued.length + 1
      const admission = {
        routeId: ref.routeId,
        credentialId: ref.credentialId,
        accountIdentity: ref.accountIdentity,
        recordVersion: version,
        projectId: `vault-project-${version}`,
        accessToken: `vault-token-${version}`,
        expiresAtMs: null,
      }
      issued.push(admission)
      return admission
    }
    const source: VaultQuotaSource = {
      async send(_ref, dispatch, sendOptions) {
        calls += 1
        if (options.refuseFrom !== undefined && calls >= options.refuseFrom) {
          throw new Error('the vault refused to admit this account')
        }
        let admission = admit()
        let response = await dispatch(admission, sendOptions.signal)
        if (response.status === 401) {
          reported401.push(admission.recordVersion)
          admission = admit()
          response = await dispatch(admission, sendOptions.signal)
        }
        return response
      },
      attribution: (admission) => ({
        routeId: admission.routeId,
        credentialId: admission.credentialId,
        accountIdentity: admission.accountIdentity,
        recordVersion: admission.recordVersion,
      }),
    }
    return { source, issued, reported401 }
  }

  interface Sent {
    url: string
    bearer: string | null
    project: string | undefined
  }

  function recordingTransport(
    sent: Sent[],
    answer: (request: Sent, index: number) => Response,
  ): QuotaFetch {
    return async (url, init) => {
      const body = JSON.parse(String(init.body ?? '{}')) as {
        project?: string
      }
      const request: Sent = {
        url,
        bearer: new Headers(init.headers).get('authorization'),
        project: body.project,
      }
      sent.push(request)
      return answer(request, sent.length - 1)
    }
  }

  const summaryOk = () =>
    new Response(
      JSON.stringify({
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              {
                bucketId: 'gemini-weekly',
                displayName: 'Weekly',
                window: 'weekly',
                remainingFraction: 0.5,
              },
            ],
          },
        ],
      }),
      { status: 200 },
    )

  /** Each HTTP request uses the token and project returned by its own vault authorization. */
  function expectOneAdmissionPerRequest(sent: Sent[], issued: Admission[]) {
    const byToken = new Map(
      issued.map((admission) => [`Bearer ${admission.accessToken}`, admission]),
    )
    const bearers = sent.map((request) => request.bearer)
    expect(new Set(bearers).size).toBe(bearers.length)
    for (const request of sent) {
      const admission = byToken.get(request.bearer ?? '')
      expect(admission).toBeDefined()
      if (request.project !== undefined) {
        expect(String(request.project)).toBe(admission?.projectId ?? '')
      }
    }
  }

  it('uses the legacy vault quota reading when the summary has no recognized buckets', async () => {
    const vault = vaultSource()
    const sent: Sent[] = []
    const reading = await fetchVaultAccountQuota({
      source: vault.source,
      ref,
      signal: new AbortController().signal,
      logger: silent,
      transport: recordingTransport(sent, ({ url }) => {
        if (url.endsWith(':retrieveUserQuotaSummary'))
          return unrecognizedQuotaSummary()
        if (url.endsWith(':fetchAvailableModels')) return legacyGeminiQuota()
        throw new Error(`Unexpected quota request: ${url}`)
      }),
    })

    expect({
      requests: sent.map(({ url }) => url.split(':').at(-1)),
      fellBackToLegacy: reading.fellBackToLegacy,
      geminiRemaining: reading.quota.groups.gemini?.remainingFraction,
    }).toEqual({
      requests: ['retrieveUserQuotaSummary', 'fetchAvailableModels'],
      fellBackToLegacy: true,
      geminiRemaining: 0.65,
    })
    expectOneAdmissionPerRequest(sent, vault.issued)
  })

  it('keeps summary and legacy requests on daily after a failed summary', async () => {
    const vault = vaultSource()
    const sent: Sent[] = []
    let summaryCalls = 0
    const reading = await fetchVaultAccountQuota({
      source: vault.source,
      ref,
      signal: new AbortController().signal,
      logger: silent,
      transport: recordingTransport(sent, (request) => {
        if (request.url.includes('retrieveUserQuotaSummary')) {
          summaryCalls += 1
          return summaryCalls === 1
            ? new Response('busy', { status: 503 })
            : summaryOk()
        }
        return new Response(JSON.stringify({ buckets: [] }), { status: 200 })
      }),
    })

    const summaryRequests = sent.filter((request) =>
      request.url.includes('retrieveUserQuotaSummary'),
    )
    expect(summaryRequests).toHaveLength(1)
    expect(
      sent.every((request) =>
        request.url.startsWith(ANTIGRAVITY_QUOTA_ENDPOINT),
      ),
    ).toBe(true)
    expectOneAdmissionPerRequest(sent, vault.issued)
    expect(vault.issued).toHaveLength(sent.length)

    expect(reading.fellBackToLegacy).toBe(true)
    expect(
      sent.some((request) => request.url.includes('fetchAvailableModels')),
    ).toBe(true)
  })

  it('does not substitute the production pool when a vault daily read fails', async () => {
    for (const failure of [
      { name: '429', response: 429 },
      { name: '503', response: 503 },
      { name: 'network error', response: null },
    ]) {
      const vault = vaultSource()
      const sent: Sent[] = []
      const reading = await fetchVaultAccountQuota({
        source: vault.source,
        ref,
        signal: new AbortController().signal,
        logger: silent,
        transport: recordingTransport(sent, (request) => {
          if (request.url.startsWith(ANTIGRAVITY_ENDPOINT_PROD)) {
            return request.url.includes('fetchAvailableModels')
              ? new Response(
                  JSON.stringify({
                    models: {
                      'gemini-2.5-pro': {
                        quotaInfo: { remainingFraction: 0.91 },
                      },
                    },
                  }),
                )
              : summaryOk()
          }
          if (failure.response === null) throw new Error('daily unavailable')
          return new Response('daily unavailable', {
            status: failure.response,
          })
        }),
      })

      expect(sent.length, failure.name).toBeGreaterThan(0)
      expect(
        sent.every((request) =>
          request.url.startsWith(ANTIGRAVITY_QUOTA_ENDPOINT),
        ),
        failure.name,
      ).toBe(true)
      expect(
        sent.some((request) => request.url.includes('fetchAvailableModels')),
        failure.name,
      ).toBe(true)
      expect(reading.quota.groups, failure.name).toEqual({})
      expect(reading.quota.error, failure.name).toBeDefined()
      expect(JSON.stringify(reading)).not.toContain('0.5')
    }
  })

  it('stops at an admission refusal between attempts and sends nothing more', async () => {
    const vault = vaultSource({ refuseFrom: 3 })
    const sent: Sent[] = []
    const reading = await fetchVaultAccountQuota({
      source: vault.source,
      ref,
      signal: new AbortController().signal,
      logger: silent,
      transport: recordingTransport(
        sent,
        () => new Response('busy', { status: 503 }),
      ),
    })

    // The first two authorizations succeed. The third is refused, so no later
    // HTTP request is sent.
    expect(vault.issued).toHaveLength(2)
    expect(sent).toHaveLength(2)
    expectOneAdmissionPerRequest(sent, vault.issued)
    expect(reading.quota.error).toBe('Failed to fetch Antigravity quota')
    expect(reading.quotaAttribution).toBeUndefined()
  })

  it('hands a 401 to the source with its own admission and builds the retry from the retry admission', async () => {
    const vault = vaultSource()
    const sent: Sent[] = []
    const reading = await fetchVaultAccountQuota({
      source: vault.source,
      ref,
      signal: new AbortController().signal,
      logger: silent,
      transport: recordingTransport(sent, (request, index) => {
        if (request.url.includes('retrieveUserQuotaSummary')) {
          return index === 0 || request.bearer === 'Bearer vault-token-1'
            ? new Response('unauthorized', { status: 401 })
            : summaryOk()
        }
        return new Response(JSON.stringify({ buckets: [] }), { status: 200 })
      }),
    })

    expect(vault.reported401).toContain(1)
    expectOneAdmissionPerRequest(sent, vault.issued)
    expect(reading.fellBackToLegacy).toBe(false)
    expect(reading.quotaAttribution?.recordVersion).not.toBe(1)
  })

  it('retries the model list without a project under a new admission after a 403', async () => {
    const vault = vaultSource()
    const sent: Sent[] = []
    const reading = await fetchVaultAccountQuota({
      source: vault.source,
      ref,
      signal: new AbortController().signal,
      logger: silent,
      transport: recordingTransport(sent, (request) => {
        if (request.url.includes('retrieveUserQuotaSummary')) {
          return new Response('no', { status: 403 })
        }
        if (request.url.includes('fetchAvailableModels')) {
          return request.project === undefined
            ? new Response(JSON.stringify({ models: {} }), { status: 200 })
            : new Response('no', { status: 403 })
        }
        return new Response(JSON.stringify({ buckets: [] }), { status: 200 })
      }),
    })

    const models = sent.filter((request) =>
      request.url.includes('fetchAvailableModels'),
    )
    expect(models.map((request) => request.project === undefined)).toEqual([
      false,
      true,
    ])
    expect(models[1]?.bearer).not.toBe(models[0]?.bearer)
    expectOneAdmissionPerRequest(sent, vault.issued)
    expect(reading.fellBackToLegacy).toBe(true)
  })

  it('never exchanges a refresh token or sends outside the injected transport', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      (async () => {
        throw new Error('no global fetch is allowed in a vault quota check')
      }) as unknown as typeof fetch,
    )
    try {
      const vault = vaultSource()
      const sent: Sent[] = []
      await fetchVaultAccountQuota({
        source: vault.source,
        ref,
        signal: new AbortController().signal,
        logger: silent,
        transport: recordingTransport(sent, () => summaryOk()),
      })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(sent.some((request) => request.url.includes('oauth2'))).toBe(false)
      expect(sent.length).toBeGreaterThan(0)
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
