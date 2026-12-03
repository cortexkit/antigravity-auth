import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createVaultHostRelay,
  withVaultHost,
} from '../../../test/support/vault-host.ts'

import {
  loadCommonAuthClaustrum,
  loadCommonAuthFs,
  loadCommonAuthStore,
} from './common-auth-runtime.ts'
import {
  type AntigravityVaultAccountSource,
  AntigravityVaultSourceError,
  createAntigravityVaultAccountSource,
  resolveClaustrumConnectionPath,
  type VaultClaustrumConsumer,
  type VaultClaustrumPort,
  type VaultConsumerOptions,
  type VaultReporterSource,
  type VaultRoster,
  type VaultRosterRow,
  type VaultScopedClient,
  type VaultScopedReceipt,
  type VaultSendAdmission,
} from './vault-account-source.ts'
import { ANTIGRAVITY_VAULT_FAMILY } from './vault-family.ts'
import type { AntigravityVaultStateFs } from './vault-provider-state.ts'

type Reporter = VaultReporterSource
type VaultDeclinedAccount = VaultRoster['declined'][number]

const ACCOUNT = 'account-a'
const CREDENTIAL = 'cred-1'
const ROUTE = 'vault:route-1'

function row(overrides: Partial<VaultRosterRow> = {}): VaultRosterRow {
  return {
    routeId: ROUTE,
    credentialId: CREDENTIAL,
    credentialType: 'oauth',
    accountIdentity: ACCOUNT,
    state: 'active',
    label: 'Account A',
    enabled: true,
    addedAt: 0,
    ...overrides,
  }
}

function roster(
  rows: VaultRosterRow[] = [row()],
  declined: VaultDeclinedAccount[] = [],
): VaultRoster {
  return { version: 1, view: 'v1', complete: true, rows, declined }
}

/** A receipt shaped like the library's, with its token hidden from spreads. */
function receipt(
  version: number,
  overrides: Partial<Omit<VaultScopedReceipt, 'accessToken'>> & {
    accessToken?: string
  } = {},
): VaultScopedReceipt {
  const { accessToken = `token-v${version}`, ...rest } = overrides
  const value = {
    credentialId: CREDENTIAL,
    credentialType: 'oauth' as const,
    accountIdentity: ACCOUNT,
    accountIdentitySource: 'asserted' as const,
    expectedAccountIdentity: ACCOUNT,
    assertedCredentialId: CREDENTIAL,
    assertedAccountIdentity: ACCOUNT,
    projectId: `project-v${version}`,
    recordVersion: version,
    expiresAtMs: null,
    ...rest,
  }
  Object.defineProperty(value, 'accessToken', {
    value: accessToken,
    enumerable: false,
  })
  return value as VaultScopedReceipt
}

interface Harness {
  module: VaultClaustrumPort
  options?: VaultConsumerOptions
  roster: VaultRoster | undefined
  receipts: VaultScopedReceipt[]
  authorized: string[]
  reports: { attempt: VaultScopedReceipt; status: number; source: Reporter }[]
  hostSlotChecks: { mode: string; provider: string; auth: unknown }[]
  retryDecisions: { served: VaultScopedReceipt; current?: VaultScopedReceipt }[]
  declined: string[]
  accepted: string[]
  closed: number
  rosterGuardCalls: number
  signals: (AbortSignal | undefined)[]
  authorizeWait?: () => Promise<VaultScopedReceipt>
}

function harness(): Harness {
  const h: Harness = {
    module: undefined as unknown as Harness['module'],
    roster: roster(),
    receipts: [],
    authorized: [],
    reports: [],
    hostSlotChecks: [],
    retryDecisions: [],
    declined: [],
    accepted: [],
    closed: 0,
    rosterGuardCalls: 0,
    signals: [],
  }
  class FakeConsumer implements VaultClaustrumConsumer {
    constructor(options: VaultConsumerOptions) {
      h.options = options
    }
    snapshot() {
      return h.roster
    }
    async refresh() {
      return h.roster
    }
    start() {}
    async authorize(routeId: string, signal?: AbortSignal) {
      h.authorized.push(routeId)
      h.signals.push(signal)
      if (h.authorizeWait) return h.authorizeWait()
      const next = h.receipts.shift()
      if (!next) throw new Error('no receipt queued')
      return next
    }
    async reportFailure(
      attempt: VaultScopedReceipt,
      status: number,
      source: Reporter,
    ) {
      h.reports.push({ attempt, status, source })
    }
    async reportCondition() {
      return 'unsupported' as const
    }
    async clearCondition() {
      return 'unsupported' as const
    }
    async decline(routeId: string) {
      h.declined.push(routeId)
    }
    async accept(routeId: string) {
      h.accepted.push(routeId)
    }
    grantReach() {
      return undefined
    }
    close() {
      h.closed++
    }
  }
  h.module = {
    ClaustrumConsumer: FakeConsumer,
    // Retry only when the vault now serves a different record version of the
    // same credential and account (the library's `isScopedCredentialRotation`).
    decideScopedRetryAfter401(
      _site: string,
      served: VaultScopedReceipt,
      current: VaultScopedReceipt | undefined,
    ): current is VaultScopedReceipt {
      h.retryDecisions.push({ served, ...(current && { current }) })
      return (
        current !== undefined &&
        current.credentialId === served.credentialId &&
        current.accountIdentity === served.accountIdentity &&
        current.recordVersion !== served.recordVersion
      )
    },
    isDeclined(entries, credentialId, accountIdentity) {
      return entries.some(
        (entry) =>
          entry.credentialId === credentialId ||
          (entry.accountIdentity !== undefined &&
            entry.accountIdentity === accountIdentity),
      )
    },
    async mutateVaultRoster(_path, change) {
      h.rosterGuardCalls++
      const outcome = await change(h.roster, { assertOwned: async () => {} })
      expect(outcome.next).toBeUndefined()
      return outcome.result
    },
    async readVaultRoster() {
      return h.roster
    },
  }
  return h
}

const fakeFs: AntigravityVaultStateFs = {
  async withLock(_target, _options, fn) {
    return fn({ assertOwned: async () => {} })
  },
  async writeJsonAtomic(path, value, options) {
    await options?.beforeRename?.()
    await writeFile(path, JSON.stringify(value))
  },
}

let dir: string
let custodyActive: boolean
let errors: unknown[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agy-vault-source-'))
  custodyActive = true
  errors = []
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function source(h: Harness, withSidecar = true): AntigravityVaultAccountSource {
  return createAntigravityVaultAccountSource({
    claustrum: h.module,
    host: 'pi',
    rosterPath: join(dir, 'roster.json'),
    tokenPath: join(dir, 'token.json'),
    connect: () =>
      Promise.reject(new Error('the fake consumer never connects')),
    isCustodyActive: () => custodyActive,
    reporterSource: 'direct',
    ...(withSidecar
      ? { state: { path: join(dir, 'state.json'), fs: fakeFs } }
      : {}),
    onError: (error) => errors.push(error),
  })
}

function only<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1)
  return items[0] as T
}

function response(status: number): Response {
  return new Response(`status ${status}`, { status })
}

describe('vault account source construction', () => {
  it('distinguishes a missing sidecar configuration in single and batch commits', async () => {
    const src = source(harness(), false)
    const attribution = {
      routeId: 'pi:work',
      credentialId: 'credential-work',
      accountIdentity: 'identity-work',
      recordVersion: 1,
    }
    const update = () => undefined
    const expected = {
      kind: 'state-unavailable',
      reason: 'sidecar-not-configured',
    }
    await expect(src.commitState(attribution, update)).rejects.toMatchObject(
      expected,
    )
    await expect(
      src.commitStates([{ attribution, update }]),
    ).rejects.toMatchObject(expected)
  })

  it('fixes the Antigravity family, requires assertion and parses no tokens', () => {
    const h = harness()
    source(h)
    expect(h.options?.family).toEqual({
      refreshAdapter: 'antigravity',
      category: 'antigravity-native',
      apiKeys: false,
    })
    expect(h.options?.requireAssertion).toBe(true)
    expect(h.options && 'parseIdentity' in h.options).toBe(false)
  })

  it('lists only enabled, active, OAuth, claimed and undeclined rows', () => {
    const h = harness()
    h.roster = roster(
      [
        row(),
        row({ routeId: 'r-key', credentialId: 'k', credentialType: 'api_key' }),
        row({ routeId: 'r-off', credentialId: 'c2', enabled: false }),
        row({ routeId: 'r-cold', credentialId: 'c3', state: 'needs-login' }),
        row({ routeId: 'r-unclaimed', credentialId: 'c4', unclaimed: true }),
        row({
          routeId: 'r-none',
          credentialId: 'c5',
          accountIdentity: undefined,
        }),
        row({
          routeId: 'r-declined',
          credentialId: 'c6',
          accountIdentity: 'b',
        }),
      ],
      [{ credentialId: 'c6', accountIdentity: 'b' }],
    )
    expect(source(h).routes()).toEqual([
      {
        routeId: ROUTE,
        credentialId: CREDENTIAL,
        accountIdentity: ACCOUNT,
        label: 'Account A',
      },
    ])
  })
})

describe('per-send admission', () => {
  it('takes token and project of each send from that send’s own receipt', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    h.receipts.push(receipt(7))
    const admission = await src.admit(ref)
    expect(admission.accessToken).toBe('token-v7')
    expect(admission.projectId).toBe('project-v7')
    expect(admission.recordVersion).toBe(7)
    expect(admission.accountIdentity).toBe(ACCOUNT)
    expect(JSON.stringify(admission)).not.toContain('token-v7')
    expect({ ...admission }).not.toHaveProperty('accessToken')
  })

  it('authorizes again for every endpoint fallback and every 401 retry', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    const seen: { token: string; project: string }[] = []
    const dispatch = async (admission: VaultSendAdmission) => {
      seen.push({ token: admission.accessToken, project: admission.projectId })
      return response(seen.length === 1 ? 401 : 200)
    }
    // First request: its receipt (record version 1) gets a 401, the vault now
    // serves record version 2 of the same credential, and the retry succeeds.
    h.receipts.push(receipt(1), receipt(2))
    expect((await src.send(ref, dispatch, { site: 'model' })).status).toBe(200)
    // A second send attempt, as when the caller tries another endpoint, gets
    // its own receipt (the third one served).
    h.receipts.push(receipt(3))
    expect((await src.send(ref, dispatch, { site: 'model' })).status).toBe(200)
    expect(h.authorized).toEqual([ROUTE, ROUTE, ROUTE])
    expect(seen).toEqual([
      { token: 'token-v1', project: 'project-v1' },
      { token: 'token-v2', project: 'project-v2' },
      { token: 'token-v3', project: 'project-v3' },
    ])
    expect(h.reports).toEqual([])
  })

  it('refuses a receipt for another asserted account before dispatch', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    let dispatched = 0
    h.receipts.push(
      receipt(1, {
        assertedAccountIdentity: 'account-b',
        accountIdentity: 'account-b',
      }),
    )
    await expect(
      src.send(ref, async () => response(200 + dispatched++), {
        site: 'model',
      }),
    ).rejects.toMatchObject({ kind: 'identity-contradicted' })
    h.receipts.push(receipt(1, { assertedCredentialId: 'cred-other' }))
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'identity-contradicted',
    })
    expect(dispatched).toBe(0)
  })

  it('refuses a receipt whose identity the vault did not assert', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    h.receipts.push(
      receipt(1, {
        accountIdentitySource: 'expected',
        assertedAccountIdentity: undefined,
      }),
    )
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'identity-unasserted',
    })
  })

  it('refuses a receipt with no served project instead of using any other', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    h.receipts.push(receipt(1, { projectId: undefined }))
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'project-missing',
    })
    h.receipts.push(receipt(1, { projectId: '  ' }))
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'project-missing',
    })
  })

  it('refuses an API-key credential', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    h.receipts.push(receipt(1, { credentialType: 'api_key' }))
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'api-key-refused',
    })
  })
})

describe('served 401 reporting', () => {
  it('reports a 401 with the exact receipt when the vault has not rotated', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    const served = receipt(4)
    h.receipts.push(served, receipt(4))
    let calls = 0
    const result = await src.send(
      ref,
      async () => {
        calls++
        return response(401)
      },
      { site: 'model' },
    )
    expect(result.status).toBe(401)
    expect(calls).toBe(1)
    const report = only(h.reports)
    expect(report.attempt).toBe(served)
    expect(report.status).toBe(401)
    expect(report.source).toBe('direct')
  })

  it('reports a retried 401 against the newer receipt only', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    const newer = receipt(9)
    h.receipts.push(receipt(8), newer)
    await src.send(ref, async () => response(401), {
      site: 'quota',
      reporterSource: 'relay_status_field',
    })
    const report = only(h.reports)
    expect(report.attempt).toBe(newer)
    expect(report.attempt.recordVersion).toBe(9)
    expect(report.source).toBe('relay_status_field')
  })

  it('never reports other statuses as authentication failures', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    for (const status of [403, 429, 500]) {
      h.receipts.push(receipt(1))
      expect(
        (await src.send(ref, async () => response(status), { site: 'model' }))
          .status,
      ).toBe(status)
    }
    h.receipts.push(receipt(1))
    const admission = await src.admit(ref)
    expect(await src.reportServedStatus(admission, 403)).toBe(false)
    expect(h.reports).toEqual([])
    expect(h.authorized).toHaveLength(4)
  })

  it('reports an admission at most once and refuses admissions it did not issue', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    h.receipts.push(receipt(2))
    const admission = await src.admit(ref)
    expect(await src.reportServedStatus(admission, 401)).toBe(true)
    expect(await src.reportServedStatus(admission, 401)).toBe(false)
    expect(h.reports).toHaveLength(1)
    const forged = { ...admission, accessToken: 'x' } as VaultSendAdmission
    await expect(src.reportServedStatus(forged, 401)).rejects.toMatchObject({
      kind: 'not-issued',
    })
  })
})

describe('custody and decline fencing', () => {
  it('refuses before authorizing when custody is off', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    custodyActive = false
    await expect(src.admit(ref)).rejects.toMatchObject({ kind: 'not-active' })
    expect(h.authorized).toEqual([])
  })

  it('refuses a ref whose route was declined or rebound after selection', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    h.roster = roster([row()], [{ credentialId: CREDENTIAL }])
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'route-unavailable',
    })
    h.roster = roster([row({ accountIdentity: 'account-b' })])
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'route-unavailable',
    })
    h.roster = roster([])
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'route-unavailable',
    })
    expect(h.authorized).toEqual([])
  })

  it('passes decline and accept to the library and refuses everything after close', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    await src.decline(ref)
    await src.accept(ref)
    expect(h.declined).toEqual([ROUTE])
    expect(h.accepted).toEqual([ROUTE])
    src.close()
    src.close()
    expect(h.closed).toBe(1)
    expect(src.routes()).toEqual([])
    await expect(src.admit(ref)).rejects.toBeInstanceOf(
      AntigravityVaultSourceError,
    )
  })
})

describe('provider-state commits through the source', () => {
  it('writes credential-free state attributed to the served receipt', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    h.receipts.push(receipt(5), receipt(5))
    const admission = await src.admit(ref)
    const result = await src.commitState(src.attribution(admission), () => ({
      metadata: { addedAt: 1, lastUsed: 2, label: 'Main' },
    }))
    expect(result.status).toBe('written')
    const text = await readFile(join(dir, 'state.json'), 'utf8')
    expect(text).not.toContain('token-v5')
    expect(text).not.toContain('project-v5')
    expect(JSON.parse(text).accounts[ACCOUNT].observed).toEqual({
      routeId: ROUTE,
      credentialId: CREDENTIAL,
      recordVersion: 5,
    })
  })

  it('refuses a commit once the vault serves another record version', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    h.receipts.push(receipt(5), receipt(6))
    const admission = await src.admit(ref)
    let updates = 0
    await expect(
      src.commitState(src.attribution(admission), () => {
        updates++
        return { metadata: { addedAt: 1, lastUsed: 2 } }
      }),
    ).rejects.toMatchObject({
      kind: 'state-unavailable',
      reason: 'version-changed',
    })
    expect(updates).toBe(0)
    await expect(readFile(join(dir, 'state.json'), 'utf8')).rejects.toThrow()
  })

  it('refuses a commit whose fresh vault check asserts another account', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    h.receipts.push(
      receipt(5),
      receipt(5, {
        assertedAccountIdentity: 'account-b',
        accountIdentity: 'account-b',
      }),
    )
    const admission = await src.admit(ref)
    await expect(
      src.commitState(src.attribution(admission), () => ({
        metadata: { addedAt: 1, lastUsed: 2 },
      })),
    ).rejects.toMatchObject({ kind: 'identity-contradicted' })
  })
})

describe('cancellation', () => {
  for (const phase of ['admission', 'verification'] as const) {
    it(`aborts a pending vault ${phase} and ignores a late receipt`, async () => {
      const h = harness()
      const src = source(h)
      const ref = only(src.routes())
      h.receipts.push(receipt(5))
      const admission = await src.admit(ref)
      const entered = Promise.withResolvers<void>()
      const pendingReceipt = Promise.withResolvers<VaultScopedReceipt>()
      h.authorizeWait = () => {
        entered.resolve()
        return pendingReceipt.promise
      }
      const controller = new AbortController()
      let dispatched = 0
      let updated = 0
      const pending =
        phase === 'admission'
          ? src.send(
              ref,
              async () => {
                dispatched++
                return response(200)
              },
              { site: 'quota', signal: controller.signal },
            )
          : src.commitState(
              src.attribution(admission),
              () => {
                updated++
                return {
                  quota: {
                    schemaVersion: 1,
                    cachedQuota: {},
                    cachedQuotaUpdatedAt: 99,
                  },
                }
              },
              controller.signal,
            )
      await entered.promise
      controller.abort(new DOMException('canceled', 'AbortError'))
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(h.signals.at(-1)).toBe(controller.signal)
      pendingReceipt.resolve(receipt(5))
      await Promise.resolve()
      expect(dispatched).toBe(0)
      expect(updated).toBe(0)
      await expect(readFile(join(dir, 'state.json'), 'utf8')).rejects.toThrow()
    })
  }

  it('cancels the 401 body before retrying and passes the caller signal to the vault', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    h.receipts.push(receipt(1), receipt(2))
    let cancelled = false
    const first = new Response(
      new ReadableStream({
        cancel() {
          cancelled = true
        },
      }),
      { status: 401 },
    )
    const controller = new AbortController()
    let calls = 0
    const result = await src.send(
      ref,
      async () => (calls++ === 0 ? first : response(200)),
      { site: 'model', signal: controller.signal },
    )
    expect(result.status).toBe(200)
    expect(cancelled).toBe(true)
    expect(h.signals).toEqual([controller.signal, controller.signal])
  })

  it('does not retry an aborted send and still reports the served 401', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    const served = receipt(1)
    h.receipts.push(served, receipt(2))
    const controller = new AbortController()
    const result = await src.send(
      ref,
      async () => {
        controller.abort()
        return response(401)
      },
      { site: 'model', signal: controller.signal },
    )
    expect(result.status).toBe(401)
    expect(h.authorized).toHaveLength(1)
    expect(only(h.reports).attempt).toBe(served)
  })

  it('refuses an already aborted admission before asking the vault', async () => {
    const h = harness()
    const src = source(h)
    const [ref] = src.routes()
    if (!ref) throw new Error('no route')
    const controller = new AbortController()
    controller.abort(new Error('caller gave up'))
    await expect(src.admit(ref, controller.signal)).rejects.toThrow(
      'caller gave up',
    )
    expect(h.authorized).toEqual([])
  })
})

describe('genuine public common-auth modules', () => {
  it('binds the real ./claustrum and ./fs modules and refuses unknown routes without connecting', async () => {
    const claustrum = await loadCommonAuthClaustrum()
    const port: VaultClaustrumPort = claustrum
    const stateFs: AntigravityVaultStateFs = await loadCommonAuthFs()
    let connects = 0
    const src = createAntigravityVaultAccountSource({
      claustrum: port,
      host: 'opencode',
      rosterPath: join(dir, 'roster.json'),
      tokenPath: join(dir, 'token.json'),
      connect: () => {
        connects++
        return Promise.reject(new Error('no vault in tests'))
      },
      isCustodyActive: () => custodyActive,
      reporterSource: 'direct',
      state: { path: join(dir, 'state.json'), fs: stateFs },
    })
    expect(src.routes()).toEqual([])
    const ref = {
      routeId: ROUTE,
      credentialId: CREDENTIAL,
      accountIdentity: ACCOUNT,
      label: 'A',
    }
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'route-unavailable',
    })
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'route-unavailable',
    })
    expect(connects).toBe(0)
    src.close()
    await expect(src.admit(ref)).rejects.toMatchObject({ kind: 'closed' })
  })
})

// ---------------------------------------------------------------------------
// These tests load the library's own `./claustrum` and `./fs` modules, so the
// consumer's identity checks, roster file and file locks are the shipped
// code. Only the vault connection is replaced, by a local client that serves
// receipts the test controls.
// ---------------------------------------------------------------------------

type ScopedInventory = Awaited<ReturnType<VaultScopedClient['listScoped']>>
type ScopedRow = ScopedInventory['rows'][number]
type ServedCredential = Awaited<ReturnType<VaultScopedClient['getScoped']>>
type GetScopedInput = Parameters<VaultScopedClient['getScoped']>[0]
type ReportInput = Parameters<VaultScopedClient['reportAuthFailureScoped']>[0]
type ConditionReport = Parameters<
  NonNullable<VaultScopedClient['reportCondition']>
>[0]
type ConditionClear = Parameters<
  NonNullable<VaultScopedClient['clearCondition']>
>[0]

const ENROLLMENT_TOKEN = 'ab'.repeat(32)
const SILENT = { warn() {}, debug() {} }

interface LocalVault {
  rows: ScopedRow[]
  undecodableRows?: string[]
  served: ServedCredential[]
  gets: GetScopedInput[]
  reports: ReportInput[]
  conditionReports: ConditionReport[]
  conditionClears: ConditionClear[]
  listTokens: (string | undefined)[]
  closed: number
  /** When this promise is set, `getScoped` waits for it before answering. */
  hold?: Promise<void>
  refusal?: Error
}

function vaultRow(overrides: Partial<ScopedRow> = {}): ScopedRow {
  return {
    id: CREDENTIAL,
    categories: ['antigravity-native'],
    credentialType: 'oauth',
    serves: [],
    providerIds: [],
    refreshAdapter: 'antigravity',
    state: 'active',
    recordVersion: 1,
    operations: ['read'],
    createdAtMs: null,
    accountId: ACCOUNT,
    ...overrides,
  }
}

function servedCredential(
  version: number,
  overrides: Partial<ServedCredential> = {},
): ServedCredential {
  return {
    material: `test-access-v${version}`,
    recordVersion: version,
    expiresAtMs: Date.now() + 3_600_000,
    credentialId: CREDENTIAL,
    projectId: `test-project-v${version}`,
    accountId: ACCOUNT,
    ...overrides,
  }
}

function localVault(rows: ScopedRow[] = [vaultRow()]): LocalVault {
  return {
    rows,
    served: [],
    gets: [],
    reports: [],
    conditionReports: [],
    conditionClears: [],
    listTokens: [],
    closed: 0,
  }
}

async function realSource(vault: LocalVault, hosted = false) {
  const claustrum = await loadCommonAuthClaustrum()
  const fs = await loadCommonAuthFs()
  const tokenPath = join(dir, 'enrollment-token.json')
  if (!hosted)
    await writeFile(
      tokenPath,
      JSON.stringify({ token: ENROLLMENT_TOKEN, token_generation: 1 }),
      { mode: 0o600 },
    )
  const client: VaultScopedClient = {
    async listScoped(enrollmentToken) {
      vault.listTokens.push(enrollmentToken)
      return {
        view: JSON.stringify(
          vault.rows.map((entry) => [entry.id, entry.state, entry.accountId]),
        ),
        rows: vault.rows,
        ...(vault.undecodableRows && {
          undecodableRows: vault.undecodableRows,
        }),
        grants: undefined,
        grantTuples: undefined,
      }
    },
    async getScoped(input) {
      vault.gets.push(input)
      if (vault.hold) await vault.hold
      if (vault.refusal) throw vault.refusal
      const next = vault.served.shift()
      if (!next) throw new Error('no served credential queued')
      return next
    },
    async reportAuthFailureScoped(input) {
      vault.reports.push(input)
    },
    async reportCondition(input) {
      vault.conditionReports.push(input)
    },
    async clearCondition(input) {
      vault.conditionClears.push(input)
      return true
    },
    close() {
      vault.closed++
    },
  }
  const rosterPath = join(dir, 'roster.json')
  const relay = createVaultHostRelay(() => ({ ...client }))
  const hostAccessor = mock((pluginId: string) => {
    expect(pluginId).toBe('antigravity-auth')
    return relay.accessor(pluginId)
  })
  if (hosted)
    Object.defineProperty(globalThis, Symbol.for('cortexkit.vault'), {
      configurable: true,
      value: hostAccessor,
    })
  const src = createAntigravityVaultAccountSource({
    claustrum,
    host: 'pi',
    rosterPath,
    tokenPath,
    connect: async () => client,
    isCustodyActive: () => custodyActive,
    reporterSource: 'direct',
    state: { path: join(dir, 'state.json'), fs },
    logger: SILENT,
    onError: (error) => errors.push(error),
  })
  await src.refresh()
  const [ref] = src.routes()
  if (!ref) throw new Error('the real roster produced no route')
  return {
    src,
    ref,
    claustrum,
    rosterPath,
    tokenPath,
    client,
    hostAccessor,
    relay,
  }
}

describe('real public consumer with a local vault transport', () => {
  it('pauses a named undecodable vault row and keeps its sign-in through a clean relist', async () => {
    const vault = localVault()
    const { src, ref } = await realSource(vault)
    try {
      vault.served.push(servedCredential(1))
      const original = await src.admit(ref)
      expect(original.fromKeptReceipt).not.toBe(true)

      vault.rows = []
      vault.undecodableRows = [`${CREDENTIAL}: invalid_response`]
      const partial = await src.refresh()
      expect(partial?.complete).toBe(false)
      expect(partial?.rows).toMatchObject([
        { routeId: ref.routeId, credentialId: CREDENTIAL, stale: true },
      ])
      expect(src.routes()).toEqual([])
      await expect(src.admit(ref)).rejects.toMatchObject({
        kind: 'route-unavailable',
      })
      expect(vault.gets).toHaveLength(1)

      vault.rows = [vaultRow()]
      delete vault.undecodableRows
      expect((await src.refresh())?.complete).toBe(true)
      expect(src.routes()).toEqual([ref])
      vault.refusal = Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      })
      const recovered = await src.admit(ref)
      expect(recovered.fromKeptReceipt).toBe(true)
      expect(recovered.accessToken).toBe(original.accessToken)
      expect(vault.gets).toHaveLength(2)
    } finally {
      src.close()
    }
  })

  it('rejects an index-only undecodable vault row without changing the roster or kept sign-in', async () => {
    const vault = localVault()
    const { src, ref, rosterPath } = await realSource(vault)
    try {
      vault.served.push(servedCredential(1))
      const original = await src.admit(ref)
      const rosterBefore = await readFile(rosterPath, 'utf8')

      vault.rows = []
      vault.undecodableRows = ['row 0: invalid_response']
      await expect(src.refresh()).rejects.toMatchObject({
        kind: 'invalid-state',
      })
      expect(await readFile(rosterPath, 'utf8')).toBe(rosterBefore)
      expect(src.routes()).toEqual([ref])

      vault.refusal = Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      })
      const kept = await src.admit(ref)
      expect(kept.fromKeptReceipt).toBe(true)
      expect(kept.accessToken).toBe(original.accessToken)
    } finally {
      src.close()
    }
  })

  for (const hosted of [false, true]) {
    it(`forwards login conditions with the served record versions in ${hosted ? 'host' : 'standalone vault'} mode`, async () => {
      await withVaultHost(
        hosted ? 'thalamus' : undefined,
        undefined,
        async () => {
          const vault = localVault([
            vaultRow({
              condition: {
                reason: 'provider_verification_required',
                sinceMs: 123,
              },
            }),
          ])
          const { src, ref } = await realSource(vault, hosted)
          try {
            vault.served.push(servedCredential(5), servedCredential(6))
            const old = await src.admit(ref)
            const current = await src.admit(ref)
            const condition = {
              reason: 'provider_verification_required',
              providerStatus: 403,
              actionUrl: 'https://accounts.google.com/verify',
            } as const
            expect(await src.reportCondition(old, condition)).toBe('reported')
            expect(await src.clearCondition(current)).toBe('reported')
            const enrollment = hosted ? '' : ENROLLMENT_TOKEN
            expect(vault.conditionReports).toEqual([
              {
                ...condition,
                credentialId: CREDENTIAL,
                recordVersion: 5,
                enrollmentToken: enrollment,
              },
            ])
            expect(vault.conditionClears).toEqual([
              {
                credentialId: CREDENTIAL,
                recordVersion: 6,
                enrollmentToken: enrollment,
              },
            ])
          } finally {
            await src.dispose()
          }
        },
      )
    })
  }

  it('[hosted] serves receipts and reports the final unauthorized send to the same client without native files', async () => {
    await withVaultHost('thalamus', undefined, async () => {
      const vault = localVault()
      const { src, ref, hostAccessor, relay } = await realSource(vault, true)
      try {
        expect(vault.listTokens).toEqual([''])
        vault.served.push(servedCredential(5), servedCredential(5))
        const sent = await src.send(
          ref,
          async (admission) => {
            expect(admission.accessToken).toBe('test-access-v5')
            return response(401)
          },
          { site: 'model' },
        )
        expect(sent.status).toBe(401)
        expect(vault.reports).toHaveLength(1)
        expect(vault.reports[0]?.recordVersion).toBe(5)
        expect(hostAccessor).toHaveBeenCalledTimes(1)
        expect(await readdir(dir)).toEqual(['roster.json'])
      } finally {
        await src.dispose()
      }
      expect(relay.calls.map((call) => call.closes)).toEqual([1])
      expect(vault.closed).toBe(1)
      await src.dispose()
      expect(relay.calls.map((call) => call.closes)).toEqual([1])
    })
  })
  it('routes only the Antigravity OAuth record and never an API key', async () => {
    const vault = localVault([
      vaultRow(),
      vaultRow({
        id: 'key-1',
        credentialType: 'api_key',
        refreshAdapter: undefined,
        accountId: 'account-k',
      }),
      vaultRow({ id: 'other-1', refreshAdapter: 'anthropic', accountId: 'x' }),
    ])
    const { src, ref } = await realSource(vault)
    expect(src.routes()).toHaveLength(1)
    expect(ref.credentialId).toBe(CREDENTIAL)
    expect(ref.accountIdentity).toBe(ACCOUNT)
    expect(ref.routeId.startsWith('vault:')).toBe(true)
    expect(vault.listTokens).toEqual([ENROLLMENT_TOKEN])
    src.close()
    expect(vault.closed).toBe(1)
  })

  it('refuses a matching gateway row for the category family and classifying family', async () => {
    const vault = localVault([
      vaultRow({ authMethod: 'gateway' }),
      vaultRow({
        id: 'legacy',
        accountId: 'legacy-account',
        authMethod: 'antigravity',
      }),
    ])
    const { src, claustrum, tokenPath, client } = await realSource(vault)
    try {
      expect(src.routes()).toEqual([
        expect.objectContaining({
          credentialId: 'legacy',
          accountIdentity: 'legacy-account',
        }),
      ])

      const category = new claustrum.ClaustrumScopedCustody({
        tokenPath,
        client: { ...client },
        family: ANTIGRAVITY_VAULT_FAMILY,
        logger: SILENT,
      })
      try {
        const inventory = await category.discover()
        expect(inventory.refused).toEqual([
          { credentialId: CREDENTIAL, code: 'unknown-auth-method' },
        ])
      } finally {
        await category.dispose()
      }

      const classify = mock(() => ({ kind: 'mine' as const, member: 'google' }))
      const custody = new claustrum.ClaustrumScopedCustody({
        tokenPath,
        client: { ...client },
        family: { category: 'antigravity-native', refusalCodes: [], classify },
        logger: SILENT,
      })
      try {
        const inventory = await custody.discover()
        expect(
          inventory.credentials.map((entry) => entry.credentialId),
        ).toEqual(['legacy'])
        expect(inventory.refused).toEqual([
          { credentialId: CREDENTIAL, code: 'unknown-auth-method' },
        ])
        expect(classify).toHaveBeenCalledTimes(1)
      } finally {
        await custody.dispose()
      }
    } finally {
      await src.dispose()
    }
  })

  it('serves OAuth rows with no auth method or the antigravity method', async () => {
    const vault = localVault([
      vaultRow(),
      vaultRow({
        id: 'native',
        accountId: 'native-account',
        authMethod: 'antigravity',
      }),
    ])
    const { src } = await realSource(vault)
    try {
      const routes = src.routes()
      expect(routes.map((route) => route.credentialId).sort()).toEqual([
        CREDENTIAL,
        'native',
      ])
      for (const ref of routes) {
        vault.served.push(
          servedCredential(1, {
            credentialId: ref.credentialId,
            accountId: ref.accountIdentity,
          }),
        )
        const sent = await src.send(
          ref,
          async (admission) => {
            expect(admission.accessToken).toBe('test-access-v1')
            return response(200)
          },
          { site: 'model' },
        )
        expect(sent.status).toBe(200)
      }
      expect(vault.gets.map((entry) => entry.credentialId).sort()).toEqual([
        CREDENTIAL,
        'native',
      ])
    } finally {
      await src.dispose()
    }
  })

  it('ignores an installed vault host accessor without the marker for discovery and send', async () => {
    const key = Symbol.for('cortexkit.vault')
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    const accessor = mock(() => {
      throw new Error('unmarked host accessor must not be called')
    })
    expect(process.env.CORTEXKIT_VAULT_HOST).toBeUndefined()
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: accessor,
    })
    let src: AntigravityVaultAccountSource | undefined
    try {
      const vault = localVault()
      const real = await realSource(vault)
      src = real.src
      expect(vault.listTokens).toEqual([ENROLLMENT_TOKEN])
      vault.served.push(servedCredential(1))
      const sent = await src.send(
        real.ref,
        async (admission) => {
          expect(admission.accessToken).toBe('test-access-v1')
          return response(200)
        },
        { site: 'model' },
      )
      expect(sent.status).toBe(200)
      expect(vault.gets).toHaveLength(1)
      expect(vault.gets[0]?.enrollmentToken).toBe(ENROLLMENT_TOKEN)
      expect(accessor).not.toHaveBeenCalled()
    } finally {
      src?.close()
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  it('keeps serving the last-good receipt after route_busy without reading local accounts', async () => {
    const store = await loadCommonAuthStore()
    const localAccounts = spyOn(store, 'openPoolStore').mockImplementation(
      () => {
        throw new Error('Vault sends must not open local account storage')
      },
    )
    const vault = localVault()
    let src: AntigravityVaultAccountSource | undefined
    try {
      const real = await realSource(vault)
      src = real.src
      const { ref, claustrum } = real
      vault.served.push(servedCredential(1))
      const admissions: VaultSendAdmission[] = []
      const dispatch = async (admission: VaultSendAdmission) => {
        admissions.push(admission)
        return response(200)
      }
      expect((await src.send(ref, dispatch, { site: 'model' })).status).toBe(
        200,
      )
      vault.refusal = new claustrum.ClaustrumCredentialError(
        'route_busy',
        'transient',
        'retry',
      )
      for (let attempt = 0; attempt < 2; attempt++)
        expect((await src.send(ref, dispatch, { site: 'model' })).status).toBe(
          200,
        )
      expect(admissions.map((admission) => admission.fromKeptReceipt)).toEqual([
        undefined,
        true,
        true,
      ])
      for (const admission of admissions)
        expect({
          token: admission.accessToken,
          project: admission.projectId,
          version: admission.recordVersion,
        }).toEqual({
          token: 'test-access-v1',
          project: 'test-project-v1',
          version: 1,
        })
      // The busy refusal latches the outage, so the next send needs no vault read.
      expect(vault.gets).toHaveLength(2)
      expect(vault.reports).toEqual([])
      expect(localAccounts).not.toHaveBeenCalled()
    } finally {
      src?.close()
      localAccounts.mockRestore()
    }
  })

  it('serves every physical send from its own fresh receipt', async () => {
    const vault = localVault()
    const { src, ref } = await realSource(vault)
    vault.served.push(
      servedCredential(1),
      servedCredential(2),
      servedCredential(3),
    )
    const seen: string[] = []
    let calls = 0
    const dispatch = async (admission: VaultSendAdmission) => {
      seen.push(
        `${admission.accessToken}|${admission.projectId}|${admission.recordVersion}`,
      )
      return response(calls++ === 0 ? 401 : 200)
    }
    expect((await src.send(ref, dispatch, { site: 'model' })).status).toBe(200)
    expect((await src.send(ref, dispatch, { site: 'model' })).status).toBe(200)
    expect(seen).toEqual([
      'test-access-v1|test-project-v1|1',
      'test-access-v2|test-project-v2|2',
      'test-access-v3|test-project-v3|3',
    ])
    expect(vault.gets).toHaveLength(3)
    for (const input of vault.gets)
      expect(input).toEqual({
        credentialId: CREDENTIAL,
        enrollmentToken: ENROLLMENT_TOKEN,
        minTtlMs: 300_000,
      })
    expect(vault.reports).toEqual([])
  })

  it('reports a served 401 with the exact record version that send used', async () => {
    const vault = localVault()
    const { src, ref } = await realSource(vault)
    vault.served.push(servedCredential(5), servedCredential(5))
    let calls = 0
    const result = await src.send(
      ref,
      async () => {
        calls++
        return response(401)
      },
      { site: 'model' },
    )
    expect(result.status).toBe(401)
    expect(calls).toBe(1)
    expect(vault.reports).toEqual([
      {
        credentialId: CREDENTIAL,
        enrollmentToken: ENROLLMENT_TOKEN,
        providerStatus: 401,
        recordVersion: 5,
        reporterSource: 'direct',
      },
    ])
  })

  it('keeps a stale admission’s 401 on its own version and reports nothing else', async () => {
    const vault = localVault()
    const { src, ref } = await realSource(vault)
    vault.served.push(servedCredential(1), servedCredential(2))
    const stale = await src.admit(ref)
    const fresh = await src.admit(ref)
    expect(await src.reportServedStatus(fresh, 403)).toBe(false)
    expect(await src.reportServedStatus(fresh, 500)).toBe(false)
    expect(await src.reportServedStatus(stale, 401)).toBe(true)
    expect(await src.reportServedStatus(stale, 401)).toBe(false)
    expect(vault.reports.map((report) => report.recordVersion)).toEqual([1])
  })

  it('refuses a served credential that asserts another account or no account', async () => {
    const vault = localVault()
    const { src, ref } = await realSource(vault)
    let dispatched = 0
    const dispatch = async () => {
      dispatched++
      return response(200)
    }
    vault.served.push(servedCredential(1, { accountId: 'account-b' }))
    await expect(
      src.send(ref, dispatch, { site: 'model' }),
    ).rejects.toMatchObject({ kind: 'identity-changed' })
    vault.served.push(servedCredential(1, { accountId: undefined }))
    await expect(
      src.send(ref, dispatch, { site: 'model' }),
    ).rejects.toMatchObject({ kind: 'identity-unasserted' })
    vault.served.push(servedCredential(1, { credentialId: undefined }))
    await expect(
      src.send(ref, dispatch, { site: 'model' }),
    ).rejects.toMatchObject({ kind: 'identity-unasserted' })
    vault.served.push(servedCredential(1, { projectId: undefined }))
    await expect(
      src.send(ref, dispatch, { site: 'model' }),
    ).rejects.toMatchObject({ kind: 'project-missing' })
    expect(dispatched).toBe(0)
  })

  it('refuses before fetching a credential once another process declines the account', async () => {
    const vault = localVault()
    const { src, ref, claustrum, rosterPath } = await realSource(vault)
    await claustrum.declineVaultRoute(rosterPath, ref.routeId)
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'route-declined',
    })
    await src.accept(ref)
    vault.served.push(servedCredential(1))
    expect((await src.admit(ref)).recordVersion).toBe(1)
    await src.decline(ref)
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'route-unavailable',
    })
    expect(vault.gets).toHaveLength(1)
  })

  it('stops routing an account the vault no longer names or that moved to another account', async () => {
    const vault = localVault()
    const { src, ref } = await realSource(vault)
    vault.rows = [vaultRow({ accountId: undefined })]
    await src.refresh()
    expect(src.routes()).toEqual([])
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'route-unavailable',
    })
    vault.rows = [vaultRow({ accountId: 'account-b' })]
    await src.refresh()
    const [moved] = src.routes()
    expect(moved?.accountIdentity).toBe('account-b')
    expect(moved?.routeId).not.toBe(ref.routeId)
    await expect(src.admit(ref)).rejects.toMatchObject({
      kind: 'route-unavailable',
    })
    expect(vault.gets).toEqual([])
  })

  it('abandons a credential fetch when the caller aborts and never dispatches', async () => {
    const vault = localVault()
    const { src, ref } = await realSource(vault)
    let release = () => {}
    vault.hold = new Promise((resolve) => {
      release = resolve
    })
    vault.served.push(servedCredential(1))
    const controller = new AbortController()
    let dispatched = 0
    const pending = src.send(
      ref,
      async () => {
        dispatched++
        return response(200)
      },
      { site: 'model', signal: controller.signal },
    )
    while (vault.gets.length === 0) await new Promise((r) => setTimeout(r, 1))
    controller.abort(new Error('caller gave up'))
    await expect(pending).rejects.toThrow('caller gave up')
    release()
    expect(dispatched).toBe(0)
  })

  it('commits provider state only while the vault still serves the attributed version', async () => {
    const vault = localVault()
    const { src, ref } = await realSource(vault)
    vault.served.push(servedCredential(3), servedCredential(3))
    const admission = await src.admit(ref)
    const attribution = src.attribution(admission)
    const written = await src.commitState(attribution, () => ({
      metadata: { addedAt: 1, lastUsed: 2, label: 'Real' },
    }))
    expect(written.status).toBe('written')
    const text = await readFile(join(dir, 'state.json'), 'utf8')
    expect(text).not.toContain('test-access')
    expect(text).not.toContain('test-project')
    vault.served.push(servedCredential(4))
    await expect(
      src.commitState(attribution, () => ({
        metadata: { addedAt: 1, lastUsed: 9 },
      })),
    ).rejects.toMatchObject({ kind: 'state-unavailable' })
    expect(await readFile(join(dir, 'state.json'), 'utf8')).toBe(text)
    expect(vault.gets).toHaveLength(3)
  })

  it('refuses attributions with a boolean, string or fractional version or extra fields', async () => {
    const vault = localVault()
    const { src, ref } = await realSource(vault)
    vault.served.push(servedCredential(3))
    const attribution = src.attribution(await src.admit(ref))
    const bad: unknown[] = [
      { ...attribution, recordVersion: true },
      { ...attribution, recordVersion: '3' },
      { ...attribution, recordVersion: 3.5 },
      { ...attribution, recordVersion: -1 },
      { ...attribution, projectId: 'test-project-v3' },
      Object.create(attribution),
    ]
    for (const value of bad)
      await expect(
        src.commitState(value as typeof attribution, () => ({
          metadata: { addedAt: 1, lastUsed: 2 },
        })),
      ).rejects.toMatchObject({ kind: 'invalid-attribution' })
    expect(vault.gets).toHaveLength(1)
  })

  // Pi's session shutdown and OpenCode's disposal await custody.dispose() so
  // work already started can finish. The enrollment token read that precedes
  // each vault call is part of that work: disposal must wait for it, and the
  // read's caller must then see a closed custody instead of reaching the vault.
  it('waits for an in-flight enrollment token read when custody is disposed', async () => {
    const vault = localVault()
    const { src, claustrum, client } = await realSource(vault)
    await src.dispose()
    const listsBefore = vault.listTokens.length
    const closedBefore = vault.closed
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let reads = 0
    const custody = new claustrum.ClaustrumScopedCustody({
      client: { ...client },
      family: ANTIGRAVITY_VAULT_FAMILY,
      logger: SILENT,
      readToken: async () => {
        reads++
        await held
        return { token: ENROLLMENT_TOKEN, token_generation: 1 }
      },
    })
    const discovering = custody.discover()
    discovering.catch(() => {})
    while (reads === 0) await new Promise((r) => setTimeout(r, 1))

    const onTimeout = mock((_count: number) => {})
    let disposed = false
    const disposing = custody.dispose(onTimeout).then(() => {
      disposed = true
    })
    // Disposal gives in-flight work up to two seconds to finish, so a short
    // wait must still find it waiting.
    await new Promise((r) => setTimeout(r, 50))
    expect(disposed).toBe(false)

    release()
    await disposing
    expect(disposed).toBe(true)
    expect(onTimeout).not.toHaveBeenCalled()
    await expect(discovering).rejects.toMatchObject({ kind: 'closed' })
    // The read finished after disposal, so the vault is never listed with it.
    expect(vault.listTokens).toHaveLength(listsBefore)
    expect(vault.closed).toBe(closedBefore + 1)
  })
})

describe('Claustrum connection-file path', () => {
  const ENV_KEYS = [
    'SUBC_CONNECTION_FILE',
    'CLAUSTRUM_SUBC_CONNECTION',
    'XDG_RUNTIME_DIR',
    'HOME',
  ] as const
  let saved: Partial<Record<(typeof ENV_KEYS)[number], string>>

  beforeEach(() => {
    saved = {}
    for (const key of ENV_KEYS) {
      if (process.env[key] !== undefined) saved[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('resolves through the client: explicit, then environment, then its default', async () => {
    process.env.HOME = dir
    process.env.XDG_RUNTIME_DIR = dir
    const runtimeFile = join(dir, 'subc-connection.json')
    await writeFile(runtimeFile, '{}')
    expect(
      await resolveClaustrumConnectionPath(join(dir, 'explicit.json')),
    ).toBe(join(dir, 'explicit.json'))
    expect(await resolveClaustrumConnectionPath()).toBe(runtimeFile)
    process.env.CLAUSTRUM_SUBC_CONNECTION = join(dir, 'claustrum.json')
    expect(await resolveClaustrumConnectionPath()).toBe(
      join(dir, 'claustrum.json'),
    )
    process.env.SUBC_CONNECTION_FILE = join(dir, 'subc.json')
    expect(await resolveClaustrumConnectionPath()).toBe(join(dir, 'subc.json'))
  })

  it('does not load the client package until the path is resolved', async () => {
    const source = fileURLToPath(
      new URL('./vault-account-source.ts', import.meta.url),
    )
    const probe = join(dir, 'lazy-probe.ts')
    await writeFile(
      probe,
      `import { plugin } from 'bun'
let loads = 0
plugin({
  name: 'count-claustrum-client',
  setup(build) {
    build.onLoad({ filter: /claustrum-client[\\/]dist[\\/]index\\.js$/ }, async (args) => {
      loads++
      return { contents: await Bun.file(args.path).text(), loader: 'js' }
    })
  },
})
const core = await import(${JSON.stringify(source)})
const before = loads
const path = await core.resolveClaustrumConnectionPath('/explicit/connection.json')
console.log(JSON.stringify({ before, after: loads, path }))
`,
    )
    const child = Bun.spawn([process.execPath, probe], {
      cwd: dir,
      env: process.env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(stderr).toBe('')
    expect(code).toBe(0)
    expect(JSON.parse(stdout)).toEqual({
      before: 0,
      after: 1,
      path: '/explicit/connection.json',
    })
  })
})
