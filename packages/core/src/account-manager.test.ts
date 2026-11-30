import { describe, expect, it, jest } from 'bun:test'
import {
  AccountManager,
  AccountManagerPersistError,
} from './account-manager.ts'
import { AccountRepositoryError } from './account-repository.ts'
import type {
  AccountFlushReport,
  AccountRefreshOutcome,
  AccountRepository,
  AccountRepositoryFailure,
  AccountRepositoryRead,
  AccountRow,
  FingerprintObservation,
  MetadataMutator,
  ProviderMetadata,
  RoutingSettings,
  RowRef,
} from './account-repository-types.ts'
import type { AccountStorageStore } from './account-storage.ts'
import type { AccountStorageV4 } from './account-types.ts'
import { HealthScoreTracker, TokenBucketTracker } from './rotation.ts'

function createStore(initial: AccountStorageV4 | null = null) {
  let state = initial
  let mergedSaves = 0
  let mutations = 0
  const store: AccountStorageStore = {
    load: async () => state,
    saveMerged: async (_path, next) => {
      mergedSaves++
      state = next
      return next
    },
    mutate: async (_path, fn) => {
      mutations++
      const current = state ?? { version: 4, accounts: [], activeIndex: 0 }
      state = (await fn(current)) ?? current
      return state
    },
    clear: async () => {
      state = null
    },
  }
  return {
    store,
    state: () => state,
    mergedSaves: () => mergedSaves,
    mutations: () => mutations,
  }
}

const stored: AccountStorageV4 = {
  version: 4,
  accounts: [
    { refreshToken: 'r1', projectId: 'p1', addedAt: 1, lastUsed: 0 },
    { refreshToken: 'r2', projectId: 'p2', addedAt: 1, lastUsed: 0 },
  ],
  activeIndex: 0,
}

describe('core AccountManager', () => {
  it('persists pool-file request counts without needing another selection or mutation', async () => {
    const memory = createStore(stored)
    const manager = new AccountManager(undefined, stored, {
      store: memory.store,
    })
    try {
      await manager.flushSaveToDisk()
      const before = memory.mergedSaves()
      manager.recordRequest(1, 'gemini')
      manager.recordRequest(1, 'gemini')
      await manager.flushSaveToDisk()
      expect(memory.state()?.accounts[1]?.dailyRequestCounts?.gemini).toBe(2)
      expect(
        memory.state()?.accounts[0]?.dailyRequestCounts?.gemini,
      ).toBeUndefined()
      expect(memory.mergedSaves()).toBeGreaterThan(before)
    } finally {
      await manager.dispose()
    }
  })

  it('constructs from stored and fallback auth', () => {
    const memory = createStore(stored)
    const manager = new AccountManager(
      { type: 'oauth', refresh: 'r3|p3' },
      stored,
      { store: memory.store },
    )
    expect(
      manager.getAccounts().map((account) => account.parts.refreshToken),
    ).toEqual(['r1', 'r2', 'r3'])
  })

  it('normalizes persisted legacy quota keys for soft-quota and proactive-rotation reads', () => {
    const now = 1_700_000_000_000
    const legacy: AccountStorageV4 = {
      version: 4,
      accounts: [
        {
          refreshToken: 'legacy-token',
          addedAt: 1,
          lastUsed: 0,
          cachedQuota: {
            claude: { remainingFraction: 0.4, modelCount: 1 },
          },
          cachedQuotaUpdatedAt: now,
        },
        {
          refreshToken: 'other-token',
          addedAt: 1,
          lastUsed: 0,
        },
      ],
      activeIndex: 0,
    }
    const memory = createStore(legacy)
    const manager = new AccountManager(undefined, legacy, {
      store: memory.store,
      now: () => now,
    })
    const account = manager.getAccounts()[0]!

    expect(
      manager.isAccountOverSoftQuota(
        account,
        'claude',
        50,
        60_000,
        'claude-sonnet',
      ),
    ).toBe(true)
    expect(
      manager.shouldProactivelyRotate('claude', 'claude-sonnet', 50, 60_000),
    ).toBe(true)
  })

  it.each([
    'sticky',
    'round-robin',
    'hybrid',
  ] as const)('selects an account with %s strategy', (strategy) => {
    const memory = createStore(stored)
    const manager = new AccountManager(undefined, stored, {
      store: memory.store,
      now: () => 10_000,
    })
    expect(
      manager.getCurrentOrNextForFamily('gemini', 'gemini-3-pro', strategy),
    ).not.toBeNull()
  })

  it('hybrid skips the active Gemini account limited on the antigravity header style', () => {
    const now = 1_700_000_000_000
    const hybridStored: AccountStorageV4 = {
      version: 4,
      accounts: [
        { refreshToken: 'r1', projectId: 'p1', addedAt: 1, lastUsed: 0 },
        { refreshToken: 'r2', projectId: 'p2', addedAt: 1, lastUsed: 0 },
        { refreshToken: 'r3', projectId: 'p3', addedAt: 1, lastUsed: 0 },
        { refreshToken: 'r4', projectId: 'p4', addedAt: 1, lastUsed: 0 },
      ],
      activeIndex: 1,
      activeIndexByFamily: { gemini: 1 },
    }
    const memory = createStore(hybridStored)
    const manager = new AccountManager(undefined, hybridStored, {
      store: memory.store,
      now: () => now,
      random: () => 0.5,
    })
    const limited = manager.getAccounts()[1]!
    manager.markRateLimitedWithReason(
      limited,
      'gemini',
      'antigravity-gemini-3.6-flash',
      'RATE_LIMIT_EXCEEDED',
    )

    const selected = manager.getCurrentOrNextForFamily(
      'gemini',
      'antigravity-gemini-3.6-flash',
      'hybrid',
    )

    expect(selected?.index).toBe(0)
  })

  it('hybrid returns null when every Gemini account is limited on the antigravity header style', () => {
    const now = 1_700_000_000_000
    const hybridStored: AccountStorageV4 = {
      version: 4,
      accounts: [
        { refreshToken: 'r1', projectId: 'p1', addedAt: 1, lastUsed: 0 },
        { refreshToken: 'r2', projectId: 'p2', addedAt: 1, lastUsed: 0 },
        { refreshToken: 'r3', projectId: 'p3', addedAt: 1, lastUsed: 0 },
        { refreshToken: 'r4', projectId: 'p4', addedAt: 1, lastUsed: 0 },
      ],
      activeIndex: 1,
      activeIndexByFamily: { gemini: 1 },
    }
    const memory = createStore(hybridStored)
    const manager = new AccountManager(undefined, hybridStored, {
      store: memory.store,
      now: () => now,
      random: () => 0.5,
    })
    for (const account of manager.getAccounts()) {
      manager.markRateLimitedWithReason(
        account,
        'gemini',
        'antigravity-gemini-3.6-flash',
        'RATE_LIMIT_EXCEEDED',
      )
    }

    const selected = manager.getCurrentOrNextForFamily(
      'gemini',
      'antigravity-gemini-3.6-flash',
      'hybrid',
    )

    expect(selected).toBeNull()
  })

  it('tracks model-specific limits independently', () => {
    let now = 1_000
    const memory = createStore(stored)
    const manager = new AccountManager(undefined, stored, {
      store: memory.store,
      now: () => now,
      random: () => 0.5,
    })
    const first = manager.getAccounts()[0]!
    manager.markRateLimitedWithReason(
      first,
      'gemini',
      'gemini-3-pro',
      'RATE_LIMIT_EXCEEDED',
    )
    expect(manager.isRateLimited(first, 'gemini', 'gemini-3-pro')).toBe(true)
    expect(manager.isRateLimited(first, 'gemini', 'gemini-3-flash')).toBe(false)
    now += 30_001
    expect(manager.isRateLimited(first, 'gemini', 'gemini-3-pro')).toBe(false)
  })

  it('isolates child selection from its exact parent', () => {
    const memory = createStore(stored)
    const manager = new AccountManager(undefined, stored, {
      store: memory.store,
    })
    const select = (id: string, parentId?: string) =>
      manager.getCurrentOrNextForFamily(
        'gemini',
        null,
        'round-robin',
        false,
        100,
        600_000,
        { id, parentId },
      )?.index
    expect(select('root')).toBe(0)
    expect(select('child', 'root')).toBe(1)
  })

  it('uses destructive store mutation for replacement saves', async () => {
    const memory = createStore(stored)
    const manager = new AccountManager(undefined, stored, {
      store: memory.store,
    })
    manager.removeAccountByIndex(0)
    await manager.saveToDiskReplace()
    expect(memory.mutations()).toBe(1)
    expect(
      memory.state()?.accounts.map((account) => account.refreshToken),
    ).toEqual(['r2'])
  })

  it('persists and restores the cachedQuotaAccountId stamp across save→loadFromDisk', async () => {
    const seeded: AccountStorageV4 = {
      version: 4,
      accounts: [
        { refreshToken: 'r1', projectId: 'p1', addedAt: 1, lastUsed: 0 },
        { refreshToken: 'r2', projectId: 'p2', addedAt: 1, lastUsed: 0 },
      ],
      activeIndex: 0,
    }
    const memory = createStore(seeded)
    const manager = new AccountManager(undefined, seeded, {
      store: memory.store,
      now: () => 1_700_000_000_000,
    })
    // Seed a cached quota for the first account — this also stamps it with
    // the opaque identity derived from `r1`.
    manager.updateQuotaCache(0, {
      gemini: { remainingFraction: 0.42, modelCount: 1 },
    })
    expect(manager.getAccounts()[0]?.cachedQuotaAccountId).toMatch(
      /^[a-f0-9]{16}$/,
    )
    const expectedStamp = manager.getAccounts()[0]?.cachedQuotaAccountId

    await manager.saveToDiskReplace()

    const persisted = memory.state()
    expect(persisted?.accounts[0]?.cachedQuota).toEqual({
      gemini: { remainingFraction: 0.42, modelCount: 1 },
    })
    expect(persisted?.accounts[0]?.cachedQuotaAccountId).toBe(expectedStamp)

    // Roundtrip: a fresh manager built from the persisted snapshot must
    // surface the same stamp on the same account (same refresh token).
    const reloaded = new AccountManager(undefined, persisted ?? undefined, {
      store: memory.store,
      now: () => 1_700_000_001_000,
    })
    expect(reloaded.getAccounts()[0]?.cachedQuotaAccountId).toBe(expectedStamp)
    // Stamp mismatch path: a roundtripped account whose stored stamp no
    // longer matches its current refresh token is dropped at projection
    // time (no quota rendered) — see `toCommandAccountRow` /
    // `updateQuotaCache`. Here we just confirm the in-memory stamp is
    // present so the projection can decide.
    const tampered: AccountStorageV4 = {
      version: 4,
      accounts: [
        {
          refreshToken: 'r1',
          addedAt: 1,
          lastUsed: 0,
          // Stale stamp captured for a different refresh token.
          cachedQuotaAccountId: 'deadbeefcafebabe',
          cachedQuota: { gemini: { remainingFraction: 0.42, modelCount: 1 } },
        },
      ],
      activeIndex: 0,
    }
    const tamperedMemory = createStore(tampered)
    const tamperedManager = new AccountManager(undefined, tampered, {
      store: tamperedMemory.store,
    })
    expect(tamperedManager.getAccounts()[0]?.cachedQuotaAccountId).toBe(
      'deadbeefcafebabe',
    )
    // The next legitimate update rewrites the stamp from the current
    // refresh token, so a write to the same account cannot persist the
    // stale stamp forward.
    tamperedManager.updateQuotaCache(0, {
      gemini: { remainingFraction: 0.5, modelCount: 1 },
    })
    expect(tamperedManager.getAccounts()[0]?.cachedQuotaAccountId).not.toBe(
      'deadbeefcafebabe',
    )
  })

  it('persists and restores the captured tier schema marker across save→loadFromDisk', async () => {
    const seeded = {
      version: 4,
      accounts: [
        {
          refreshToken: 'r1',
          projectId: 'p1',
          addedAt: 1,
          lastUsed: 0,
          capturedTierId: 'free-tier',
          capturedTierAt: 1_700_000_000_000,
          capturedTierSchemaVersion: 1,
        },
      ],
      activeIndex: 0,
    } as AccountStorageV4 & {
      accounts: Array<{ capturedTierSchemaVersion?: number }>
    }
    const memory = createStore(seeded)
    const manager = new AccountManager(undefined, seeded, {
      store: memory.store,
    })

    await manager.saveToDiskReplace()

    expect(memory.state()?.accounts[0]).toMatchObject({
      capturedTierSchemaVersion: 1,
    })
    const reloaded = new AccountManager(
      undefined,
      memory.state() ?? undefined,
      { store: memory.store },
    )
    expect(
      (reloaded.getAccounts()[0] as { capturedTierSchemaVersion?: number })
        ?.capturedTierSchemaVersion,
    ).toBe(1)
  })

  it('drops the quota write when the refresh token captured at refresh time is gone (remove-during-refresh race)', () => {
    // Race: an async quota refresh is in flight for account A while the
    // user removes account A from the pool. When the refresh resolves,
    // index 0 now points at a different account (B). Without the
    // identity check the quota would be written onto B's slot — exactly
    // the cross-account misattribution P1#3 fixes.
    const seeded: AccountStorageV4 = {
      version: 4,
      accounts: [
        { refreshToken: 'r1', projectId: 'p1', addedAt: 1, lastUsed: 0 },
        { refreshToken: 'r2', projectId: 'p2', addedAt: 1, lastUsed: 0 },
      ],
      activeIndex: 0,
    }
    const memory = createStore(seeded)
    const manager = new AccountManager(undefined, seeded, {
      store: memory.store,
    })

    // Capture the refresh token BEFORE the (simulated) async refresh
    // resolves. The caller is expected to pass this as
    // `expectedRefreshToken` so the write is bound to the right account.
    const refreshTokenForA = manager.getAccounts()[0]?.parts.refreshToken
    expect(refreshTokenForA).toBe('r1')

    // Concurrent user action: remove account A. Account B (r2) now sits
    // at index 0.
    expect(manager.removeAccountByIndex(0)).toBe(true)
    expect(manager.getAccounts()[0]?.parts.refreshToken).toBe('r2')

    // The async refresh finally resolves. The caller re-resolves the
    // live index for `r1` (which is now `-1`) and the quota write is
    // then attempted via `updateQuotaCache` at index 0 with the
    // captured `expectedRefreshToken`. The guard MUST drop the write
    // because the captured token no longer matches the account at
    // index 0 — B would otherwise receive A's quota percentages.
    const liveIndex = manager
      .getAccounts()
      .findIndex((entry) => entry.parts.refreshToken === refreshTokenForA)
    expect(liveIndex).toBe(-1)
    manager.updateQuotaCache(
      0,
      { gemini: { remainingFraction: 0.42, modelCount: 1 } },
      refreshTokenForA,
    )
    // No quota should have landed on whichever account shifted into
    // index 0.
    expect(manager.getAccounts()[0]?.cachedQuota).toBeUndefined()
    expect(manager.getAccounts()[0]?.cachedQuotaAccountId).toBeUndefined()
  })

  it('coalesces requested saves and dispose flushes immediately', async () => {
    const memory = createStore(stored)
    const manager = new AccountManager(undefined, stored, {
      store: memory.store,
    })
    manager.requestSaveToDisk()
    manager.requestSaveToDisk()
    await manager.dispose()
    expect(memory.mergedSaves()).toBe(1)
  })
})

describe('AccountManager instance dependencies', () => {
  it('keeps injected clocks isolated between manager instances', () => {
    const firstMemory = createStore(stored)
    const secondMemory = createStore(stored)
    const first = new AccountManager(undefined, stored, {
      store: firstMemory.store,
      now: () => 1_000,
    })
    const second = new AccountManager(undefined, stored, {
      store: secondMemory.store,
      now: () => 9_000,
    })

    first.markAccountCoolingDown(first.getAccounts()[0]!, 500, 'auth-failure')
    second.markAccountCoolingDown(second.getAccounts()[0]!, 500, 'auth-failure')

    expect(first.getAccounts()[0]?.coolingDownUntil).toBe(1_500)
    expect(second.getAccounts()[0]?.coolingDownUntil).toBe(9_500)
  })
})

describe('managedProjectId projection', () => {
  it('getAccountsForQuotaCheck falls back to record managedProjectId when parts lack it', () => {
    const stored: AccountStorageV4 = {
      version: 4,
      accounts: [
        {
          email: 'test@example.com',
          refreshToken: 'bare-refresh-token',
          projectId: 'my-project',
          managedProjectId: 'my-managed-project',
          addedAt: 1_000,
          lastUsed: 2_000,
        },
      ],
      activeIndex: 0,
    }
    const manager = new AccountManager(undefined, stored, {
      store: createStore(stored).store,
      now: () => 1_000,
    })
    // Simulate a bare-token rotation that strips managedProjectId from
    // parts — the record-level field is the only remaining source.
    const allAccounts = manager.getAccounts()
    allAccounts[0]!.parts.managedProjectId = undefined

    const accounts = manager.getAccountsForQuotaCheck()
    expect(accounts).toHaveLength(1)
    expect(accounts[0]!.projectId).toBe('my-project')
    expect(accounts[0]!.managedProjectId).toBe('my-managed-project')
  })

  it('save→reload round-trip preserves managedProjectId from the record', async () => {
    const { store, state } = createStore(null)
    const stored: AccountStorageV4 = {
      version: 4,
      accounts: [
        {
          email: 'test@example.com',
          refreshToken: 'bare-refresh-token',
          projectId: 'my-project',
          managedProjectId: 'my-managed-project',
          addedAt: 1_000,
          lastUsed: 2_000,
        },
      ],
      activeIndex: 0,
    }
    const manager = new AccountManager(undefined, stored, {
      store,
      now: () => 1_000,
    })
    // Trigger a save — dispose clears the debounce and forces it immediately.
    manager.requestSaveToDisk()
    await manager.dispose()
    const saved = state()
    expect(saved?.accounts[0]?.managedProjectId).toBe('my-managed-project')

    // Reload and verify getAccountsForQuotaCheck still returns it.
    const manager2 = new AccountManager(undefined, saved, {
      store,
      now: () => 1_000,
    })
    const accounts = manager2.getAccountsForQuotaCheck()
    expect(accounts[0]!.managedProjectId).toBe('my-managed-project')
  })
})

// ---------------------------------------------------------------------------
// Repository-backed manager
//
// These check which attributed repository operation each manager change
// becomes. The repository below only records calls; the repository's own
// behaviour on the real store is covered by account-repository.test.ts.
// ---------------------------------------------------------------------------

type RecordedCall = { method: string; args: readonly unknown[] }

function recordingRepository(rows: AccountRow[], routing?: RoutingSettings) {
  const calls: RecordedCall[] = []
  const metadataWrites: Array<{ ref: RowRef; mutator: MetadataMutator }> = []
  const fingerprintWrites: Array<{
    ref: RowRef
    observation: FingerprintObservation
  }> = []
  let flushReport: AccountFlushReport = { completed: 0, failures: [] }
  let refreshOutcome: AccountRefreshOutcome | undefined
  let currentRows = rows
  const notUsed = (method: string) => async (): Promise<never> => {
    throw new Error(`the manager does not call ${method} in these tests`)
  }
  const repository: AccountRepository = {
    read: async () => ({
      status: 'ready',
      rows: currentRows,
      ...(routing !== undefined ? { routing } : {}),
    }),
    settled: async () => {},
    login: notUsed('login'),
    replaceCredential: notUsed('replaceCredential'),
    refresh: async (ref, options) => {
      calls.push({ method: 'refresh', args: [ref, options] })
      if (refreshOutcome === undefined)
        throw new Error('no refresh outcome set')
      return refreshOutcome
    },
    recordIdentity: notUsed('recordIdentity'),
    setEnabled: async (ref, input) => {
      calls.push({ method: 'setEnabled', args: [ref, input] })
      return { ref }
    },
    recordAccessVerdict: async (ref, verdict) => {
      calls.push({ method: 'recordAccessVerdict', args: [ref, verdict] })
      return { ref }
    },
    updateMetadata: async (ref, mutator) => {
      calls.push({ method: 'updateMetadata', args: [ref] })
      metadataWrites.push({ ref, mutator })
      return { ref, outcome: 'updated' }
    },
    recordProject: async (ref, observation) => {
      calls.push({ method: 'recordProject', args: [ref, observation] })
      return { ref, outcome: 'updated' }
    },
    recordFingerprint: async (ref, observation) => {
      calls.push({ method: 'recordFingerprint', args: [ref] })
      fingerprintWrites.push({ ref, observation })
      return { ref, outcome: 'updated' }
    },
    recordTier: notUsed('recordTier'),
    recordCooldown: notUsed('recordCooldown'),
    recordRateLimits: notUsed('recordRateLimits'),
    recordSwitch: notUsed('recordSwitch'),
    recordUsage: async (ref, observation) => {
      calls.push({ method: 'recordUsage', args: [ref, observation] })
      return {
        ref,
        lastUsed: observation.at,
        dailyRequestCounts: { date: '2026-10-07', claude: 0, gemini: 0 },
      }
    },
    recordQuota: async (ref, observation) => {
      calls.push({ method: 'recordQuota', args: [ref, observation] })
    },
    selectAccount: async (target, row) => {
      calls.push({ method: 'selectAccount', args: [target, row] })
    },
    reorder: notUsed('reorder'),
    remove: async (ref) => {
      calls.push({ method: 'remove', args: [ref] })
    },
    clear: notUsed('clear'),
    replacePool: notUsed('replacePool'),
    flush: async () => {
      calls.push({ method: 'flush', args: [] })
      return flushReport
    },
    dispose: async () => {
      calls.push({ method: 'dispose', args: [] })
      return flushReport
    },
  }
  return {
    repository,
    metadataWrites,
    fingerprintWrites,
    calls: (method?: string) =>
      method === undefined
        ? calls
        : calls.filter((call) => call.method === method),
    setFlushReport: (report: AccountFlushReport) => {
      flushReport = report
    },
    setRefreshOutcome: (outcome: AccountRefreshOutcome) => {
      refreshOutcome = outcome
    },
    setRows: (next: AccountRow[]) => {
      currentRows = next
    },
  }
}

const testFingerprint = {
  deviceId: 'device-1',
  sessionToken: 'session-1',
  userAgent: 'antigravity-cli/test',
  apiClient: 'antigravity-cli',
  clientMetadata: { ideType: 'IDE', platform: 'darwin', pluginType: 'GEMINI' },
  createdAt: 1,
}

/** A routable repository row (bound, usable, metadata shown) unless overridden. */
function repositoryRow(
  ref: RowRef,
  index: number,
  overrides: Partial<AccountRow> = {},
): AccountRow {
  return {
    ref,
    index,
    enabled: true,
    credential: { refreshToken: `tok-${ref.id}` },
    usable: true,
    stamp: 'bound',
    metadata: {
      status: 'present',
      metadata: {
        addedAt: 10,
        lastUsed: 20,
        projectId: `proj-${ref.id}`,
        fingerprint: testFingerprint,
      },
    },
    quota: { status: 'absent' },
    ...overrides,
  }
}

const refA: RowRef = { id: 'a', credentialEpoch: 2, identity: 'acct-a' }
const refB: RowRef = { id: 'b', credentialEpoch: 1 }
const refC: RowRef = { id: 'c', credentialEpoch: 1 }
const refD: RowRef = { id: 'd', credentialEpoch: 3 }
const refE: RowRef = { id: 'e', credentialEpoch: 1 }

/**
 * Row `a` has a usable bound credential and provider metadata; `b` has
 * provider metadata the store refuses to expose; `c` has an incomplete
 * credential write; `e` has no provider metadata. Row `d` has initialized
 * metadata but no device fingerprint, and is the stored Gemini selection.
 */
function repositoryFixture() {
  const recording = recordingRepository(
    [
      repositoryRow(refA, 0),
      repositoryRow(refB, 1, {
        metadata: { status: 'dropped', reason: 'uncovered' },
      }),
      repositoryRow(refC, 2, { torn: true }),
      repositoryRow(refD, 3, {
        metadata: {
          status: 'present',
          metadata: { addedAt: 10, lastUsed: 20 },
        },
      }),
      repositoryRow(refE, 4, { metadata: { status: 'absent' } }),
    ],
    {
      schemaVersion: 1,
      activeIndex: 0,
      activeRowByFamily: { gemini: refD },
    },
  )
  const diagnostics: Array<{
    message: string
    fields?: Record<string, unknown>
  }> = []
  return {
    ...recording,
    diagnostics,
    load: async () =>
      AccountManager.fromRepository(await recording.repository.read(), {
        repository: recording.repository,
        now: () => Date.UTC(2026, 9, 7, 12),
        onDiagnostic: (message, fields) =>
          diagnostics.push({ message, fields }),
      }),
  }
}

describe('repository-backed AccountManager', () => {
  async function disposalFixture(failuresBeforeSave: number) {
    const fixture = repositoryFixture()
    const contention: AccountRepositoryFailure = {
      operation: 'updateMetadata',
      kind: 'lock-contention',
      retryable: true,
      ambiguous: false,
      rowId: refA.id,
      message: 'metadata lock busy',
    }
    let writes = 0
    let applied: ProviderMetadata | undefined
    fixture.repository.updateMetadata = async (ref, mutate) => {
      if (++writes <= failuresBeforeSave) {
        fixture.setFlushReport({ completed: 0, failures: [contention] })
        throw new AccountRepositoryError(contention)
      }
      const result = await mutate(
        { addedAt: 10, lastUsed: 20 },
        repositoryRow(ref, 0),
      )
      if (result.kind !== 'set') throw new Error('expected a metadata update')
      applied = result.metadata
      fixture.setFlushReport({ completed: 1, failures: [] })
      return { ref, outcome: 'updated' }
    }

    const manager = await fixture.load()
    const [account] = manager.getAccounts()
    if (!account) throw new Error('missing account')
    manager.markRateLimited(account, 60_000, 'claude')
    return {
      manager,
      repository: fixture.repository,
      contention,
      applied: () => applied,
      writes: () => writes,
    }
  }

  it('saves a queued rate-limit reset when disposal contention clears', async () => {
    const fixture = await disposalFixture(1)
    await fixture.manager.dispose()
    expect(fixture.applied()?.rateLimitResetTimes?.claude).toBe(
      Date.UTC(2026, 9, 7, 12, 1),
    )
    expect(fixture.writes()).toBe(2)
  })

  it('shutdown does not report success after a refused selection write', async () => {
    const fixture = repositoryFixture()
    const manager = await fixture.load()
    const [account] = manager.getAccounts()
    if (!account) throw new Error('missing account')
    const contention: AccountRepositoryFailure = {
      operation: 'selectAccount',
      kind: 'lock-contention',
      retryable: true,
      ambiguous: false,
      rowId: refA.id,
      message: 'selection lock busy',
    }
    const attempts: Parameters<AccountRepository['selectAccount']>[] = []
    let storedSelection: RowRef | null = refD
    fixture.repository.selectAccount = async (family, ref) => {
      attempts.push([family, ref])
      if (attempts.length === 1) {
        fixture.setFlushReport({ completed: 0, failures: [contention] })
        throw new AccountRepositoryError(contention)
      }
      storedSelection = ref
      fixture.setFlushReport({ completed: 1, failures: [] })
    }

    manager.markSwitched(account, 'rate-limit', 'gemini')
    await manager.dispose()
    expect(attempts).toEqual([
      ['gemini', refA],
      ['gemini', refA],
    ])
    expect(storedSelection).toEqual(refA)
  })

  it('reports an unsaved row when disposal contention lasts past its bound', async () => {
    const settleWrites = async () => {
      // Let the mock repository and the manager's promise continuations run
      // between fake timer ticks, without waiting on another faked timer.
      for (let turn = 0; turn < 10; turn++) await Promise.resolve()
    }
    jest.useFakeTimers()
    try {
      const fixture = await disposalFixture(Infinity)
      let outcome: unknown
      const settled = fixture.manager.dispose().then(
        () => {
          outcome = 'saved'
        },
        (error: unknown) => {
          outcome = error
        },
      )
      for (
        let elapsed = 0;
        elapsed < 2_000 && outcome === undefined;
        elapsed += 25
      ) {
        await settleWrites()
        jest.advanceTimersByTime(25)
      }
      await settleWrites()

      expect(outcome).toBeInstanceOf(AccountManagerPersistError)
      expect(outcome).toMatchObject({
        failure: fixture.contention,
        report: { completed: 0, failures: [fixture.contention] },
      })
      expect(fixture.writes()).toBeGreaterThan(1)
      expect(fixture.applied()).toBeUndefined()
      expect(jest.getTimerCount()).toBe(0)
      await settled
    } finally {
      jest.useRealTimers()
    }
  })

  it('does not hang on an in-flight repository flush during disposal', async () => {
    jest.useFakeTimers()
    const drain = Promise.withResolvers<AccountFlushReport>()
    try {
      const fixture = await disposalFixture(0)
      const entered = Promise.withResolvers<void>()
      fixture.repository.flush = () => {
        entered.resolve()
        return drain.promise
      }
      const disposed = fixture.manager
        .dispose()
        .catch((error: unknown) => error)
      await entered.promise
      jest.advanceTimersByTime(2_000)

      const outcome = await disposed
      expect(outcome).toBeInstanceOf(AccountManagerPersistError)
      expect(outcome).toMatchObject({
        failure: { operation: 'flush', ambiguous: true },
      })
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      drain.resolve({ completed: 1, failures: [] })
      jest.useRealTimers()
    }
  })

  it('needs exactly one of a pool-file store and a repository', () => {
    const { repository } = recordingRepository([])
    expect(() => new AccountManager(undefined, null, {})).toThrow('exactly one')
    expect(
      () =>
        new AccountManager(undefined, null, {
          repository,
          store: createStore().store,
        }),
    ).toThrow('exactly one')
  })

  it('loads routable rows with their refs and follows the stored selection refs', async () => {
    const fixture = repositoryFixture()
    const manager = await fixture.load()
    const accounts = manager.getAccounts()
    expect(accounts.map((account) => account.ref)).toEqual([refA, refD])
    expect(accounts[0]?.projectId).toBe('proj-a')
    expect(accounts[0]?.parts.refreshToken).toBe('tok-a')
    expect(manager.getCurrentAccountForFamily('gemini')?.ref).toEqual(refD)
    expect(manager.getCurrentAccountForFamily('claude')?.ref).toEqual(refA)
    expect(
      fixture.diagnostics
        .filter((d) => d.message.startsWith('Skipped'))
        .map((d) => d.fields?.rowId),
    ).toEqual(['b', 'c', 'e'])
    // A generated fingerprint (the row had none) and one brought to the
    // runtime user agent are recorded, as the pool-file loader saved them.
    const fingerprints = fixture.fingerprintWrites
    expect(fingerprints.map((write) => write.ref)).toEqual([refD, refA])
    const updated = fingerprints[1]?.observation
    expect(updated?.fingerprint.userAgent).toBe(
      accounts[0]?.fingerprint?.userAgent ?? 'missing',
    )
    expect(updated?.fingerprint.userAgent).not.toBe(testFingerprint.userAgent)
  })

  it('records every request as its own increment, never coalesced', async () => {
    const fixture = repositoryFixture()
    const manager = await fixture.load()
    manager.recordRequest(0, 'claude')
    manager.recordRequest(0, 'claude')
    manager.recordRequest(1, 'gemini')
    await manager.flushSaveToDisk()
    expect(fixture.calls('recordUsage').map((call) => call.args)).toEqual([
      [refA, { family: 'claude', at: Date.UTC(2026, 9, 7, 12) }],
      [refA, { family: 'claude', at: Date.UTC(2026, 9, 7, 12) }],
      [refD, { family: 'gemini', at: Date.UTC(2026, 9, 7, 12) }],
    ])
    await manager.dispose()
  })

  it('adopts only one ready same-lineage row with authoritative token and context, preserving usage and pending evidence', async () => {
    const now = Date.UTC(2026, 9, 7, 12)
    const original = repositoryRow(refA, 0, {
      credential: {
        refreshToken: 'refresh-A',
        accessToken: 'token-A',
        expiresAt: now + 9_000,
      },
    })
    const fixture = recordingRepository([original, repositoryRow(refB, 1)])
    const manager = AccountManager.fromRepository(
      await fixture.repository.read(),
      {
        repository: fixture.repository,
        now: () => now,
      },
    )
    const [account, other] = manager.getAccounts()
    if (!account || !other) throw new Error('missing accounts')
    manager.recordRequest(0, 'gemini')
    manager.markRateLimited(account, 5_000, 'claude')
    manager.markAccountCoolingDown(account, 4_000, 'network-error')
    const fresh = repositoryRow(refA, 7, {
      credential: {
        refreshToken: 'refresh-B',
        accessToken: 'token-B',
        expiresAt: now + 8_000,
      },
      metadata: {
        status: 'present',
        metadata: {
          addedAt: 10,
          lastUsed: 20,
          projectId: 'project-B',
          fingerprint: testFingerprint,
          dailyRequestCounts: { date: '2026-10-07', claude: 0, gemini: 0 },
        },
      },
    })
    const writes = fixture.metadataWrites.length
    expect(manager.adoptCurrentRow(account, fresh)).toBe(true)
    expect(manager.getAccounts()).toEqual([account, other])
    expect(account).toMatchObject({
      index: 0,
      ref: refA,
      access: 'token-B',
      expires: now + 8_000,
      parts: { refreshToken: 'refresh-B', projectId: 'project-B' },
      coolingDownUntil: now + 4_000,
      rateLimitResetTimes: { claude: now + 5_000 },
      dailyRequestCounts: { gemini: 1 },
    })
    expect(fixture.metadataWrites).toHaveLength(writes)
    expect(
      manager.adoptCurrentRow(account, {
        ...fresh,
        ref: { ...refA, identity: 'other' },
      }),
    ).toBe(false)
    expect(
      manager.adoptCurrentRow(account, {
        ...fresh,
        metadata: { status: 'absent' },
      }),
    ).toBe(false)
    expect(
      manager.adoptCurrentRow(account, {
        ...fresh,
        metadata: { status: 'dropped', reason: 'invalid' },
      }),
    ).toBe(false)
    expect(manager.adoptCurrentRow(account, { ...fresh, usable: false })).toBe(
      false,
    )
    expect(manager.adoptCurrentRow(account, { ...fresh, enabled: false })).toBe(
      false,
    )
    expect(account.access).toBe('token-B')
    await manager.dispose()
  })

  it('coalesces absolute state into one attributed write per row', async () => {
    const fixture = repositoryFixture()
    const manager = await fixture.load()
    const now = Date.UTC(2026, 9, 7, 12)
    const account = manager.getAccounts()[0]
    if (account === undefined) throw new Error('no account')
    manager.markRateLimited(account, 1_000, 'claude')
    manager.markRateLimited(account, 5_000, 'claude')
    manager.markRateLimited(account, 2_000, 'gemini')
    manager.markAccountCoolingDown(account, 3_000, 'network-error')
    manager.markSwitched(account, 'rate-limit', 'gemini')
    await manager.flushSaveToDisk()

    const writes = fixture.metadataWrites
    expect(writes).toHaveLength(1)
    expect(writes[0]?.ref).toEqual(refA)
    const mutator = writes[0]?.mutator
    if (mutator === undefined) throw new Error('no metadata write')
    const stored: ProviderMetadata = {
      addedAt: 10,
      lastUsed: 20,
      rateLimitResetTimes: { claude: now + 4_000, other: 1 },
      rateLimitWrittenAt: { claude: now - 1_000 },
      label: 'kept',
    }
    const update = await mutator(stored, repositoryRow(refA, 0))
    expect(update).toEqual({
      kind: 'set',
      metadata: {
        addedAt: 10,
        lastUsed: 20,
        label: 'kept',
        // The newer, longer observation replaces its reset and stamp together.
        rateLimitResetTimes: {
          claude: now + 5_000,
          other: 1,
          gemini: now + 2_000,
        },
        rateLimitWrittenAt: { claude: now, gemini: now },
        rateLimitCause: { claude: 'rate', gemini: 'rate' },
        coolingDownUntil: now + 3_000,
        cooldownReason: 'network-error',
        lastSwitchReason: 'rate-limit',
      },
    })
    expect(fixture.calls('selectAccount').map((call) => call.args)).toEqual([
      ['gemini', refA],
    ])
    // Nothing went through a pool-file snapshot.
    expect(fixture.calls('flush').length).toBeGreaterThan(0)
  })

  it('removes by ref and drops writes still queued for the removed account', async () => {
    const fixture = repositoryFixture()
    const manager = await fixture.load()
    const account = manager.getAccounts()[0]
    if (account === undefined) throw new Error('no account')
    manager.markRateLimited(account, 1_000, 'claude')
    expect(manager.removeAccount(account)).toBe(true)
    await manager.saveToDiskReplace()
    expect(fixture.calls('remove').map((call) => call.args)).toEqual([[refA]])
    expect(fixture.calls('updateMetadata')).toHaveLength(0)
  })

  it('records access verdicts as one transition instead of a separate disable', async () => {
    const fixture = repositoryFixture()
    const manager = await fixture.load()
    manager.markAccountIneligible(0, 'blocked')
    manager.clearAccountAccessBlocks(0, true)
    await manager.flushSaveToDisk()
    expect(fixture.calls('setEnabled')).toHaveLength(0)
    expect(
      fixture.calls('recordAccessVerdict').map((call) => call.args),
    ).toEqual([
      [
        refA,
        {
          kind: 'ineligible',
          observedAt: Date.UTC(2026, 9, 7, 12),
          reason: 'blocked',
        },
      ],
      [
        refA,
        { kind: 'cleared', observedAt: Date.UTC(2026, 9, 7, 12), enable: true },
      ],
    ])
    expect(manager.getAccounts()[0]?.enabled).toBe(true)
    manager.setAccountEnabled(0, false)
    await manager.flushSaveToDisk()
    expect(fixture.calls('setEnabled').map((call) => call.args)).toEqual([
      [refA, { enabled: false, actor: 'user' }],
    ])
  })

  it('fails a flush on a write failure but tolerates refusals of stale credentials', async () => {
    const fixture = repositoryFixture()
    const manager = await fixture.load()
    const stale = {
      operation: 'recordUsage' as const,
      kind: 'attribution' as const,
      retryable: true,
      ambiguous: false,
      rowId: 'a',
      message: 'stale',
    }
    fixture.setFlushReport({ completed: 0, failures: [stale] })
    await manager.flushSaveToDisk()
    const broken = {
      ...stale,
      kind: 'load-error' as const,
      message: 'state file unreadable',
    }
    fixture.setFlushReport({ completed: 0, failures: [stale, broken] })
    const error = await manager.flushSaveToDisk().then(
      () => undefined,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(AccountManagerPersistError)
    expect(
      error instanceof AccountManagerPersistError && error.failure,
    ).toEqual(broken)
    expect(
      error instanceof AccountManagerPersistError && error.report.failures,
    ).toEqual([stale, broken])
    await expect(manager.dispose()).rejects.toBeInstanceOf(
      AccountManagerPersistError,
    )
  })

  it('takes a refreshed credential only from the repository', async () => {
    const fixture = repositoryFixture()
    const manager = await fixture.load()
    const account = manager.getAccounts()[0]
    if (account === undefined) throw new Error('no account')
    const learnt: RowRef = { ...refA }
    fixture.setRefreshOutcome({
      status: 'rotated',
      ref: learnt,
      accessToken: 'access-new',
      expiresAt: 99,
    })
    fixture.setRows([
      repositoryRow(learnt, 0, {
        credential: { refreshToken: 'tok-a-next', accessToken: 'access-new' },
      }),
    ])
    const outcome = await manager.refreshAccount(account)
    expect(outcome.status).toBe('rotated')
    expect(fixture.calls('refresh')[0]?.args[0]).toEqual(refA)
    expect(account.access).toBe('access-new')
    expect(account.expires).toBe(99)
    expect(account.parts.refreshToken).toBe('tok-a-next')

    fixture.setRefreshOutcome({
      status: 'identity-contradicted',
      ref: learnt,
      expectedIdentity: 'acct-a',
      returnedIdentity: 'acct-z',
    })
    await manager.refreshAccount(account)
    expect(account.enabled).toBe(false)
    expect(account.access).toBeUndefined()
  })
})

describe('reloading a repository-backed AccountManager', () => {
  const now = Date.UTC(2026, 9, 7, 12)
  const refA: RowRef = { id: 'a', credentialEpoch: 1, identity: 'acct-a' }
  const refB: RowRef = { id: 'b', credentialEpoch: 1, identity: 'acct-b' }
  const refC: RowRef = { id: 'c', credentialEpoch: 1 }
  const session = { id: 'session-1' }

  /** A manager over rows a, b, c, with its own trackers. */
  async function loaded() {
    const recording = recordingRepository([
      repositoryRow(refA, 0),
      repositoryRow(refB, 1),
      repositoryRow(refC, 2),
    ])
    const diagnostics: string[] = []
    const manager = AccountManager.fromRepository(
      await recording.repository.read(),
      {
        repository: recording.repository,
        now: () => now,
        onDiagnostic: (message) => diagnostics.push(message),
      },
    )
    const [a, b, c] = manager.getAccounts()
    if (a === undefined || b === undefined || c === undefined) {
      throw new Error('three accounts expected')
    }
    return { recording, manager, diagnostics, a, b, c }
  }

  function rows(
    ...entries: Array<[RowRef, Partial<AccountRow>?]>
  ): AccountRepositoryRead {
    return {
      status: 'ready',
      rows: entries.map(([ref, overrides], index) =>
        repositoryRow(ref, index, overrides),
      ),
    }
  }

  it('keeps the same accounts, their pins, selection and health across a reorder', async () => {
    const { manager, a, b, c } = await loaded()
    const bRef = b.ref
    manager.markSwitched(b, 'rotation', 'claude', session)
    manager.markTouchedForQuota(b, 'claude')
    manager.healthTracker.recordFailure(b.index)
    const bScore = manager.healthTracker.getScore(b.index)
    const untouched = manager.healthTracker.getScore(a.index)
    expect(bScore).not.toBe(untouched)

    manager.reloadFromRepository(rows([refC], [refA], [refB]))

    expect(manager.getAccounts()).toEqual([c, a, b])
    expect(manager.getAccounts()[2]).toBe(b)
    expect(b.index).toBe(2)
    expect(b.ref).toBe(bRef)
    expect(manager.getCurrentAccountForFamily('claude', session)).toBe(b)
    expect(manager.getCurrentAccountForFamily('claude')).toBe(b)
    expect(b.touchedForQuota.claude).toBe(now)
    expect(manager.healthTracker.getScore(2)).toBe(bScore)
    expect(manager.healthTracker.getScore(1)).toBe(untouched)
  })

  it('refreshes unchanged accounts from the read, keeping newer evidence held here', async () => {
    const { manager, a } = await loaded()
    // This manager holds a tier captured after the one the read will show.
    manager.applyUpdatedAccount(0, {
      capturedTierId: 'local-tier',
      capturedTierAt: 300,
    })
    manager.reloadFromRepository(
      rows(
        [
          refA,
          {
            metadata: {
              status: 'present',
              metadata: {
                addedAt: 10,
                lastUsed: 20,
                email: 'renamed@example.test',
                capturedTierId: 'stored-tier',
                capturedTierAt: 200,
                fingerprint: testFingerprint,
              },
            },
            quota: {
              status: 'present',
              quota: {
                schemaVersion: 1,
                cachedQuota: {
                  gemini: { modelCount: 1, remainingFraction: 0.25 },
                },
                cachedQuotaUpdatedAt: 500,
              },
            },
          },
        ],
        [refB],
        [refC],
      ),
    )
    expect(manager.getAccounts()[0]).toBe(a)
    expect(a.email).toBe('renamed@example.test')
    expect(a.capturedTierId).toBe('local-tier')
    expect(a.cachedQuotaUpdatedAt).toBe(500)
    expect(a.cachedQuota?.gemini?.remainingFraction).toBe(0.25)
  })

  it('drops replaced and removed accounts with their pins and queued writes', async () => {
    const { recording, manager, b, c } = await loaded()
    manager.markSwitched(b, 'rotation', 'claude', session)
    manager.markRateLimited(c, 1_000, 'claude')
    const replacedB: RowRef = { ...refB, credentialEpoch: 2 }

    manager.reloadFromRepository(rows([refA], [replacedB]))

    const accounts = manager.getAccounts()
    expect(accounts.map((account) => account.ref)).toEqual([refA, replacedB])
    expect(accounts[1]).not.toBe(b)
    // The old object keeps the ref its writes were decided for.
    expect(b.ref).toEqual(refB)
    expect(manager.getCurrentAccountForFamily('claude', session)).toBeNull()
    await manager.flushSaveToDisk()
    expect(
      recording.metadataWrites.filter((write) => write.ref.id === 'c'),
    ).toEqual([])
  })

  it('sends no write about an account that left at a reload', async () => {
    const { recording, manager, diagnostics, b } = await loaded()
    manager.reloadFromRepository(
      rows([refA], [{ ...refB, credentialEpoch: 2 }], [refC]),
    )
    // Calls made before this point include the load's own writes.
    const callsBefore = recording.calls().length
    manager.markRateLimited(b, 1_000, 'claude')
    manager.markAccountCoolingDown(b, 1_000, 'network-error')
    manager.markSwitched(b, 'rate-limit', 'gemini')
    expect(manager.removeAccount(b)).toBe(false)
    await manager.flushSaveToDisk()
    const aboutOldB = recording
      .calls()
      .slice(callsBefore)
      .filter(
        (call) =>
          call.args[0] !== null &&
          typeof call.args[0] === 'object' &&
          'credentialEpoch' in call.args[0] &&
          call.args[0].credentialEpoch === 1 &&
          'id' in call.args[0] &&
          call.args[0].id === 'b',
      )
    expect(aboutOldB).toEqual([])
    expect(
      recording.metadataWrites.filter((write) => write.ref.id === 'b'),
    ).toEqual([])
    expect(
      diagnostics.filter((message) => message.includes('ignored')),
    ).toHaveLength(3)
  })

  it('admits a new or replaced credential as a new account writing under its own ref', async () => {
    const { recording, manager } = await loaded()
    const replacedB: RowRef = { ...refB, credentialEpoch: 2 }
    const refD: RowRef = { id: 'd', credentialEpoch: 1, identity: 'acct-d' }
    manager.reloadFromRepository(rows([refA], [replacedB], [refC], [refD]))
    const newB = manager.getAccounts()[1]
    if (newB === undefined) throw new Error('no account at 1')
    manager.markRateLimited(newB, 1_000, 'claude')
    manager.recordRequest(3, 'gemini')
    await manager.flushSaveToDisk()
    expect(recording.metadataWrites.map((write) => write.ref)).toEqual([
      replacedB,
    ])
    expect(recording.calls('recordUsage').map((call) => call.args[0])).toEqual([
      refD,
    ])
    // Their fingerprints are recorded under their own refs, as at load.
    expect(
      recording.fingerprintWrites.slice(-2).map((write) => write.ref),
    ).toEqual([replacedB, refD])
  })

  it('runs the trackers it creates on its own clock', async () => {
    const { manager } = await loaded()
    manager.healthTracker.recordFailure(0)
    manager.tokenTracker.consume(0, 7)
    const score = manager.healthTracker.getScore(0)
    const tokens = manager.tokenTracker.getTokens(0)
    // Real time passes while the injected clock stands still; neither tracker
    // may recover on the wall clock.
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(manager.healthTracker.getScore(0)).toBe(score)
    expect(manager.tokenTracker.getTokens(0)).toBe(tokens)
  })

  it("reindexes only its own trackers, never another manager's", async () => {
    const first = await loaded()
    const now2 = () => now
    const secondHealth = new HealthScoreTracker({}, now2)
    const secondTokens = new TokenBucketTracker({}, now2)
    const otherRecording = recordingRepository([
      repositoryRow({ id: 'x', credentialEpoch: 1 }, 0),
      repositoryRow({ id: 'y', credentialEpoch: 1 }, 1),
    ])
    const second = AccountManager.fromRepository(
      await otherRecording.repository.read(),
      {
        repository: otherRecording.repository,
        now: () => now,
        healthTracker: secondHealth,
        tokenTracker: secondTokens,
      },
    )
    // Both managers hold state at the same indexes.
    first.manager.healthTracker.recordFailure(0)
    first.manager.tokenTracker.consume(0, 7)
    second.healthTracker.recordFailure(0)
    second.healthTracker.recordFailure(0)
    second.tokenTracker.consume(0, 3)
    const secondPinned = second.getAccounts()[0]
    if (secondPinned === undefined) throw new Error('no account x')
    second.markSwitched(secondPinned, 'rotation', 'gemini', session)
    const secondScore = second.healthTracker.getScore(0)
    const secondTokensLeft = second.tokenTracker.getTokens(0)
    const firstScore = first.manager.healthTracker.getScore(0)
    const firstTokensLeft = first.manager.tokenTracker.getTokens(0)

    // Reordering the first manager moves its account 0 (a) to 1.
    first.manager.reloadFromRepository(rows([refC], [refA], [refB]))

    expect(first.manager.healthTracker.getScore(1)).toBe(firstScore)
    expect(first.manager.tokenTracker.getTokens(1)).toBe(firstTokensLeft)
    expect(second.healthTracker.getScore(0)).toBe(secondScore)
    expect(second.healthTracker.getConsecutiveFailures(0)).toBe(2)
    expect(second.tokenTracker.getTokens(0)).toBe(secondTokensLeft)
    expect(second.getCurrentAccountForFamily('gemini', session)).toBe(
      secondPinned,
    )
    // The second manager selects with the trackers it was given.
    expect(second.healthTracker).toBe(secondHealth)
    expect(second.tokenTracker).toBe(secondTokens)
    expect(first.manager.healthTracker).not.toBe(secondHealth)
  })

  it('refreshes from the repository one call at a time, in call order', async () => {
    const { recording, manager } = await loaded()
    const older = rows([refA], [refB], [refC])
    const newer = rows([refC], [refB])
    // The first read is held until after the second call starts, so an
    // unordered refresh would apply the older read last.
    let releaseOlder: () => void = () => {}
    const olderReady = new Promise<void>((resolve) => {
      releaseOlder = resolve
    })
    const reads: Array<() => Promise<AccountRepositoryRead>> = [
      async () => {
        await olderReady
        return older
      },
      async () => newer,
    ]
    recording.repository.read = () => {
      const next = reads.shift()
      if (next === undefined) throw new Error('unexpected read')
      return next()
    }
    const first = manager.refreshFromRepository()
    const second = manager.refreshFromRepository()
    releaseOlder()
    await Promise.all([first, second])
    expect(manager.getAccounts().map((account) => account.ref)).toEqual([
      refC,
      refB,
    ])
    expect(reads).toEqual([])
  })

  it('selects with its own health tracker', async () => {
    const recording = recordingRepository([
      repositoryRow(refA, 0),
      repositoryRow(refB, 1),
    ])
    const healthTracker = new HealthScoreTracker(
      { failurePenalty: -60 },
      () => now,
    )
    const manager = AccountManager.fromRepository(
      await recording.repository.read(),
      { repository: recording.repository, now: () => now, healthTracker },
    )
    // The selected account (a, at index 0) is unhealthy only in this
    // manager's tracker, so hybrid selection moves to b.
    healthTracker.recordFailure(0)
    const selected = manager.getCurrentOrNextForFamily('claude', null, 'hybrid')
    expect(selected?.ref).toEqual(refB)
  })

  it('refuses a read that is not ready and keeps its accounts', async () => {
    const { manager, a, b, c } = await loaded()
    expect(() =>
      manager.reloadFromRepository({ status: 'pending-migration' }),
    ).toThrow('not ready')
    expect(manager.getAccounts()).toEqual([a, b, c])
  })
})

describe('quota check targets', () => {
  const now = Date.UTC(2026, 9, 7, 12)
  const refA: RowRef = { id: 'a', credentialEpoch: 2, identity: 'acct-a' }
  const refB: RowRef = { id: 'b', credentialEpoch: 1 }

  async function managerOver(rows: AccountRow[]) {
    const recording = recordingRepository(rows)
    return AccountManager.fromRepository(await recording.repository.read(), {
      repository: recording.repository,
      now: () => now,
    })
  }

  it('gives each target the exact ref of its own row, even when two rows share a token', async () => {
    const manager = await managerOver([
      repositoryRow(refA, 0, { credential: { refreshToken: 'tok-shared' } }),
      repositoryRow(refB, 1, { credential: { refreshToken: 'tok-shared' } }),
    ])
    const targets = manager.getAccountsForQuotaCheck()
    expect(targets.map((target) => target.refreshToken)).toEqual([
      'tok-shared',
      'tok-shared',
    ])
    expect(targets.map((target) => target.rowRef)).toEqual([refA, refB])
  })

  it('keeps a target on the ref it was taken under after its credential is replaced', async () => {
    const manager = await managerOver([
      repositoryRow(refA, 0),
      repositoryRow(refB, 1),
    ])
    const [, before] = manager.getAccountsForQuotaCheck()
    const replacedB: RowRef = { ...refB, credentialEpoch: 2 }
    manager.reloadFromRepository({
      status: 'ready',
      rows: [repositoryRow(refA, 0), repositoryRow(replacedB, 1)],
    })
    const [, after] = manager.getAccountsForQuotaCheck()
    // The earlier target still names the old credential, so a reading for it
    // is fenced on epoch 1 and cannot land on the replacement.
    expect(before?.rowRef).toEqual(refB)
    expect(after?.rowRef).toEqual(replacedB)
  })

  it('leaves out a repository account without a ref, and gives pool-file targets none', async () => {
    const manager = await managerOver([
      repositoryRow(refA, 0),
      repositoryRow(refB, 1),
    ])
    const unbound = manager.getAccounts()[1]
    if (unbound === undefined) throw new Error('no account b')
    delete unbound.ref
    const targets = manager.getAccountsForQuotaCheck()
    expect(targets).toHaveLength(1)
    expect(targets[0]?.rowRef).toEqual(refA)

    const legacy = new AccountManager(undefined, stored, {
      store: createStore(stored).store,
    })
    const legacyTargets = legacy.getAccountsForQuotaCheck()
    expect(legacyTargets).toHaveLength(2)
    expect(legacyTargets.every((target) => !('rowRef' in target))).toBe(true)
  })
})

describe('repository writes oracle', () => {
  const start = Date.UTC(2026, 9, 7, 12)
  const model = 'gemini-2.5-pro'
  const refA: RowRef = { id: 'a', credentialEpoch: 1, identity: 'acct-a' }
  const refB: RowRef = { id: 'b', credentialEpoch: 1, identity: 'acct-b' }
  const refC: RowRef = { id: 'c', credentialEpoch: 1 }

  /**
   * Drives every persisted transition of a repository-backed manager, then
   * returns the repository calls in order, each coalesced metadata write
   * applied to the same stored metadata, and the diagnostics.
   */
  async function runRepositoryOracle(): Promise<Record<string, unknown>> {
    let clock = start
    const now = () => clock
    const recording = recordingRepository([
      repositoryRow(refA, 0),
      repositoryRow(refB, 1),
      repositoryRow(refC, 2),
    ])
    const diagnostics: string[] = []
    const manager = AccountManager.fromRepository(
      await recording.repository.read(),
      {
        repository: recording.repository,
        now,
        random: () => 0.5,
        onDiagnostic: (message) => diagnostics.push(message),
      },
    )
    const [a, b, c] = manager.getAccounts()
    if (a === undefined || b === undefined || c === undefined) {
      throw new Error('three accounts expected')
    }
    const session = { id: 'session' }
    manager.getCurrentOrNextForFamily('claude', null, 'hybrid')
    manager.markRateLimited(b, 1_000, 'gemini', model)
    manager.markRateLimitedWithReason(
      a,
      'claude',
      null,
      'RATE_LIMIT_EXCEEDED',
      2_000,
    )
    manager.markAccountCoolingDown(c, 2_000, 'network-error')
    clock += 3_000
    manager.isAccountCoolingDown(c)
    manager.markSwitched(b, 'rotation', 'gemini', session)
    manager.markSwitched(a, 'rate-limit', 'claude')
    manager.recordRequest(0, 'claude')
    manager.markAccountUsed(1)
    manager.setAccountEnabled(2, false)
    manager.markAccountVerificationRequired(1, ' check ', ' https://verify ')
    manager.markAccountIneligible(0, 'nope')
    manager.clearAccountAccessBlocks(0, true)
    manager.regenerateAccountFingerprint(1)
    manager.clearAllRateLimitsForFamily('gemini', model)
    await manager.flushSaveToDisk()

    // b's credential is replaced; writes about the old object go nowhere.
    manager.reloadFromRepository({
      status: 'ready',
      rows: [
        repositoryRow(refA, 0),
        repositoryRow({ ...refB, credentialEpoch: 2 }, 1),
        repositoryRow(refC, 2),
      ],
    })
    manager.markRateLimited(b, 1_000, 'claude')
    manager.markAccountCoolingDown(b, 1_000, 'auth-failure')
    manager.markSwitched(b, 'rotation', 'claude')
    manager.removeAccount(c)
    manager.markRateLimited(c, 1_000, 'claude')
    await manager.flushSaveToDisk()
    await manager.dispose()

    const base: ProviderMetadata = { addedAt: 10, lastUsed: 20 }
    const applied = await Promise.all(
      recording.metadataWrites.map(async (write) => [
        write.ref,
        await write.mutator({ ...base }, repositoryRow(write.ref, 0)),
      ]),
    )
    return {
      calls: recording.calls().map((call) => [call.method, ...call.args]),
      applied,
      diagnostics,
    }
  }

  /**
   * The outputs recorded from the repository-backed AccountManager at
   * commit d0d3182a, before its selection state moved into AccountSelector.
   */
  // biome-ignore format: a recorded literal, one call per line
  const REPOSITORY_EXPECTED = {
    calls: [
      ["recordFingerprint",{"id":"a","credentialEpoch":1,"identity":"acct-a"}],
      ["recordFingerprint",{"id":"b","credentialEpoch":1,"identity":"acct-b"}],
      ["recordFingerprint",{"id":"c","credentialEpoch":1}],
      ["recordUsage",{"id":"a","credentialEpoch":1,"identity":"acct-a"},{"family":"claude","at":1791374403000}],
      ["setEnabled",{"id":"c","credentialEpoch":1},{"enabled":false,"actor":"user"}],
      ["recordAccessVerdict",{"id":"b","credentialEpoch":1,"identity":"acct-b"},{"kind":"verification-required","observedAt":1791374403000,"reason":"check","verificationUrl":"https://verify"}],
      ["recordAccessVerdict",{"id":"a","credentialEpoch":1,"identity":"acct-a"},{"kind":"ineligible","observedAt":1791374403000,"reason":"nope"}],
      ["recordAccessVerdict",{"id":"a","credentialEpoch":1,"identity":"acct-a"},{"kind":"cleared","observedAt":1791374403000,"enable":true}],
      ["recordFingerprint",{"id":"b","credentialEpoch":1,"identity":"acct-b"}],
      ["updateMetadata",{"id":"a","credentialEpoch":1,"identity":"acct-a"}],
      ["updateMetadata",{"id":"b","credentialEpoch":1,"identity":"acct-b"}],
      ["updateMetadata",{"id":"c","credentialEpoch":1}],
      ["selectAccount","gemini",null],
      ["selectAccount","claude",null],
      ["selectAccount","active",null],
      ["flush"],
      ["recordFingerprint",{"id":"b","credentialEpoch":2,"identity":"acct-b"}],
      ["remove",{"id":"c","credentialEpoch":1}],
      ["flush"],
      ["flush"],
    ],
    applied: [
      [{"id":"a","credentialEpoch":1,"identity":"acct-a"},{"kind":"set","metadata":{"addedAt":10,"lastUsed":1791374400000,"rateLimitResetTimes":{"claude":1791374402000},"rateLimitWrittenAt":{"claude":1791374400000},"rateLimitCause":{"claude":"rate"},"lastSwitchReason":"rate-limit"}}],
      [{"id":"b","credentialEpoch":1,"identity":"acct-b"},{"kind":"set","metadata":{"addedAt":10,"lastUsed":1791374403000,"lastSwitchReason":"rotation"}}],
      [{"id":"c","credentialEpoch":1},{"kind":"set","metadata":{"addedAt":10,"lastUsed":20}}],
    ],
    diagnostics: [
      "Account state change ignored: the account is no longer loaded",
      "Account state change ignored: the account is no longer loaded",
      "Account switch ignored: the account is no longer loaded",
      "Account state change ignored: the account is no longer loaded",
    ],
  }

  it('sends the recorded repository writes in the recorded order', async () => {
    expect(await runRepositoryOracle()).toEqual(REPOSITORY_EXPECTED)
  })
})

describe('AccountManager account identity across refresh and replacement', () => {
  const now = Date.UTC(2026, 9, 7, 12)
  const refA: RowRef = { id: 'a', credentialEpoch: 1, identity: 'acct-a' }
  const refB: RowRef = { id: 'b', credentialEpoch: 1, identity: 'acct-b' }
  const refC: RowRef = { id: 'c', credentialEpoch: 1, identity: 'acct-c' }
  const successorB: RowRef = { ...refB, credentialEpoch: 2 }
  const session = { id: 'session' }

  /** A manager over a, b, c with b selected, pinned, used and penalized. */
  async function pinnedOnB() {
    const recording = recordingRepository([
      repositoryRow(refA, 0),
      repositoryRow(refB, 1),
      repositoryRow(refC, 2),
    ])
    const manager = AccountManager.fromRepository(
      await recording.repository.read(),
      {
        repository: recording.repository,
        now: () => now,
        // Fixed-clock trackers, so token balances do not regenerate mid-test.
        healthTracker: new HealthScoreTracker({}, () => now),
        tokenTracker: new TokenBucketTracker({}, () => now),
      },
    )
    const b = manager.getAccounts()[1]
    if (b === undefined) throw new Error('no account b')
    manager.markSwitched(b, 'rotation', 'gemini', session)
    manager.markSwitched(b, 'rotation', 'claude')
    manager.recordSessionUsage(1, session)
    manager.recordRequest(1, 'claude')
    manager.markToastShown(1)
    manager.healthTracker.recordFailure(1)
    manager.tokenTracker.consume(1, 4)
    return {
      recording,
      manager,
      b,
      score: manager.healthTracker.getScore(1),
    }
  }

  const successorRows = (): AccountRow[] => [
    repositoryRow(refC, 0),
    repositoryRow(successorB, 1, {
      credential: { refreshToken: 'tok-b-next', accessToken: 'access-b' },
      enabled: false,
    }),
    repositoryRow(refA, 2),
  ]
  const rowsWithSuccessorB = (): AccountRepositoryRead => ({
    status: 'ready',
    rows: successorRows(),
  })

  it("keeps a refreshed account's affinity under its successor ref", async () => {
    const { recording, manager, b, score } = await pinnedOnB()
    recording.setRefreshOutcome({
      status: 'rotated',
      ref: successorB,
      accessToken: 'access-b',
      expiresAt: now + 3_600_000,
    })
    recording.setRows(successorRows())
    await manager.refreshAccount(b)
    expect(b.ref).toEqual(successorB)

    // The next read shows the rotated credential, reordered and disabled.
    manager.reloadFromRepository(rowsWithSuccessorB())

    expect(manager.getAccounts()[1]).toBe(b)
    expect(b.index).toBe(1)
    // The read's metadata replaces what this manager held.
    expect(b.enabled).toBe(false)
    expect(manager.getActiveIndexByFamily(session).gemini).toBe(1)
    expect(manager.getActiveIndexByFamily().claude).toBe(1)
    expect(manager.wasUsedInSession(1, session)).toBe(true)
    expect(manager.shouldShowAccountToast(1)).toBe(false)
    expect(manager.getSessionSummary().perAccount).toEqual([
      { index: 1, claude: 1, gemini: 0 },
    ])
    expect(manager.healthTracker.getScore(1)).toBe(score)
    expect(manager.tokenTracker.getTokens(1)).toBe(46)
  })

  it('gives an unrelated replacement of the credential nothing of its predecessor', async () => {
    const { manager, b } = await pinnedOnB()
    const fresh = new HealthScoreTracker({}, () => now).getScore(1)

    // Another process replaced b's credential; this manager never refreshed it.
    manager.reloadFromRepository(rowsWithSuccessorB())

    const successor = manager.getAccounts()[1]
    expect(successor).not.toBe(b)
    expect(successor?.ref).toEqual(successorB)
    expect(b.ref).toEqual(refB)
    expect(manager.getActiveIndexByFamily(session).gemini).toBe(-1)
    expect(manager.wasUsedInSession(1, session)).toBe(false)
    expect(manager.shouldShowAccountToast(1)).toBe(true)
    expect(manager.getSessionSummary().perAccount).toEqual([])
    expect(manager.healthTracker.getScore(1)).toBe(fresh)
    expect(manager.tokenTracker.getTokens(1)).toBe(50)
  })

  it('snapshots local accounts with their own credential parts and rate limits', () => {
    const manager = new AccountManager(undefined, stored, {
      store: createStore().store,
      now: () => now,
    })
    const [live] = manager.getAccounts()
    const [copy] = manager.getAccountsSnapshot()
    if (live === undefined || copy === undefined) throw new Error('no account')
    expect(copy).toEqual(live)
    expect(copy).not.toBe(live)
    expect(copy.parts).not.toBe(live.parts)
    expect(copy.rateLimitResetTimes).not.toBe(live.rateLimitResetTimes)
  })

  it('ignores a switch to an account removed from a pool-file manager', () => {
    const diagnostics: string[] = []
    const manager = new AccountManager(undefined, stored, {
      store: createStore().store,
      now: () => now,
      onDiagnostic: (message) => diagnostics.push(message),
    })
    const [first, second] = manager.getAccounts()
    if (first === undefined || second === undefined) {
      throw new Error('two accounts expected')
    }
    manager.markSwitched(first, 'rotation', 'gemini', session)
    expect(manager.removeAccount(first)).toBe(true)

    manager.markSwitched(first, 'rate-limit', 'gemini', session)

    // The removed account's old index 0 now names `second`; it is not pinned.
    expect(manager.getActiveIndexByFamily(session).gemini).toBe(-1)
    expect(diagnostics).toEqual([
      'Account switch ignored: the account is no longer loaded',
    ])
  })
})

describe('issue69 pool-file reading persistence', () => {
  it('issue69 a positive reading clears marks through store.mutate', async () => {
    let now = 1_700_000_000_000
    const key = 'gemini:gemini-3.8-flash'
    const seeded: AccountStorageV4 = {
      version: 4,
      accounts: [
        {
          refreshToken: 'pool-file-refresh',
          addedAt: 1,
          lastUsed: 0,
          rateLimitResetTimes: { [key]: now + 99_000_000 },
          rateLimitWrittenAt: { [key]: now },
        },
      ],
      activeIndex: 0,
    }
    const memory = createStore(seeded)
    const manager = new AccountManager(undefined, seeded, {
      store: memory.store,
      now: () => now,
    })
    try {
      now++
      const resetTime = new Date(now + 99_000_000).toISOString()
      manager.updateQuotaCache(0, {
        gemini: {
          remainingFraction: 1,
          modelCount: 1,
          windows: [
            { window: '5h', remainingFraction: 1, resetTime },
            { window: 'weekly', remainingFraction: 1, resetTime },
          ],
        },
      })
      await manager.saveToDiskReplace()
      expect(memory.mutations()).toBe(1)
      expect(
        memory.state()?.accounts[0]?.rateLimitResetTimes?.[key],
      ).toBeUndefined()
      expect(memory.state()?.accounts[0]?.cachedQuotaUpdatedAt).toBe(now)
    } finally {
      await manager.dispose()
    }
  })
})
