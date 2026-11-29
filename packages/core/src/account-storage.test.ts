/**
 * Account storage concurrency + migration tests.
 *
 * Locks onto the fenced-file-lock semantics: `mutateAccountStorage`
 * must wait-and-succeed when the lock is held briefly by another
 * writer (preserving the legacy `proper-lockfile` retry schedule), and
 * must surface a typed `AccountStorageLockContentionError` once the
 * schedule is exhausted against a still-held lock.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountManager } from './account-manager.ts'
import {
  AccountStorageLockContentionError,
  AccountStorageUnreadableError,
  clearAccountStorage,
  deduplicateAccountsByEmail,
  defaultAccountStorageStore,
  loadAccountStorage,
  mergeAccountStorage,
  mutateAccountStorage,
  saveAccountStorage,
  saveAccountStorageReplace,
} from './account-storage.ts'
import type { AccountMetadataV3, AccountStorageV4 } from './account-types.ts'
import { acquireFencedFileLock } from './file-lock.ts'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'account-storage-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function storagePath(name = 'accounts.json'): string {
  return join(root, name)
}

function makeV4(
  accounts: AccountMetadataV3[],
  activeIndex = 0,
  activeIndexByFamily?: { claude?: number; gemini?: number },
): AccountStorageV4 {
  return {
    version: 4,
    accounts,
    activeIndex,
    activeIndexByFamily,
  }
}

function makeV3(
  accounts: AccountMetadataV3[],
  activeIndex = 0,
): {
  version: 3
  accounts: AccountMetadataV3[]
  activeIndex: number
  activeIndexByFamily?: { claude?: number; gemini?: number }
} {
  return {
    version: 3,
    accounts,
    activeIndex,
    activeIndexByFamily: { claude: 0, gemini: 0 },
  }
}

function makeV2(
  accounts: Array<{
    email?: string
    refreshToken: string
    projectId?: string
    managedProjectId?: string
    addedAt: number
    lastUsed: number
    rateLimitResetTimes?: { claude?: number; gemini?: number }
  }>,
  activeIndex = 0,
): {
  version: 2
  accounts: typeof accounts
  activeIndex: number
} {
  return { version: 2, accounts, activeIndex }
}

function makeV1(
  accounts: Array<{
    email?: string
    refreshToken: string
    addedAt: number
    lastUsed: number
    isRateLimited?: boolean
    rateLimitResetTime?: number
  }>,
  activeIndex = 0,
): {
  version: 1
  accounts: typeof accounts
  activeIndex: number
} {
  return { version: 1, accounts, activeIndex }
}

it('a local pool usage save does not restore a mark cleared by another manager', async () => {
  const path = storagePath()
  const model = 'gemini-3.8-flash'
  const key = `gemini:${model}`
  const weekly = 65 * 60 * 60 * 1_000
  let now = Date.now()
  const oldWrite = now
  const options = { now: () => now, store: defaultAccountStorageStore }
  const seed = makeV4([{ refreshToken: 'local-pool', addedAt: 1, lastUsed: 0 }])
  const managers: AccountManager[] = []
  const open = (stored: AccountStorageV4 | null) => {
    const manager = new AccountManager(undefined, stored, {
      ...options,
      storagePath: path,
    })
    managers.push(manager)
    return manager
  }
  try {
    const a = open(seed)
    const [aRow] = a.getAccounts()
    a.updateQuotaCache(0, {
      gemini: {
        remainingFraction: 0,
        modelCount: 1,
        resetTime: new Date(now + weekly).toISOString(),
      },
    })
    a.markRateLimitedWithReason(
      aRow!,
      'gemini',
      model,
      'QUOTA_EXHAUSTED',
      weekly,
    )
    await a.saveToDisk()
    const b = open(await loadAccountStorage(path))
    const quota = (...windows: ('weekly' | '5h')[]) => ({
      gemini: {
        remainingFraction: 0.8,
        modelCount: 1,
        windows: windows.map((window) => ({
          window,
          remainingFraction: 0.8,
          resetTime: new Date(now + weekly).toISOString(),
        })),
      },
    })
    now += 100
    b.updateQuotaCache(0, quota('5h', 'weekly'))
    await b.saveToDiskReplace()
    now += 100
    b.updateQuotaCache(0, quota('5h'))
    await b.saveToDiskReplace()

    a.recordRequest(0, 'gemini')
    await a.saveToDisk()
    const c = open(await loadAccountStorage(path))
    expect(c.getCurrentOrNextForFamily('gemini', model)).toBe(
      c.getAccounts()[0]!,
    )
    expect((await loadAccountStorage(path))?.accounts[0]).toMatchObject({
      rateLimitRemovedAt: { [key]: oldWrite },
    })

    now += 100
    a.markRateLimited(aRow!, weekly, 'gemini', model)
    await a.saveToDisk()
    const d = open(await loadAccountStorage(path))
    expect(d.getCurrentOrNextForFamily('gemini', model)).toBeNull()
    expect(d.getAccounts()[0]!.rateLimitWrittenAt?.[key]).toBe(now)
  } finally {
    for (const manager of managers) await manager.dispose()
  }
})

describe('deduplicateAccountsByEmail', () => {
  it('returns empty array for empty input', () => {
    expect(deduplicateAccountsByEmail([])).toEqual([])
  })

  it('keeps accounts without email', () => {
    const accounts: AccountMetadataV3[] = [
      { refreshToken: 'r1', addedAt: 1, lastUsed: 2 },
      { refreshToken: 'r2', addedAt: 3, lastUsed: 4 },
    ]
    expect(deduplicateAccountsByEmail(accounts)).toEqual(accounts)
  })

  it('keeps the newest entry by lastUsed for duplicate emails', () => {
    const accounts: AccountMetadataV3[] = [
      { email: 'a@example.com', refreshToken: 'old', addedAt: 1, lastUsed: 1 },
      { email: 'a@example.com', refreshToken: 'new', addedAt: 2, lastUsed: 9 },
    ]
    expect(deduplicateAccountsByEmail(accounts)).toHaveLength(1)
    expect(deduplicateAccountsByEmail(accounts)[0]?.refreshToken).toBe('new')
  })
})

describe('mergeAccountStorage', () => {
  it('preserves a newer ineligible decision against a stale concurrent writer', () => {
    const existing = makeV4([
      {
        refreshToken: 'r1',
        addedAt: 1,
        lastUsed: 1,
        enabled: false,
        accountIneligible: true,
        accountIneligibleAt: 200,
        accountIneligibleReason: 'ACCOUNT_INELIGIBLE',
        eligibilityStateUpdatedAt: 200,
      },
    ])
    const staleIncoming = makeV4([
      {
        refreshToken: 'r1',
        addedAt: 1,
        lastUsed: 2,
        enabled: true,
        accountIneligible: false,
        eligibilityStateUpdatedAt: 100,
      },
    ])
    expect(
      mergeAccountStorage(existing, staleIncoming).accounts[0],
    ).toMatchObject({
      enabled: false,
      accountIneligible: true,
      accountIneligibleAt: 200,
      accountIneligibleReason: 'ACCOUNT_INELIGIBLE',
      eligibilityStateUpdatedAt: 200,
    })
  })

  it('accepts a newer successful eligibility recheck', () => {
    const existing = makeV4([
      {
        refreshToken: 'r1',
        addedAt: 1,
        lastUsed: 1,
        enabled: false,
        accountIneligible: true,
        accountIneligibleAt: 200,
        accountIneligibleReason: 'ACCOUNT_INELIGIBLE',
        eligibilityStateUpdatedAt: 200,
      },
    ])
    const rechecked = makeV4([
      {
        refreshToken: 'r1',
        addedAt: 1,
        lastUsed: 2,
        enabled: true,
        accountIneligible: false,
        eligibilityStateUpdatedAt: 300,
      },
    ])
    expect(mergeAccountStorage(existing, rechecked).accounts[0]).toMatchObject({
      enabled: true,
      accountIneligible: false,
      eligibilityStateUpdatedAt: 300,
    })
  })
})

describe('loadAccountStorage migrations', () => {
  const now = Date.now()
  const future = now + 100_000

  it('migrates v1 -> v4', async () => {
    const v1 = makeV1(
      [
        {
          email: 'a@example.com',
          refreshToken: 'r1',
          addedAt: now,
          lastUsed: now,
          isRateLimited: true,
          rateLimitResetTime: future,
        },
      ],
      0,
    )
    await writeFile(storagePath(), JSON.stringify(v1), 'utf8')

    const result = await loadAccountStorage(storagePath())
    expect(result?.version).toBe(4)
    expect(result?.accounts[0]).toMatchObject({
      refreshToken: 'r1',
      email: 'a@example.com',
    })
    expect(result?.accounts[0]?.rateLimitResetTimes).toEqual({
      claude: future,
      'gemini-antigravity': future,
    })
  })

  it('migrates v2 -> v4', async () => {
    const v2 = makeV2(
      [
        {
          refreshToken: 'r1',
          addedAt: now,
          lastUsed: now,
          rateLimitResetTimes: { gemini: future },
        },
      ],
      0,
    )
    await writeFile(storagePath(), JSON.stringify(v2), 'utf8')

    const result = await loadAccountStorage(storagePath())
    expect(result?.version).toBe(4)
    expect(result?.accounts[0]?.rateLimitResetTimes).toEqual({
      'gemini-antigravity': future,
    })
  })

  it('migrates v3 -> v4 and drops fingerprint fields', async () => {
    const v3 = makeV3([
      {
        refreshToken: 'r1',
        addedAt: now,
        lastUsed: now,
        fingerprint: {
          deviceId: 'd1',
          sessionToken: 't1',
          userAgent: 'ua',
          apiClient: 'ac',
          clientMetadata: { ideType: 'IDE', platform: 'P', pluginType: 'G' },
          createdAt: now,
        },
        fingerprintHistory: [
          {
            fingerprint: {
              deviceId: 'd0',
              sessionToken: 't0',
              userAgent: 'ua',
              apiClient: 'ac',
              clientMetadata: {
                ideType: 'IDE',
                platform: 'P',
                pluginType: 'G',
              },
              createdAt: now - 1,
            },
            timestamp: now - 1,
            reason: 'initial',
          },
        ],
      },
    ])
    await writeFile(storagePath(), JSON.stringify(v3), 'utf8')

    const result = await loadAccountStorage(storagePath())
    expect(result?.version).toBe(4)
    expect(result?.accounts[0]?.fingerprint).toBeUndefined()
    expect(result?.accounts[0]?.fingerprintHistory).toBeUndefined()
  })
})

describe('loadAccountStorage missing-vs-unreadable', () => {
  it('returns null when the file is missing (ENOENT is not an error)', async () => {
    expect(await loadAccountStorage(storagePath())).toBeNull()
  })

  it('throws AccountStorageUnreadableError on JSON parse error and creates a backup', async () => {
    const path = storagePath()
    await writeFile(path, '{ invalid json }', 'utf8')

    let captured: unknown
    try {
      await loadAccountStorage(path)
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(AccountStorageUnreadableError)
    const err = captured as AccountStorageUnreadableError
    expect(err.details.path).toBe(path)
    expect(err.details.reason).toBe('malformed-json')
    expect(err.details.backupPath).toBeString()
    expect(err.details.backupPath).not.toBe('')
    // The original file must remain on disk for the user to recover.
    const onDisk = await readFile(path, 'utf8')
    expect(onDisk).toBe('{ invalid json }')
    // The backup sidecar must hold a verbatim copy.
    expect(await readFile(err.details.backupPath!, 'utf8')).toBe(
      '{ invalid json }',
    )
  })

  it('throws AccountStorageUnreadableError when accounts is not an array', async () => {
    const path = storagePath()
    await writeFile(
      path,
      JSON.stringify({ version: 4, notAccounts: [] }),
      'utf8',
    )

    let captured: unknown
    try {
      await loadAccountStorage(path)
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(AccountStorageUnreadableError)
    const err = captured as AccountStorageUnreadableError
    expect(err.details.reason).toBe('invalid-shape')
    expect(err.details.backupPath).toBeString()
    expect(err.details.backupPath).not.toBe('')
  })

  it('throws AccountStorageUnreadableError on unknown version', async () => {
    const path = storagePath()
    await writeFile(
      path,
      JSON.stringify({ version: 999, accounts: [] }),
      'utf8',
    )

    let captured: unknown
    try {
      await loadAccountStorage(path)
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(AccountStorageUnreadableError)
    const err = captured as AccountStorageUnreadableError
    expect(err.details.reason).toBe('unsupported-version')
    expect(err.details.detail).toContain('999')
    expect(err.details.backupPath).toBeString()
    expect(err.details.backupPath).not.toBe('')
  })

  it('throws AccountStorageUnreadableError when the file is a JSON array (not an object)', async () => {
    const path = storagePath()
    await writeFile(path, '[]', 'utf8')

    await expect(loadAccountStorage(path)).rejects.toBeInstanceOf(
      AccountStorageUnreadableError,
    )
  })

  it('still surfaces ENOENT as null (NOT unreadable) when the parent directory does not exist', async () => {
    const path = join(root, 'nested-missing', 'accounts.json')
    expect(await loadAccountStorage(path)).toBeNull()
  })
})

describe('loadAccountStorage normalization', () => {
  it('deduplicates accounts sharing an email', async () => {
    await writeFile(
      storagePath(),
      JSON.stringify(
        makeV4([
          {
            email: 'a@example.com',
            refreshToken: 'old',
            addedAt: 1,
            lastUsed: 1,
          },
          {
            email: 'a@example.com',
            refreshToken: 'new',
            addedAt: 2,
            lastUsed: 9,
          },
        ]),
      ),
      'utf8',
    )
    const result = await loadAccountStorage(storagePath())
    expect(result?.accounts).toHaveLength(1)
    expect(result?.accounts[0]?.refreshToken).toBe('new')
  })

  it('clamps activeIndex to a valid range', async () => {
    await writeFile(
      storagePath(),
      JSON.stringify({
        version: 4,
        accounts: [{ refreshToken: 'r1', addedAt: 1, lastUsed: 1 }],
        activeIndex: 99,
      }),
      'utf8',
    )
    const result = await loadAccountStorage(storagePath())
    expect(result?.activeIndex).toBe(0)
  })
})

describe('per-record shape validation (v4 records)', () => {
  it('throws AccountStorageUnreadableError when a v4 record has a non-string refreshToken (load path)', async () => {
    const path = storagePath('v4-bad-record.json')
    const raw = JSON.stringify({
      version: 4,
      accounts: [
        {
          refreshToken: 'valid-token',
          addedAt: 1,
          lastUsed: 1,
        },
        {
          // Upstream maintainer repro: a numeric refreshToken must NOT
          // be silently filtered out — that destroys user accounts.
          refreshToken: 12345,
          addedAt: 2,
          lastUsed: 2,
        },
      ],
      activeIndex: 0,
    })
    await writeFile(path, raw, 'utf8')

    let captured: unknown
    try {
      await loadAccountStorage(path)
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(AccountStorageUnreadableError)
    const err = captured as AccountStorageUnreadableError
    expect(err.details.reason).toBe('invalid-shape')
    expect(err.details.path).toBe(path)
    expect(err.details.backupPath).toBeString()
    expect(err.details.backupPath).not.toBe('')
    // The original file must remain byte-identical — no destructive
    // normalization that drops the malformed record.
    expect(await readFile(path, 'utf8')).toBe(raw)
    expect(await readFile(err.details.backupPath!, 'utf8')).toBe(raw)
  })

  it('throws AccountStorageUnreadableError when a v4 record is missing refreshToken (mutate path)', async () => {
    const path = storagePath('v4-missing-refresh.json')
    const raw = JSON.stringify({
      version: 4,
      accounts: [
        { refreshToken: 'a', addedAt: 1, lastUsed: 1 },
        { addedAt: 2, lastUsed: 2 }, // no refreshToken
      ],
      activeIndex: 0,
    })
    await writeFile(path, raw, 'utf8')

    let captured: unknown
    try {
      await mutateAccountStorage(path, (current) => current)
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(AccountStorageUnreadableError)
    const err = captured as AccountStorageUnreadableError
    expect(err.details.reason).toBe('invalid-shape')
    expect(await readFile(path, 'utf8')).toBe(raw)
    expect(err.details.backupPath).toBeString()
    expect(err.details.backupPath).not.toBe('')
  })

  it('throws AccountStorageUnreadableError when a v4 record is not an object', async () => {
    const path = storagePath('v4-non-object-record.json')
    const raw = JSON.stringify({
      version: 4,
      accounts: [
        { refreshToken: 'a', addedAt: 1, lastUsed: 1 },
        'not-an-object',
      ],
      activeIndex: 0,
    })
    await writeFile(path, raw, 'utf8')

    let captured: unknown
    try {
      await loadAccountStorage(path)
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(AccountStorageUnreadableError)
    expect((captured as AccountStorageUnreadableError).details.reason).toBe(
      'invalid-shape',
    )
    expect(await readFile(path, 'utf8')).toBe(raw)
  })

  it('still migrates a legacy v1 record whose refreshToken is a string', async () => {
    // Strict per-record validation must NOT apply before migration —
    // a clean v1 record that migrates cleanly is fine.
    const path = storagePath('legacy-v1-strict.json')
    const v1 = {
      version: 1,
      accounts: [
        {
          email: 'a@example.com',
          refreshToken: 'r1',
          addedAt: 1,
          lastUsed: 1,
        },
      ],
      activeIndex: 0,
    }
    await writeFile(path, JSON.stringify(v1), 'utf8')
    const result = await loadAccountStorage(path)
    expect(result?.version).toBe(4)
    expect(result?.accounts[0]?.refreshToken).toBe('r1')
  })
})

describe('saveAccountStorage', () => {
  it('persists the v4 file with secure permissions on POSIX', async () => {
    if (process.platform === 'win32') return
    const path = storagePath()
    const storage = makeV4([
      {
        refreshToken: 'r1',
        addedAt: 1,
        lastUsed: 1,
      },
    ])
    await saveAccountStorage(path, storage)
    const stats = await stat(path)
    expect((stats.mode & 0o777).toString(8)).toBe('600')
  })

  it('merges new accounts into an existing pool', async () => {
    const path = storagePath()
    await saveAccountStorage(
      path,
      makeV4([{ refreshToken: 'r1', addedAt: 1, lastUsed: 1 }]),
    )
    await saveAccountStorage(
      path,
      makeV4([{ refreshToken: 'r2', addedAt: 2, lastUsed: 2 }]),
    )
    const result = await loadAccountStorage(path)
    const tokens = result?.accounts.map((a) => a.refreshToken).sort()
    expect(tokens).toEqual(['r1', 'r2'])
  })
})

describe('saveAccountStorageReplace', () => {
  it('replaces the file (does not merge)', async () => {
    const path = storagePath()
    await saveAccountStorage(
      path,
      makeV4([{ refreshToken: 'r1', addedAt: 1, lastUsed: 1 }]),
    )
    await saveAccountStorageReplace(
      path,
      makeV4([{ refreshToken: 'r2', addedAt: 2, lastUsed: 2 }]),
    )
    const result = await loadAccountStorage(path)
    expect(result?.accounts).toHaveLength(1)
    expect(result?.accounts[0]?.refreshToken).toBe('r2')
  })
})

describe('clearAccountStorage', () => {
  it('removes an existing file', async () => {
    const path = storagePath()
    await saveAccountStorage(
      path,
      makeV4([{ refreshToken: 'r1', addedAt: 1, lastUsed: 1 }]),
    )
    await clearAccountStorage(path)
    expect(await loadAccountStorage(path)).toBeNull()
  })

  it('succeeds silently when the file is already absent', async () => {
    await expect(clearAccountStorage(storagePath())).resolves.toBeUndefined()
  })
})

describe('mutateAccountStorage concurrency', () => {
  async function contend(
    path: string,
    first: Parameters<typeof mutateAccountStorage>[1],
    second: Parameters<typeof mutateAccountStorage>[1],
  ) {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const contended = Promise.withResolvers<void>()
    const delays: number[] = []
    const a = mutateAccountStorage(path, async (current) => {
      entered.resolve()
      await release.promise
      return first(current)
    })
    await entered.promise
    const b = mutateAccountStorage(path, second, {
      sleep: async (ms) => {
        delays.push(ms)
        contended.resolve()
        await a
      },
    })
    try {
      await Promise.race([contended.promise, b.then(() => {})])
      expect(delays).toEqual([100])
    } finally {
      release.resolve()
      await Promise.all([a, b])
    }
  }
  it('serializes two add operations so both accounts remain', async () => {
    const path = storagePath()
    await saveAccountStorage(path, makeV4([], 0))

    await contend(
      path,
      (current) => ({
        version: 4,
        accounts: [
          ...current.accounts,
          { refreshToken: 'a', addedAt: 1, lastUsed: 1 },
        ],
        activeIndex: 0,
      }),
      (current) => ({
        version: 4,
        accounts: [
          ...current.accounts,
          { refreshToken: 'b', addedAt: 2, lastUsed: 2 },
        ],
        activeIndex: 0,
      }),
    )

    const result = await loadAccountStorage(path)
    const tokens = result?.accounts.map((acc) => acc.refreshToken).sort()
    expect(tokens).toEqual(['a', 'b'])
  })

  it('lets a remove-then-add sequence against fresh state leave A absent and B present', async () => {
    const path = storagePath()
    await saveAccountStorage(
      path,
      makeV4([
        { refreshToken: 'a', addedAt: 1, lastUsed: 1 },
        { refreshToken: 'b', addedAt: 2, lastUsed: 2 },
      ]),
    )

    await contend(
      path,
      (current) => ({
        version: 4,
        accounts: current.accounts.filter((acc) => acc.refreshToken !== 'a'),
        activeIndex: 0,
      }),
      (current) => ({
        version: 4,
        accounts: [
          ...current.accounts,
          { refreshToken: 'new-b', addedAt: 9, lastUsed: 9 },
        ],
        activeIndex: 0,
      }),
    )

    const result = await loadAccountStorage(path)
    const tokens = result?.accounts.map((acc) => acc.refreshToken).sort()
    expect(tokens).toEqual(['b', 'new-b'])
  })

  it('waits and commits when a competing lock is released mid-mutation', async () => {
    const path = storagePath()
    const held = await acquireFencedFileLock({
      path,
      name: 'accounts',
      ttlMs: 10_000,
      renew: true,
    })
    expect(held).not.toBeNull()
    const heldLock = held!

    const delays: number[] = []
    const result = await mutateAccountStorage(
      path,
      (current) => ({
        version: 4,
        accounts: [
          ...current.accounts,
          { refreshToken: 'late', addedAt: 1, lastUsed: 1 },
        ],
        activeIndex: 0,
      }),
      {
        sleep: async (ms) => {
          delays.push(ms)
          await heldLock.release()
        },
      },
    )
    expect(delays).toEqual([100])
    expect(result.accounts.map((acc) => acc.refreshToken)).toEqual(['late'])
  })

  it('throws AccountStorageLockContentionError when the lock is held past the retry schedule', async () => {
    const path = storagePath()
    const held = await acquireFencedFileLock({
      path,
      name: 'accounts',
      ttlMs: 10_000,
      renew: true,
    })
    expect(held).not.toBeNull()
    const heldLock = held!

    try {
      await expect(
        mutateAccountStorage(path, (current) => current, {
          sleep: async () => {
            // Zero-delay sleep so the test does not block for the full schedule.
          },
        }),
      ).rejects.toBeInstanceOf(AccountStorageLockContentionError)
    } finally {
      await heldLock.release()
    }
  })
})

describe('file mode after storage operations', () => {
  it('chmods an existing v4 file to 0600 on POSIX', async () => {
    if (process.platform === 'win32') return
    const path = storagePath()
    await writeFile(
      path,
      JSON.stringify(makeV4([{ refreshToken: 'r1', addedAt: 1, lastUsed: 1 }])),
      'utf8',
    )
    await chmod(path, 0o644)
    expect(((await stat(path)).mode & 0o777).toString(8)).toBe('644')

    await loadAccountStorage(path)

    expect(((await stat(path)).mode & 0o777).toString(8)).toBe('600')
  })

  it('creates parent directories on demand', async () => {
    const nested = join(root, 'nested', 'deep', 'accounts.json')
    await saveAccountStorage(
      nested,
      makeV4([{ refreshToken: 'r1', addedAt: 1, lastUsed: 1 }]),
    )
    const raw = JSON.parse(await readFile(nested, 'utf8'))
    expect(raw.version).toBe(4)
  })
})

describe('ensureFileExists on initial write', () => {
  it('seeds an empty v4 pool when mutate is called against a missing file', async () => {
    const path = storagePath('first-write.json')
    const result = await mutateAccountStorage(path, (current) => ({
      ...current,
      activeIndex: 0,
    }))
    expect(result.version).toBe(4)
    expect(result.accounts).toEqual([])

    const raw = JSON.parse(await readFile(path, 'utf8'))
    expect(raw).toMatchObject({ version: 4, accounts: [], activeIndex: 0 })
  })
})

describe('mutateAccountStorage fail-closed on unreadable file', () => {
  // Snapshot the raw bytes of a corrupt file to verify the on-disk
  // file is NEVER overwritten by a failed mutation.
  async function seedCorrupt(
    name: string,
    contents: string,
  ): Promise<{ path: string; raw: string }> {
    const path = storagePath(name)
    await writeFile(path, contents, 'utf8')
    return { path, raw: contents }
  }

  it('throws AccountStorageUnreadableError against malformed JSON and does NOT overwrite the file', async () => {
    const { path, raw } = await seedCorrupt(
      'corrupt-1.json',
      '{ invalid json }',
    )
    const attemptedAdd: AccountStorageV4 = {
      version: 4,
      accounts: [
        {
          refreshToken: 'new-token',
          addedAt: 1,
          lastUsed: 1,
        },
      ],
      activeIndex: 0,
    }

    let captured: unknown
    try {
      await mutateAccountStorage(path, () => attemptedAdd)
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(AccountStorageUnreadableError)
    const err = captured as AccountStorageUnreadableError
    expect(err.details.reason).toBe('malformed-json')
    expect(err.details.path).toBe(path)
    expect(err.details.backupPath).toBeString()
    expect(err.details.backupPath).not.toBe('')

    // The user's file must be byte-for-byte unchanged.
    const onDisk = await readFile(path, 'utf8')
    expect(onDisk).toBe(raw)
    // The backup must hold a verbatim copy.
    expect(await readFile(err.details.backupPath!, 'utf8')).toBe(raw)
  })

  it('throws AccountStorageUnreadableError on invalid shape (accounts not an array)', async () => {
    const { path, raw } = await seedCorrupt(
      'corrupt-2.json',
      JSON.stringify({ version: 4, notAccounts: [] }),
    )

    let captured: unknown
    try {
      await mutateAccountStorage(path, (current) => current)
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(AccountStorageUnreadableError)
    expect((captured as AccountStorageUnreadableError).details.reason).toBe(
      'invalid-shape',
    )
    expect(await readFile(path, 'utf8')).toBe(raw)
  })

  it('throws AccountStorageUnreadableError on unsupported-version (e.g. a newer plugin wrote version 5)', async () => {
    const { path, raw } = await seedCorrupt(
      'corrupt-3.json',
      JSON.stringify({
        version: 5,
        accounts: [{ refreshToken: 'r1', addedAt: 1, lastUsed: 1 }],
      }),
    )

    let captured: unknown
    try {
      await mutateAccountStorage(path, (current) => current)
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(AccountStorageUnreadableError)
    expect((captured as AccountStorageUnreadableError).details.reason).toBe(
      'unsupported-version',
    )
    expect(await readFile(path, 'utf8')).toBe(raw)
  })

  it('succeeds against a missing file (first-run UX unchanged)', async () => {
    const path = storagePath('first-run.json')
    const result = await mutateAccountStorage(path, (current) => ({
      ...current,
      accounts: [{ refreshToken: 'r1', addedAt: 1, lastUsed: 1 }],
      activeIndex: 0,
    }))
    expect(result.accounts).toHaveLength(1)
    expect(result.accounts[0]?.refreshToken).toBe('r1')
  })

  it('error message includes the path and the backup path so the user knows where their data went', async () => {
    const { path } = await seedCorrupt('corrupt-4.json', '{ broken')

    let captured: unknown
    try {
      await mutateAccountStorage(path, (current) => current)
    } catch (error) {
      captured = error
    }
    const err = captured as AccountStorageUnreadableError
    expect(err.message).toContain(path)
    expect(err.details.backupPath).toBeString()
    expect(err.details.backupPath).not.toBe('')
    expect(err.message).toContain(err.details.backupPath!)
    expect(await readFile(err.details.backupPath!, 'utf8')).toBe('{ broken')
  })

  it('still preserves the file when the backup itself fails', async () => {
    const { path, raw } = await seedCorrupt('corrupt-5.json', '{ broken')
    const unavailable = join(root, 'backup-destination-is-a-directory')
    await mkdir(unavailable, { mode: 0o700 })

    let captured: unknown
    try {
      await mutateAccountStorage(path, (current) => current, {
        buildBackupPath: () => unavailable,
      })
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(AccountStorageUnreadableError)
    const err = captured as AccountStorageUnreadableError
    expect(err.details.backupPath).toBeNull()
    // Original file MUST remain intact.
    expect(await readFile(path, 'utf8')).toBe(raw)
  })

  it('a legacy v1 file migrates in-place (no unreadable throw) and v4 ends up on disk', async () => {
    const path = storagePath('legacy-v1.json')
    const v1 = {
      version: 1,
      accounts: [
        {
          email: 'a@example.com',
          refreshToken: 'r1',
          addedAt: 1,
          lastUsed: 1,
        },
      ],
      activeIndex: 0,
    }
    await writeFile(path, JSON.stringify(v1), 'utf8')
    const result = await mutateAccountStorage(path, (current) => current)
    expect(result.version).toBe(4)
    expect(result.accounts[0]?.refreshToken).toBe('r1')
    const onDisk = JSON.parse(await readFile(path, 'utf8'))
    expect(onDisk.version).toBe(4)
    expect(onDisk.accounts[0]?.refreshToken).toBe('r1')
  })
})

describe('legacy writer migration ownership fence', () => {
  it('refuses malformed successor receipts before load, mutation, replacement or clear and leaves L unchanged', async () => {
    const path = join(await realpath(root), 'owned-accounts.json')
    const initial = makeV4([
      { refreshToken: 'synthetic-refusal-control', addedAt: 1, lastUsed: 2 },
    ])
    await writeFile(path, JSON.stringify(initial), { mode: 0o600 })
    await mkdir(`${path}.store`, { mode: 0o700 })
    await writeFile(join(`${path}.store`, 'migration.json'), '{}', {
      mode: 0o600,
    })
    const before = await readFile(path)
    let mutations = 0
    for (const write of [
      () => loadAccountStorage(path),
      () =>
        mutateAccountStorage(path, (current) => {
          mutations++
          return current
        }),
      () => saveAccountStorage(path, initial),
      () => saveAccountStorageReplace(path, initial),
      () => clearAccountStorage(path),
    ]) {
      await expect(write()).rejects.toThrow()
      expect(await readFile(path)).toEqual(before)
    }
    expect(mutations).toBe(0)
  })
})
