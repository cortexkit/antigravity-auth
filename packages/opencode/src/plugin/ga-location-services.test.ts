/**
 * GA location services. Account state and dialog commands run against a
 * small in-memory repository that keeps exact row refs (id, credential
 * epoch, identity) the way the real one does; the credential refresh runs
 * against a genuine repository on the public store in a disposable
 * directory, with a deterministic token exchange. No network or host.
 */

import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  AccountManager,
  AccountRepositoryError,
  type AccountRepositoryRead,
  type AccountRow,
  AntigravityVaultSourceError,
  type AntigravityVaultStateUpdate,
  createAccountRepositoryFactory,
  createQuotaManager,
  initializeFreshAccountStore,
  loadCommonAuthCommands,
  loadCommonAuthStoreModules,
  type RowRef,
  readAccountStoreAdmission,
  sameRowRef,
  type VaultProviderStateFile,
  type VaultStateAttribution,
} from '@cortexkit/antigravity-auth-core'
import {
  ENGINE_REFUSALS,
  responseRefusal,
} from '@cortexkit/antigravity-auth-core/engine'

import { withVaultHost } from '../../../../test/support/vault-host.ts'
import { vaultWaitClock } from '../../../../test/support/vault-wait-clock.test.ts'
import {
  keptReceipts,
  outageVault,
} from '../../../core/src/__fixtures__/vault-outage.ts'
import { placeholderSecret } from '../common-auth-embedded/opencode2/index.js'
import {
  ANTIGRAVITY_ENDPOINT_PROD,
  ANTIGRAVITY_QUOTA_ENDPOINT,
} from '../constants'
import type {
  GaBridgeJob,
  GaHttpRequestEvent,
  GaLocationServices,
  GaPluginOverrides,
  GaSendInput,
  HarnessAccountsObservation,
} from '../ga/server/index.ts'
import {
  createGaRpcActivation,
  GaRequestOwnership,
  type GaRpcActivation,
  rewriteGaHttpRequest,
  startGaLoopbackBridge,
} from '../ga/server/index.ts'
import { NO_QUOTA_READING, quotaReadingParts } from '../quota-presentation.ts'
import { redactAccountForSidebar } from '../sidebar-state.ts'
import { createLocalAccountCredentials } from './accounts.ts'
import { BackgroundQuotaRefresh } from './background-quota-refresh.ts'
import type { LocationDebug } from './debug.ts'
import {
  createOperatorSettingsRegistry,
  emptyOperatorSettings,
  type OperatorSettings,
} from './operator-settings.ts'
import { createStoreQuotaService } from './quota.ts'
import { AgySessionRegistry } from './session-context.ts'
import {
  createLocationRuntime,
  createMemoryQuotaSnapshots,
  type LocationRuntime,
} from './shared/runtime.ts'
import { createVaultAccountPool } from './shared/vault-request-credentials.ts'
import { createOpenCodeVaultCustody } from './vault-custody'

// The smallest quota summary with a pool the plugin knows. A summary with no
// known pool now counts as a failed read and triggers the model-list fallback
// (issue #91), so tests that only need a successful summary send use this.
const RECOGNIZED_QUOTA_SUMMARY_JSON =
  '{"groups":[{"displayName":"Gemini Models","buckets":[{"bucketId":"gemini-weekly","displayName":"Weekly Limit","window":"weekly","remainingFraction":0.5,"resetTime":"2099-01-01T00:00:00Z"}]}]}'

const activeCases = new Set<GaTestCase>()

/** Bun timeouts leave test promises running; afterEach drains owned work before releasing global paths. */
class GaTestCase {
  private readonly controllers = new Set<AbortController>()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly cleanup: (() => Promise<void>)[] = []
  private readonly cancelled = new DOMException(
    'GA test case closed',
    'AbortError',
  )
  private closing = false
  private closed?: Promise<void>

  defer(cleanup: () => Promise<void>) {
    this.check()
    this.cleanup.push(cleanup)
  }

  controller() {
    this.check()
    const controller = new AbortController()
    this.controllers.add(controller)
    return controller
  }

  check() {
    if (this.closing) throw this.cancelled
  }

  track<T>(work: () => Promise<T>): Promise<T> {
    this.check()
    const pending = Promise.resolve().then(() => {
      this.check()
      return work()
    })
    this.pending.add(pending)
    void pending.then(
      () => this.pending.delete(pending),
      () => this.pending.delete(pending),
    )
    return pending
  }

  async step<T>(work: () => Promise<T>): Promise<T> {
    const result = await this.track(work)
    this.check()
    return result
  }

  async wait<T>(pending: Promise<T>): Promise<T> {
    const controller = this.controller()
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(controller.signal.reason)
    controller.signal.addEventListener('abort', abort, { once: true })
    try {
      return await Promise.race([pending, cancelled.promise])
    } finally {
      controller.signal.removeEventListener('abort', abort)
    }
  }

  close(): Promise<void> {
    if (this.closed) return this.closed
    this.closing = true
    for (const controller of this.controllers) controller.abort(this.cancelled)
    this.closed = (async () => {
      const errors: unknown[] = []
      while (this.pending.size > 0) {
        const results = await Promise.allSettled([...this.pending])
        for (const result of results) {
          // A timeout is already red; cancellation merely stops its continuation.
          if (result.status === 'rejected' && result.reason !== this.cancelled)
            errors.push(result.reason)
        }
      }
      for (const cleanup of this.cleanup.reverse()) {
        try {
          await cleanup()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length)
        throw new AggregateError(errors, 'GA test case cleanup failed')
    })()
    return this.closed
  }
}

function ownedIt(
  name: string,
  work: (scope: GaTestCase) => Promise<void>,
  timeout?: number,
) {
  it(
    name,
    () => {
      const scope = new GaTestCase()
      activeCases.add(scope)
      return scope.track(() => work(scope))
    },
    timeout,
  )
}

afterEach(async () => {
  for (const scope of activeCases) {
    try {
      await scope.close()
    } finally {
      activeCases.delete(scope)
    }
  }
})

let environmentOwner: GaTestCase | undefined

function caseEnvironment(
  scope: GaTestCase,
  prefix: string,
  dispose: () => Promise<void>,
) {
  let root: string | undefined
  let previous:
    | { OPENCODE_CONFIG_DIR?: string; XDG_CONFIG_HOME?: string }
    | undefined
  // Register before creating files, changing globals, or starting asynchronous setup.
  scope.defer(async () => {
    try {
      await dispose()
    } finally {
      if (environmentOwner === scope && previous) {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        environmentOwner = undefined
      }
      if (root) rmSync(root, { recursive: true, force: true })
    }
  })
  if (environmentOwner)
    throw new Error(
      'A previous GA test case still owns the configuration paths',
    )
  root = mkdtempSync(join(tmpdir(), prefix))
  root = realpathSync(root)
  previous = {
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  }
  environmentOwner = scope
  process.env.OPENCODE_CONFIG_DIR = join(root, 'config')
  process.env.XDG_CONFIG_HOME = join(root, 'xdg')
  return root
}

const realCore = await import('@cortexkit/antigravity-auth-core')
const lifetimeControl = process.env.ANTIGRAVITY_GA_TEST_LIFETIME
let failedSetupRoot: string | undefined
const initializeStore = realCore.initializeFreshAccountStore
const networkCalls: {
  url: string
  init?: RequestInit
  options?: import('@cortexkit/antigravity-auth-core').AgyTransportOptions
}[] = []
function terminalResponse() {
  return new Response(
    'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"transport reached"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}}}\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )
}
mock.module('@cortexkit/antigravity-auth-core', () => ({
  ...realCore,
  ...(lifetimeControl === 'setup'
    ? {
        initializeFreshAccountStore: async (
          ...args: Parameters<typeof initializeStore>
        ) => {
          const result = await initializeStore(...args)
          if (!failedSetupRoot) {
            failedSetupRoot = dirname(dirname(args[1].legacyPath))
            throw new Error('injected setup failure')
          }
          return result
        },
      }
    : {}),
  fetchWithAgyCliTransport: (
    url: string,
    init?: RequestInit,
    options?: import('@cortexkit/antigravity-auth-core').AgyTransportOptions,
  ) => {
    networkCalls.push({ url, init, options })
    return Promise.resolve(terminalResponse())
  },
}))

const {
  accessBlockOf,
  authorizeGaQuotaCheck,
  createGaAccountStateSource,
  createGaFetchAccountQuota,
  createGaHostSlotReader,
  createGaJobExecutor,
  createGaLocalCredentials,
  createGaLocalRequestPipeline,
  createGaLocationServices,
  createGaLocationServicesFactory,
  createGaMenuCommandService,
  createGaReauthorize,
  createGaRouteBook,
  createGaRuntimeCollaborators,
  createGaSelectorRegistry,
  createGaVaultRequestPipeline,
  GA_ACCOUNTS_FILE,
  gaSettingsOf,
} = await import('./ga-location-services.ts')

function row(ref: RowRef, overrides: Partial<AccountRow> = {}): AccountRow {
  return {
    ref,
    index: 0,
    enabled: true,
    usable: true,
    stamp: 'bound',
    metadata: { status: 'present', metadata: { addedAt: 1, lastUsed: 1 } },
    quota: { status: 'absent' },
    ...overrides,
  }
}

class MemoryRepository {
  rows: AccountRow[]
  routing: Extract<AccountRepositoryRead, { status: 'ready' }>['routing']
  status: AccountRepositoryRead['status'] = 'ready'
  writes: string[] = []
  reads = 0
  readGate: Promise<void> | null = null

  constructor(rows: AccountRow[]) {
    this.rows = rows
  }

  async read(): Promise<AccountRepositoryRead> {
    this.reads += 1
    if (this.readGate) await this.readGate
    if (this.status === 'pending-migration')
      return { status: 'pending-migration' }
    return {
      status: 'ready',
      rows: this.rows.map((entry, index) => ({ ...entry, index })),
      ...(this.routing ? { routing: this.routing } : {}),
    }
  }

  private holding(ref: RowRef): AccountRow {
    const found = this.rows.find((entry) => sameRowRef(entry.ref, ref))
    if (!found)
      throw new AccountRepositoryError({
        operation: 'setEnabled',
        kind: 'attribution',
        retryable: false,
        ambiguous: false,
        message: 'changed',
      })
    return found
  }

  async setEnabled(ref: RowRef, input: { enabled: boolean }) {
    const target = this.holding(ref)
    target.enabled = input.enabled
    this.writes.push(`${input.enabled ? 'enable' : 'disable'}:${ref.id}`)
    return { ref }
  }

  async remove(ref: RowRef) {
    this.holding(ref)
    this.rows = this.rows.filter((entry) => !sameRowRef(entry.ref, ref))
    this.writes.push(`remove:${ref.id}`)
  }

  async selectAccount(target: string, ref: RowRef | null) {
    if (ref) this.holding(ref)
    this.writes.push(`select:${target}:${ref?.id ?? 'none'}`)
  }
}

const A: RowRef = { id: 'row-a', credentialEpoch: 1, identity: 'a@example' }
const B: RowRef = { id: 'row-b', credentialEpoch: 1 }

const settingsDto = () =>
  gaSettingsOf(emptyOperatorSettings(), dumpOff, 'hybrid')
const dumpOff = { isEnabled: () => false }
const status = () => ({
  checkedAt: null,
  quotaBackoffUntil: null,
  routingAuthoritative: true,
})

function stateSource(
  repository: MemoryRepository,
  registry = createGaSelectorRegistry(),
  observed: HarnessAccountsObservation[] = [],
) {
  return createGaAccountStateSource({
    repository,
    registry,
    generation: 'g-test',
    settings: settingsDto,
    status,
    route: () => null,
    observe: (observation) => {
      observed.push(observation)
      return undefined
    },
  })
}

const sessionless = { kind: 'sessionless' } as const

async function selectorsOf(
  source: ReturnType<typeof stateSource>,
): Promise<[string, string, ...string[]]> {
  const read = await source.read({
    scope: sessionless,
    signal: new AbortController().signal,
  })
  if (read.accounts.kind !== 'complete') throw new Error('over limit')
  const selectors = read.accounts.rows.map((entry) => entry.selector)
  // Callers destructure the first two; a shorter roster pads with ''.
  return [selectors[0] ?? '', selectors[1] ?? '', ...selectors.slice(2)]
}

describe('GA account state', () => {
  it('keeps a selector for the same credential and retires it when the epoch changes', async () => {
    const repository = new MemoryRepository([row(A), row(B)])
    const observed: HarnessAccountsObservation[] = []
    const source = stateSource(repository, undefined, observed)
    const [a1, b1] = await selectorsOf(source)
    const [a2, b2] = await selectorsOf(source)
    expect(a2).toBe(a1)
    expect(b2).toBe(b1)

    const replaced = { ...A, credentialEpoch: 2 }
    repository.rows = [row(replaced), row(B)]
    const [a3, b3] = await selectorsOf(source)
    expect(a3).not.toBe(a1)
    expect(b3).toBe(b1)
    expect(observed.at(-1)?.retiredSelectors).toEqual([a1])
    expect(observed.map((entry) => entry.readSeq)).toEqual([1, 2, 3])
  })

  it('keeps selectors across a reorder and never exposes row data', async () => {
    const repository = new MemoryRepository([row(A), row(B)])
    const source = stateSource(repository)
    const [a1, b1] = await selectorsOf(source)
    repository.rows = [row(B), row(A)]
    const read = await source.read({
      scope: sessionless,
      signal: new AbortController().signal,
    })
    if (read.accounts.kind !== 'complete') throw new Error('over limit')
    expect(read.accounts.rows.map((entry) => entry.selector)).toEqual([b1, a1])
    // The RPC contract's selector shape.
    for (const selector of [a1, b1]) expect(selector).toMatch(/^sel-[\w-]{32}$/)
    const text = JSON.stringify(read)
    expect(text).not.toContain('row-a')
    expect(text).not.toContain('a@example')
  })

  it('leaves the registry unchanged when a read is aborted', async () => {
    const repository = new MemoryRepository([row(A)])
    const registry = createGaSelectorRegistry()
    const observed: HarnessAccountsObservation[] = []
    const source = stateSource(repository, registry, observed)
    let release: () => void = () => undefined
    repository.readGate = new Promise((resolve) => {
      release = resolve
    })
    const controller = new AbortController()
    const pending = source.read({
      scope: sessionless,
      signal: controller.signal,
    })
    controller.abort(new Error('client gave up'))
    release()
    await expect(pending).rejects.toThrow('client gave up')
    repository.readGate = null
    const [selector] = await selectorsOf(source)
    expect(selector).not.toBe('')
    expect(registry.resolve(selector).kind).toBe('live')
    // The aborted read built no answer: the first answer is readSeq 1.
    expect(observed.map((entry) => entry.readSeq)).toEqual([1])
  })

  it('reports an over-limit roster without issuing selectors', async () => {
    const rows = Array.from({ length: 65 }, (_, index) =>
      row({ id: `row-${index}`, credentialEpoch: 1 }),
    )
    const source = stateSource(new MemoryRepository(rows))
    const read = await source.read({
      scope: sessionless,
      signal: new AbortController().signal,
    })
    expect(read.accounts).toEqual({ kind: 'over-limit', count: 65 })
  })

  it('reads settings fresh for every answer', async () => {
    let settings: OperatorSettings = emptyOperatorSettings()
    const source = createGaAccountStateSource({
      repository: new MemoryRepository([]),
      registry: createGaSelectorRegistry(),
      generation: 'g-test',
      settings: () => gaSettingsOf(settings, dumpOff, 'hybrid'),
      status,
      route: () => null,
    })
    const signal = new AbortController().signal
    const first = await source.read({ scope: sessionless, signal })
    settings = { ...settings, log_level: 'debug' }
    const second = await source.read({ scope: sessionless, signal })
    expect(first.settings.logLevel).toBe('info')
    expect(second.settings.logLevel).toBe('debug')
  })

  it('reports the newest stored reading time as checkedAt, never the read time', async () => {
    const quota = (at?: number): AccountRow['quota'] => ({
      status: 'present',
      quota: {
        schemaVersion: 1,
        cachedQuota: { gemini: { remainingFraction: 0.5, modelCount: 1 } },
        ...(at !== undefined ? { cachedQuotaUpdatedAt: at } : {}),
      },
    })
    const C: RowRef = { id: 'row-c', credentialEpoch: 1 }
    const repository = new MemoryRepository([
      row(A, { quota: quota(1_700_000_000_000) }),
      row(B, { quota: quota(1_700_000_500_000) }),
      row(C, { quota: quota() }),
    ])
    const source = stateSource(repository)
    const signal = new AbortController().signal
    const read = await source.read({ scope: sessionless, signal })
    expect(read.status.checkedAt).toBe(1_700_000_500_000)
    if (read.accounts.kind !== 'complete') throw new Error('over limit')
    expect(
      read.accounts.rows.map((entry) => entry.row.cachedQuotaUpdatedAt),
    ).toEqual([1_700_000_000_000, 1_700_000_500_000, undefined])

    repository.rows = [row(C, { quota: quota() })]
    const undated = await source.read({ scope: sessionless, signal })
    expect(undated.status.checkedAt).toBeNull()
  })

  it('carries stored quota windows without requiring reset dates', async () => {
    const repository = new MemoryRepository([
      row(A, {
        quota: {
          status: 'present',
          quota: {
            schemaVersion: 1,
            cachedQuotaUpdatedAt: 1_700_000_000_000,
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
          },
        },
      }),
    ])
    const read = await stateSource(repository).read({
      scope: sessionless,
      signal: new AbortController().signal,
    })
    if (read.accounts.kind !== 'complete') throw new Error('over limit')
    expect(
      read.accounts.rows[0]?.row.cachedQuota?.gemini?.windows,
    ).toStrictEqual([
      { window: '5h', remainingFraction: 1 },
      { window: 'weekly', remainingFraction: 0 },
    ])
  })

  it('reports an unknown access block when metadata was dropped', () => {
    expect(
      accessBlockOf(
        row(A, { metadata: { status: 'dropped', reason: 'invalid' } }),
      ),
    ).toEqual({ kind: 'unknown' })
    expect(accessBlockOf(row(A))).toEqual({ kind: 'none' })
  })
})

describe('GA menu command service', () => {
  it('reports a disconnected scope outside its queue while retaining the menu', async () => {
    const scope = { kind: 'session', sessionID: 'ses-unpolled' } as const
    const payload = {
      command: 'antigravity',
      menu: { command: 'antigravity', title: 'Antigravity', sections: [] },
    }
    const queued: unknown[] = []
    let connected = false
    const service = createGaMenuCommandService({
      menu: {
        command: 'antigravity',
        open: async () => payload,
        apply: async () => {
          throw new Error('not used')
        },
      },
      notify: (target, entry) => {
        queued.push({ scope: target, entry })
        return 1
      },
      isConnected: (target) => {
        expect(target).toEqual(scope)
        return connected
      },
    })
    await expect(
      service.open({ scope, signal: new AbortController().signal }),
    ).rejects.toThrow('No Antigravity window is showing this session’s folder.')
    expect(queued).toEqual([{ scope, entry: payload }])
    connected = true
    await service.open({ scope, signal: new AbortController().signal })
    expect(queued).toHaveLength(2)
  })

  it('runs each request through the menu with an invocation for its scope', async () => {
    const calls: unknown[] = []
    const notices: unknown[] = []
    const service = createGaMenuCommandService({
      isConnected: () => true,
      menu: {
        command: 'antigravity',
        open: async () => {
          throw new Error('not used')
        },
        apply: async (request, invocation) => {
          calls.push({ request, sessionId: invocation.sessionId })
          invocation.notify('Routing updated')
          return {
            command: 'antigravity',
            ok: true,
            text: 'done',
            menu: {
              command: 'antigravity',
              title: 'Antigravity',
              sections: [],
            },
          }
        },
      },
      notify: (scope, payload) => {
        notices.push({ scope, payload })
        return 1
      },
    })
    const request = {
      command: 'antigravity',
      sectionId: 'limits',
      actionId: 'set',
    }
    const scope = { kind: 'session', sessionID: 'ses-1' } as const
    const result = await service.apply({
      request,
      scope,
      signal: new AbortController().signal,
    })
    expect(result.ok).toBe(true)
    expect(calls).toEqual([{ request, sessionId: 'ses-1' }])
    expect(notices).toEqual([
      {
        scope,
        payload: {
          command: 'antigravity',
          notify: { message: 'Routing updated', kind: 'info' },
        },
      },
    ])

    const aborted = new AbortController()
    aborted.abort(new Error('disposed'))
    await expect(
      service.apply({ request, scope, signal: aborted.signal }),
    ).rejects.toThrow('disposed')
    expect(calls).toHaveLength(1)
  })

  it('opens the menu by queuing its payload in the invoking scope', async () => {
    const payload = {
      command: 'antigravity',
      menu: { command: 'antigravity', title: 'Antigravity', sections: [] },
    }
    const queued: unknown[] = []
    const service = createGaMenuCommandService({
      isConnected: () => true,
      menu: {
        command: 'antigravity',
        open: async (invocation) => {
          expect(invocation.sessionId).toBe('ses-2')
          return payload
        },
        apply: async () => {
          throw new Error('not used')
        },
      },
      notify: (scope, entry) => {
        queued.push({ scope, entry })
        return 1
      },
    })
    const scope = { kind: 'session', sessionID: 'ses-2' } as const
    await service.open({ scope, signal: new AbortController().signal })
    expect(queued).toEqual([{ scope, entry: payload }])
  })

  for (const { ok, name } of [
    {
      ok: false,
      name: 'a failed action skips refresh and emits no saved warning',
    },
    { ok: true, name: 'a successful action warns if refreshing routing fails' },
  ]) {
    it(name, async () => {
      const scope = { kind: 'session', sessionID: 'ses-routing' } as const
      const result = {
        command: 'antigravity',
        ok,
        text: ok ? 'Done.' : 'The action failed.',
        ...(!ok ? { code: 'action-failed' } : {}),
        menu: { command: 'antigravity', title: 'Antigravity', sections: [] },
      }
      const queued: unknown[] = []
      let refreshes = 0
      const service = createGaMenuCommandService({
        isConnected: () => true,
        menu: {
          command: 'antigravity',
          open: async () => {
            throw new Error('not used')
          },
          apply: async () => result,
        },
        afterApply: async () => {
          refreshes++
          throw new Error('Routing refresh failed')
        },
        notify: (scope, entry) => {
          queued.push({ scope, entry })
          return 1
        },
      })
      const response = await service.apply({
        request: {
          command: 'antigravity',
          sectionId: 'limits',
          actionId: 'set',
        },
        scope,
        signal: new AbortController().signal,
      })

      expect(response).toBe(result)
      expect(queued).toEqual(
        ok
          ? [
              {
                scope,
                entry: {
                  command: 'antigravity',
                  notify: {
                    message:
                      'The change was saved, but routing has not picked it up yet.',
                    kind: 'warning',
                  },
                },
              },
            ]
          : [],
      )
      expect(refreshes).toBe(ok ? 1 : 0)
    })
  }
})

describe('GA request pipeline pieces', () => {
  for (const folders of [1, 15]) {
    ownedIt(
      folders === 1
        ? 'cancels the vault debounce and saves once on immediate GA disposal'
        : 'disposes fifteen GA folders together after their background vault saves',
      async (scope) => {
        const directory = mkdtempSync(join(tmpdir(), 'ga-vault-debounce-'))
        scope.defer(async () =>
          rmSync(directory, { recursive: true, force: true }),
        )
        const clock = vaultWaitClock()
        const runtimes: LocationRuntime[] = []
        const saved: (number | undefined)[] = []
        let attempts = 0
        let closing = false
        const registry = createOperatorSettingsRegistry()
        for (let folder = 0; folder < folders; folder++) {
          const project = join(directory, `project-${folder}`)
          mkdirSync(project)
          const runtime = await createLocationRuntime({
            directory: project,
            operatorSettingsRegistry: registry,
            quotaSnapshots: createMemoryQuotaSnapshots(),
            fetchAccountQuota: async () => {
              throw new Error('no quota fetch expected')
            },
            refreshToken: async () => undefined,
          })
          runtimes.push(runtime)
          scope.defer(() => runtime.dispose().catch(() => undefined))
          const route = {
            routeId: 'work',
            credentialId: 'credential-work',
            accountIdentity: 'identity-work',
            label: 'Work',
          }
          const pool = createVaultAccountPool({
            now: clock.now,
            schedule: clock.schedule,
            source: {
              routes: () => [route],
              refresh: async () => {},
              admit: async () => {
                throw new Error('no request expected')
              },
              reportServedStatus: async () => false,
            },
            durable: {
              debounceSave: true,
              readState: async () => ({ schemaVersion: 1, accounts: {} }),
              source: {
                attribution: (receipt) => receipt,
                async commitState(by, update) {
                  attempts++
                  // Model a shared state file that cannot confirm new writes during reload.
                  if (closing && folders > 1)
                    return {
                      status: 'uncertain',
                      error: new Error('state file busy during reload'),
                    }
                  const next = update(undefined)
                  if (!next) throw new Error('missing state update')
                  saved.push(next.metadata?.lastUsed)
                  return { status: 'written', state: { ...next, observed: by } }
                },
              },
            },
          })
          const pipeline = await createGaVaultRequestPipeline({
            pool,
            runtime,
            overrides: {},
            routes: createGaRouteBook(),
          })
          runtime.scope.add(pipeline, 'producer')
          const [row] = pool.selector.rows
          if (!row || !pool.state) throw new Error('missing durable vault row')
          pool.state.admitted(row, { ...route, recordVersion: 1 })
          row.lastUsed = clock.now() + folder
          pool.state.sink.lastUsed?.(row, row.lastUsed)
        }

        expect(attempts).toBe(0)
        const markedAt = clock.now()
        if (folders === 1) expect(clock.pending()).toBe(1)
        else clock.advance(1_000)
        // Let the debounced callbacks enter the ordinary write queue.
        await Promise.resolve()

        closing = true
        await Promise.all(runtimes.map((runtime) => runtime.dispose()))
        expect(clock.pending()).toBe(0)
        clock.advance(1_000)
        await Promise.resolve()
        expect(attempts).toBe(folders)
        expect(saved).toEqual(
          Array.from({ length: folders }, (_, folder) => markedAt + folder),
        )
      },
    )
  }

  ownedIt(
    'shares a shorter vault drain deadline while saving pending rows on GA shutdown',
    async (scope) => {
      const directory = mkdtempSync(join(tmpdir(), 'ga-vault-drain-'))
      scope.defer(async () =>
        rmSync(directory, { recursive: true, force: true }),
      )
      const runtime = await createLocationRuntime({
        directory,
        operatorSettingsRegistry: createOperatorSettingsRegistry(),
        quotaSnapshots: createMemoryQuotaSnapshots(),
        fetchAccountQuota: async () => {
          throw new Error('no quota fetch expected')
        },
        refreshToken: async () => undefined,
      })
      scope.defer(() => runtime.dispose())

      const routes = ['retry', 'fresh', 'stall', 'later'].map((id) => ({
        routeId: id,
        credentialId: `credential-${id}`,
        accountIdentity: `identity-${id}`,
        label: id,
      }))
      const attempts: [string, AbortSignal | undefined][] = []
      const stalled = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const pool = createVaultAccountPool({
        source: {
          routes: () => routes,
          refresh: async () => {},
          admit: async () => {
            throw new Error('no request expected')
          },
          reportServedStatus: async () => false,
        },
        durable: {
          readState: async () => ({ schemaVersion: 1, accounts: {} }),
          source: {
            attribution: (receipt) => receipt,
            async commitState(by, _update, signal) {
              attempts.push([by.routeId, signal])
              if (attempts.length === 1)
                return {
                  status: 'uncertain',
                  error: new Error('not confirmed'),
                }
              if (by.routeId === 'stall') {
                stalled.resolve()
                await release.promise
              }
              return { status: 'cleared' }
            },
          },
        },
      })
      const pipeline = await createGaVaultRequestPipeline({
        pool,
        runtime,
        overrides: {},
        routes: createGaRouteBook(),
      })
      const deadline = new AbortController()
      const timeout = spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
        ms === 2_000 ? deadline.signal : new AbortController().signal,
      )
      let disposal: Promise<void> | undefined
      try {
        const state = pool.state!
        const [retry, ...fresh] = pool.selector.rows
        if (!retry) throw new Error('missing vault rows')
        const queue = (row: typeof retry) => {
          state.admitted(row, { ...row.route, recordVersion: 1 })
          state.sink.lastUsed?.(row, Date.now())
        }
        queue(retry)
        await pool.flush()
        expect(timeout).toHaveBeenCalledWith(30_000)
        for (const row of fresh) queue(row)
        timeout.mockClear()

        disposal = pipeline.dispose()
        await Promise.race([disposal, stalled.promise])
        expect(timeout.mock.calls).toEqual([[2_000]])
        expect(attempts.slice(1)).toEqual([
          ['retry', deadline.signal],
          ['fresh', deadline.signal],
          ['stall', deadline.signal],
        ])
        deadline.abort(new Error('deadline reached'))
        await expect(disposal).rejects.toThrow('not confirmed before shutdown')
        expect(attempts.map(([id]) => id)).toEqual([
          'retry',
          'retry',
          'fresh',
          'stall',
        ])
      } finally {
        release.resolve()
        await Promise.allSettled([disposal ?? pipeline.dispose()])
        timeout.mockRestore()
      }
    },
  )

  for (const retryFails of [false, true]) {
    ownedIt(
      retryFails
        ? 'rejects GA disposal when an in-flight vault save and its retry throw'
        : 'saves the row on GA disposal after an in-flight vault save throws',
      async (scope) => {
        const directory = mkdtempSync(join(tmpdir(), 'ga-vault-save-'))
        scope.defer(async () =>
          rmSync(directory, { recursive: true, force: true }),
        )
        const runtime = await createLocationRuntime({
          directory,
          operatorSettingsRegistry: createOperatorSettingsRegistry(),
          quotaSnapshots: createMemoryQuotaSnapshots(),
          fetchAccountQuota: async () => {
            throw new Error('no quota fetch expected')
          },
          refreshToken: async () => undefined,
        })
        scope.defer(() => runtime.dispose())

        const route = {
          routeId: 'work',
          credentialId: 'credential-work',
          accountIdentity: 'identity-work',
          label: 'Work',
        }
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const saveError = retryFails
          ? new Error('ordinary save lock timed out')
          : new AntigravityVaultSourceError(
              'state-unavailable',
              'missing roster',
            )
        const retryError = new Error('shutdown save lock timed out')
        const errors: unknown[] = []
        let attempts = 0
        let persistedLastUsed: number | undefined
        const pool = createVaultAccountPool({
          source: {
            routes: () => [route],
            refresh: async () => {},
            admit: async () => {
              throw new Error('no request expected')
            },
            reportServedStatus: async () => false,
          },
          durable: {
            readState: async () => ({ schemaVersion: 1, accounts: {} }),
            onError: (error) => errors.push(error),
            source: {
              attribution: (receipt) => receipt,
              async commitState(by, update) {
                if (++attempts === 1) {
                  entered.resolve()
                  await release.promise
                  throw saveError
                }
                if (retryFails) throw retryError
                const next = update(undefined)
                if (!next) throw new Error('missing state update')
                persistedLastUsed = next.metadata?.lastUsed
                return { status: 'written', state: { ...next, observed: by } }
              },
            },
          },
        })
        const pipeline = await createGaVaultRequestPipeline({
          pool,
          runtime,
          overrides: {},
          routes: createGaRouteBook(),
        })
        const shutdownStarted = Promise.withResolvers<void>()
        const flush = pool.flush.bind(pool)
        const observeFlush = spyOn(pool, 'flush').mockImplementation(
          (signal) => {
            if (signal) shutdownStarted.resolve()
            return flush(signal)
          },
        )
        let saving: Promise<void> | undefined
        let closing: Promise<void> | undefined
        try {
          const [row] = pool.selector.rows
          if (!row || !pool.state) throw new Error('missing durable vault row')
          pool.state.admitted(row, { ...route, recordVersion: 1 })
          row.lastUsed = 1_234
          pool.state.sink.lastUsed?.(row, row.lastUsed)
          saving = pool.flush()
          await scope.wait(Promise.race([entered.promise, saving]))
          expect(attempts).toBe(1)

          closing = pipeline.dispose()
          await scope.wait(Promise.race([shutdownStarted.promise, closing]))
          release.resolve()
          if (retryFails) {
            await expect(closing).rejects.toThrow(
              'not confirmed before shutdown',
            )
            expect(errors).toEqual([saveError, retryError])
            expect(persistedLastUsed).toBeUndefined()
          } else {
            await expect(closing).resolves.toBeUndefined()
            expect(errors).toEqual([saveError])
            expect(persistedLastUsed).toBe(1_234)
          }
          expect(attempts).toBe(2)
        } finally {
          release.resolve()
          await Promise.allSettled([saving, closing ?? pipeline.dispose()])
          observeFlush.mockRestore()
        }
      },
    )
  }

  it('keeps each session route in memory and shows it only to that session', () => {
    const routes = createGaRouteBook()
    routes.record('session-a', {
      accountId: 'acct-0',
      modelFamily: 'claude',
      headerStyle: 'antigravity',
      updatedAt: 7,
    })
    expect(routes.route({ kind: 'session', sessionID: 'session-a' })).toEqual({
      accountId: 'acct-0',
      modelFamily: 'claude',
      headerStyle: 'antigravity',
      updatedAt: 7,
    })
    expect(routes.route({ kind: 'session', sessionID: 'session-b' })).toBeNull()
    expect(routes.route({ kind: 'sessionless' })).toBeNull()
  })

  it('hands a bridged job to the engine with its body, signal, session and context', async () => {
    const calls: unknown[] = []
    const controller = new AbortController()
    const execute = createGaJobExecutor({
      execute: async (input, init, options) => {
        calls.push({ input, init, options })
        return new Response('ok')
      },
    })
    await execute(
      {
        sessionID: 'session-a',
        parentSessionID: null,
        kind: 'primary',
        modelID: 'gemini-3-pro',
        variant: null,
        url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent',
        body: '{"contents":[]}',
      },
      { signal: controller.signal, send: async () => new Response('unused') },
    )
    expect(calls).toEqual([
      {
        input:
          'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent',
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"contents":[]}',
          signal: controller.signal,
        },
        options: {
          kind: 'primary',
          variant: undefined,
          session: { sessionId: 'session-a', parentSessionId: null },
        },
      },
    ])
  })

  it('adds only a per-request transport when the send override exists', async () => {
    const calls: unknown[] = []
    const executor = {
      execute: async (_input: unknown, _init: unknown, options: unknown) => {
        calls.push(options)
        return new Response('ok')
      },
    }
    const context = {
      signal: new AbortController().signal,
      send: async () => terminalResponse(),
    }
    await createGaJobExecutor(executor)(transportJob, context)
    await createGaJobExecutor(executor, {
      send: async () => terminalResponse(),
    })(transportJob, context)
    expect(calls).toEqual([
      {
        kind: transportJob.kind,
        variant: undefined,
        session: { sessionId: transportJob.sessionID, parentSessionId: null },
      },
      {
        kind: transportJob.kind,
        variant: undefined,
        session: { sessionId: transportJob.sessionID, parentSessionId: null },
        transport: expect.any(Function),
      },
    ])
  })

  ownedIt(
    'refreshes through the genuine repository and stores the successor there',
    async (scope) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'ga-credentials-')))
      scope.defer(async () => rmSync(root, { recursive: true, force: true }))
      const legacyPath = join(root, 'antigravity-accounts.json')
      const modules = await scope.step(() => loadCommonAuthStoreModules())
      await scope.step(() =>
        initializeFreshAccountStore(modules, { legacyPath, now: Date.now }),
      )
      const admission = await scope.step(() =>
        readAccountStoreAdmission(legacyPath, modules, Date.now),
      )
      if (admission.status !== 'active') throw new Error(admission.status)
      const exchanged: string[] = []
      const repository = createAccountRepositoryFactory(modules)({
        paths: admission.paths,
        now: Date.now,
        exchange: async ({ refreshToken }) => {
          exchanged.push(refreshToken)
          return {
            accessToken: 'access-new',
            refreshToken: 'refresh-successor',
            expiresAt: Date.now() + 3_600_000,
          }
        },
      })
      scope.defer(async () => {
        await repository.dispose()
      })
      await scope.step(() =>
        repository.login({
          id: crypto.randomUUID(),
          refreshToken: 'refresh-original',
          metadata: { addedAt: 1, lastUsed: 1, projectId: 'project-1' },
        }),
      )
      await scope.step(() =>
        repository.login({
          id: crypto.randomUUID(),
          refreshToken: 'refresh-other',
          metadata: { addedAt: 2, lastUsed: 2, projectId: 'project-2' },
        }),
      )
      const manager = AccountManager.fromRepository(
        await scope.step(() => repository.read()),
        { repository },
      )
      scope.defer(() => manager.dispose())
      const credentials = createGaLocalCredentials(manager, {
        repository,
        overrides: {},
      })
      const [first, second] = manager.getAccounts()
      if (!first || !second) throw new Error('missing accounts')
      const refreshed = await scope.step(() => credentials.refresh(second))
      // The selected account itself is refreshed; no row is looked up again by token.
      expect(exchanged).toEqual(['refresh-other'])
      expect(refreshed?.access).toBe('access-new')
      expect(refreshed?.refresh).toBe('refresh-successor|project-2')
      const read = await scope.step(() => repository.read())
      if (read.status !== 'ready') throw new Error(read.status)
      expect(read.rows.map((row) => row.credential?.refreshToken)).toEqual([
        'refresh-original',
        'refresh-successor',
      ])
      expect(first.parts.refreshToken).toBe('refresh-original')
    },
  )
})

async function freshRepository(options: { expiresAt?: () => number } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ga-quota-')))
  const legacyPath = join(root, 'antigravity-accounts.json')
  const modules = await loadCommonAuthStoreModules()
  await initializeFreshAccountStore(modules, { legacyPath, now: Date.now })
  const admission = await readAccountStoreAdmission(
    legacyPath,
    modules,
    Date.now,
  )
  if (admission.status !== 'active') throw new Error(admission.status)
  const exchanged: string[] = []
  const repository = createAccountRepositoryFactory(modules)({
    paths: admission.paths,
    now: Date.now,
    exchange: async ({ refreshToken }) => {
      exchanged.push(refreshToken)
      return {
        accessToken: 'access-fresh',
        refreshToken,
        expiresAt: options.expiresAt?.() ?? Date.now() + 3_600_000,
      }
    },
  })
  const { ref } = await repository.login({
    id: crypto.randomUUID(),
    refreshToken: 'refresh-quota',
    metadata: { addedAt: 1, lastUsed: 1, projectId: 'project-q' },
  })
  return {
    repository,
    ref,
    exchanged,
    cleanup: async () => {
      await repository.dispose()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

const transportJob: GaBridgeJob = {
  sessionID: 'transport-session',
  parentSessionID: null,
  kind: 'generate',
  modelID: 'antigravity-gemini-4-neon',
  variant: null,
  url: 'https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-4-neon:streamGenerateContent?alt=sse',
  body: JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: 'Exact transport bytes: é' }] }],
  }),
}

/** Uses the location factory and shared request engine, with disposable local logins or a stand-in vault source. */
async function transportLocation(
  scope: GaTestCase,
  domain: 'local' | 'vault',
  overrides: GaPluginOverrides,
  accountCount = 1,
  /** The vault location's source in place of the stand-in. */
  vaultSource?: import('./ga-location-services.ts').GaVaultCustodySource,
  authority?: { mode: 'local' | 'custody' | 'unreadable' },
  captureMenu = false,
) {
  let services: GaLocationServices | undefined
  let runtime: LocationRuntime | undefined
  let seed:
    | ReturnType<ReturnType<typeof createAccountRepositoryFactory>>
    | undefined
  let restorePrepared: (() => void) | undefined
  let disposal: Promise<void> | undefined
  const dispose = () => {
    disposal ??= (async () => {
      const errors: unknown[] = []
      for (const cleanup of [
        () => restorePrepared?.(),
        () => seed?.dispose(),
        () => {
          const manager = runtime?.accounts()
          return manager instanceof AccountManager
            ? manager.flushSaveToDisk()
            : undefined
        },
        () => services?.dispose(),
        () => runtime?.dispose(),
      ]) {
        try {
          await cleanup()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length)
        throw new AggregateError(errors, 'GA transport fixture disposal failed')
    })()
    return disposal
  }
  const root = caseEnvironment(scope, 'ga-transport-', dispose)
  const directory = join(root, 'location')
  mkdirSync(join(directory, '.opencode'), { recursive: true })
  await scope.step(() =>
    writeFile(
      join(directory, '.opencode', 'antigravity.json'),
      JSON.stringify({
        background_quota_refresh: false,
        proactive_token_refresh: false,
        request_jitter_max_ms: 0,
        ...(accountCount > 1
          ? { switch_on_first_rate_limit: true, switch_account_delay_ms: 0 }
          : {}),
      }),
    ),
  )
  const admitted: { signal?: AbortSignal; credentialId: string }[] = []
  if (domain === 'local') {
    const legacyPath = join(root, 'config', GA_ACCOUNTS_FILE)
    const modules = await scope.step(() => loadCommonAuthStoreModules())
    await scope.step(() =>
      initializeFreshAccountStore(modules, { legacyPath, now: Date.now }),
    )
    const admission = await scope.step(() =>
      readAccountStoreAdmission(legacyPath, modules, Date.now),
    )
    if (admission.status !== 'active') throw new Error(admission.status)
    seed = createAccountRepositoryFactory(modules)({
      paths: admission.paths,
      now: Date.now,
      exchange: async () => {
        throw new Error('seed must not refresh')
      },
    })
    const repository = seed
    for (let i = 0; i < accountCount; i++) {
      await scope.step(() =>
        repository.login({
          id: crypto.randomUUID(),
          refreshToken: `refresh-${i}`,
          metadata: {
            addedAt: i + 1,
            lastUsed: i + 1,
            managedProjectId: `project-${i}`,
          },
        }),
      )
    }
    await scope.step(() => repository.dispose())
    seed = undefined
  }
  const route = {
    routeId: 'route-0',
    credentialId: 'credential-0',
    accountIdentity: 'identity-0',
    label: 'Vault account',
  }
  const source = {
    refresh: async () => undefined,
    routes: () => [route],
    admit: async (ref: typeof route, signal?: AbortSignal) => {
      admitted.push({ signal, credentialId: ref.credentialId })
      return {
        ...ref,
        recordVersion: 1,
        accessToken: 'vault-access',
        projectId: 'vault-project',
        expiresAtMs: null,
      }
    },
    reportServedStatus: async () => false,
    send: async () => {
      throw new Error('vault source must use the composed transport')
    },
    attribution: () => ({ ...route, recordVersion: 1 }),
    commitState: async (
      { routeId, credentialId, recordVersion }: VaultStateAttribution,
      update: AntigravityVaultStateUpdate,
    ) => {
      const updated = update(undefined)
      if (!updated) return { status: 'unchanged' as const }
      return {
        status: 'written' as const,
        state: {
          ...updated,
          observed: { routeId, credentialId, recordVersion },
        },
      }
    },
  }
  let enrolled: ReturnType<typeof createOpenCodeVaultCustody> | undefined
  if (
    captureMenu &&
    domain === 'vault' &&
    process.env.CORTEXKIT_VAULT_HOST !== 'thalamus'
  ) {
    const { OPENCODE_VAULT_ENROLLMENT_NAME } = await import('./vault-custody')
    enrolled = createOpenCodeVaultCustody({
      vaultDir: join(root, 'vault'),
      accountFile: join(root, 'config', GA_ACCOUNTS_FILE),
      readHostSlot: async () => undefined,
      reporterSource: 'direct',
      connectionFile: () => join(root, 'vault-connection.json'),
      connectEnrollment: async () => ({
        enrollPropose: async () => ({ requestId: 'option-capture-request' }),
        enrollPoll: async () => ({
          status: 'approved' as const,
          name: OPENCODE_VAULT_ENROLLMENT_NAME,
          token: 'ab'.repeat(32),
          tokenGeneration: 1,
        }),
        close() {},
      }),
      connect: async () => {
        throw new Error('Option captures never connect to a vault')
      },
    })
    const custody = enrolled
    scope.defer(() => custody.dispose())
    await scope.step(() => custody.requestAccess())
    await scope.step(() => custody.useVault())
  }
  const accounts: import('./ga-location-services.ts').GaAccountSlot = {
    current: null,
    quotaLogger: null,
  }
  let localStoreAccesses = 0
  const factory =
    domain === 'local' && !authority
      ? createGaLocationServices
      : createGaLocationServicesFactory({
          loadStoreModules: async () => {
            localStoreAccesses++
            if (authority) return loadCommonAuthStoreModules()
            throw new Error('vault must not open a local store')
          },
          resolveAccountFile: () => join(root, 'config', GA_ACCOUNTS_FILE),
          now: Date.now,
          runtime: (input) =>
            createGaRuntimeCollaborators({
              ...input,
              accounts,
              now: Date.now,
            }),
          createPipeline: async (input) => {
            localStoreAccesses++
            if (authority)
              return createGaLocalRequestPipeline({ ...input, accounts })
            throw new Error('vault must not construct a local pipeline')
          },
          ...(captureMenu
            ? {
                fetchVaultQuota: async () => {
                  throw new Error('Option captures never fetch quota')
                },
              }
            : {}),
          custody: () => ({
            readMode: async () =>
              authority?.mode === 'unreadable'
                ? { ok: false, reason: 'unreadable fixture authority' }
                : {
                    ok: true,
                    record: { version: 1, mode: authority?.mode ?? 'custody' },
                  },
            custodySource: async () => vaultSource ?? source,
            readState: async () => ({ schemaVersion: 1, accounts: {} }),
            menuSection: () =>
              enrolled?.menuSection() ?? {
                id:
                  process.env.CORTEXKIT_VAULT_HOST === 'thalamus'
                    ? 'host'
                    : 'vault',
                title: 'Vault',
                build: () =>
                  process.env.CORTEXKIT_VAULT_HOST === 'thalamus'
                    ? { lines: ['Served by Thalamus'], actions: [] }
                    : { lines: [], actions: [] },
              },
            dispose: async () => {
              await enrolled?.dispose()
            },
          }),
        })
  const configured = await scope.step(async () => {
    const configured = await factory({
      directory,
      overrides: {
        refreshAccessToken: async (refresh) => ({
          access: `access-${refresh}`,
          refresh,
          expires: Date.now() + 3_600_000,
        }),
        ...overrides,
      },
    })
    services = configured
    return configured
  })
  const locationRuntime = await scope.step(async () => {
    const created = await createLocationRuntime({
      ...configured.runtime,
      directory,
      operatorSettingsRegistry: createOperatorSettingsRegistry(),
    })
    runtime = created
    return created
  })
  // This debug method receives the prepared body and headers before the engine sends them.
  const prepared = spyOn(locationRuntime.debug, 'startAntigravityDebugRequest')
  restorePrepared = () => prepared.mockRestore()
  let notify: GaRpcActivation['notify'] = () => null
  let isConnected: GaRpcActivation['isConnected'] = () => false
  const serving = await scope.step(() =>
    configured.start({
      runtime: locationRuntime,
      generation: 'transport-generation',
      send: async () => {
        throw new Error('legacy send plumbing must stay unused')
      },
      notify: (...args) => notify(...args),
      isConnected: (...args) => isConnected(...args),
    }),
  )
  networkCalls.length = 0
  return {
    root,
    localStoreAccesses: () => localStoreAccesses,
    bindNotify: (next: GaRpcActivation['notify']) => {
      notify = next
    },
    bindConnected: (next: GaRpcActivation['isConnected']) => {
      isConnected = next
    },
    serving,
    services: configured,
    runtime: locationRuntime,
    admitted,
    prepared,
    dispose,
  }
}

describe('GA pool login request visibility', () => {
  ownedIt(
    'refreshes an already started empty pipeline so the next physical request uses the committed account',
    async (scope) => {
      const sent: GaSendInput[] = []
      const location = await transportLocation(
        scope,
        'local',
        {
          send: async (input) => {
            sent.push(input)
            return terminalResponse()
          },
          ensureProjectContext: async (auth) => ({
            auth,
            effectiveProjectId: 'pool-project',
          }),
        },
        0,
      )
      const before = await scope.step(() =>
        location.serving.state.read({
          scope: { kind: 'sessionless' },
          signal: scope.controller().signal,
        }),
      )
      expect(before.accounts).toMatchObject({ kind: 'complete', rows: [] })
      const login = location.services.localLogin
      if (!login) throw new Error('Local pool login missing')
      await scope.step(() =>
        login.persist(
          {
            type: 'success',
            refresh: 'new-refresh|pool-project',
            access: 'new-access',
            expires: Date.now() + 3_600_000,
            email: 'new@example.test',
            projectId: 'pool-project',
          },
          login.assertAdmission,
        ),
      )
      const response = await scope.step(() =>
        location.serving.execute(transportJob, {
          signal: scope.controller().signal,
          send: async () => {
            throw new Error('Legacy send must stay unused')
          },
        }),
      )
      expect(await response.text()).toContain('transport reached')
      expect(sent).toHaveLength(1)
      expect(sent[0]?.auth.access).toBe('access-new-refresh')
      expect(sent[0]?.envelope.project).toBe('pool-project')
      expect(networkCalls).toHaveLength(0)
    },
  )
})

function expectFinalizedSend(
  sent: GaSendInput,
  prepared: Parameters<LocationDebug['startAntigravityDebugRequest']>[0],
) {
  expect(prepared.body).toBe(JSON.stringify(sent.envelope))
  expect(new Headers(prepared.headers).get('authorization')).toBe(
    `Bearer ${sent.auth.access}`,
  )
  expect(sent.endpoint).toBe(new URL(prepared.resolvedUrl).origin)
  expect(sent.kind).toBe(transportJob.kind)
}

ownedIt('starts GA quota only after bridge head flush', async (scope) => {
  const ready = Promise.withResolvers<void>()
  const publish = Promise.withResolvers<void>()
  const quota = Promise.withResolvers<void>()
  const events: string[] = []
  const flush = ServerResponse.prototype.flushHeaders
  const flushed = spyOn(
    ServerResponse.prototype,
    'flushHeaders',
  ).mockImplementation(function (this: ServerResponse) {
    flush.call(this)
    events.push('flush')
  })
  scope.defer(async () => flushed.mockRestore())
  const location = await transportLocation(scope, 'local', {
    send: async () => terminalResponse(),
    quotaFetch: async () => {
      events.push('quota')
      quota.resolve()
      return new Response('{}', {
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  const bridge = await startGaLoopbackBridge({
    send: async () => {
      throw new Error('unused send')
    },
    execute: async (job, context) => {
      const response = await location.serving.execute(job, {
        ...context,
        onResponseHandoff: (acknowledge) =>
          context.onResponseHandoff?.(() => {
            events.push('ack')
            acknowledge()
          }),
      })
      ready.resolve()
      await publish.promise
      return response
    },
  })
  scope.defer(() => bridge.dispose())
  const request = bridge.rewrite(
    new Request(transportJob.url, {
      method: 'POST',
      body: transportJob.body,
    }),
    transportJob,
    {},
  )
  const reply = fetch(request, { signal: AbortSignal.timeout(3000) })
  try {
    await ready.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(events).toEqual([])
    publish.resolve()
    const response = await reply
    await quota.promise
    expect(events).toEqual(['flush', 'ack', 'quota'])
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('transport reached')
  } finally {
    publish.resolve()
    await reply.then(
      (response) => (response.bodyUsed ? undefined : response.body?.cancel()),
      () => {},
    )
  }
})

ownedIt(
  'GA flush makes headers available before gated upstream body',
  async (scope) => {
    let body: ReadableStreamDefaultController<Uint8Array> | undefined
    const location = await transportLocation(scope, 'local', {
      send: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              body = controller
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      quotaFetch: async () => new Response('{}'),
    })
    const bridge = await startGaLoopbackBridge({
      execute: location.serving.execute,
      send: async () => {
        throw new Error('unused send')
      },
    })
    scope.defer(() => bridge.dispose())
    const request = bridge.rewrite(
      new Request(transportJob.url, {
        method: 'POST',
        body: transportJob.body,
      }),
      transportJob,
      {},
    )
    try {
      const response = await fetch(request, {
        signal: AbortSignal.timeout(2000),
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('text/event-stream')
      body?.enqueue(
        new TextEncoder().encode(
          'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"gated reply"}]},"finishReason":"STOP"}]}}\n\n',
        ),
      )
      body?.close()
      expect(await response.text()).toContain('gated reply')
    } finally {
      try {
        body?.close()
      } catch {}
    }
  },
)

ownedIt(
  'GA quota rejection after handoff preserves status body and terminal frame',
  async (scope) => {
    const errors: unknown[] = []
    const onUnhandled = (error: unknown) => {
      errors.push(error)
    }
    process.on('unhandledRejection', onUnhandled)
    scope.defer(async () => {
      process.off('unhandledRejection', onUnhandled)
    })
    const entered = Promise.withResolvers<void>()
    const fail = Promise.withResolvers<void>()
    scope.defer(async () => fail.resolve())
    const location = await transportLocation(scope, 'local', {
      send: async () => terminalResponse(),
      quotaFetch: async () => {
        entered.resolve()
        await fail.promise
        throw new Error('private quota transport failure')
      },
    })
    const bridge = await startGaLoopbackBridge({
      execute: location.serving.execute,
      send: async () => terminalResponse(),
    })
    scope.defer(() => bridge.dispose())
    const request = bridge.rewrite(
      new Request(transportJob.url, {
        method: 'POST',
        body: transportJob.body,
      }),
      transportJob,
      {},
    )
    try {
      const response = await fetch(request, {
        signal: AbortSignal.timeout(3000),
      })
      await entered.promise
      expect(response.status).toBe(200)
      fail.resolve()
      const text = await response.text()
      expect(text).toContain('transport reached')
      expect(text).toContain('"finishReason":"STOP"')
      expect(text.endsWith('\n\n')).toBe(true)
      expect(text).not.toContain('private quota transport failure')
      await location.dispose()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(errors).toEqual([])
    } finally {
      fail.resolve()
    }
  },
)

for (const after of [false, true]) {
  ownedIt(
    `GA host close ${after ? 'after' : 'before'} head ${after ? 'aborts' : 'drops'} quota`,
    async (scope) => {
      const ready = Promise.withResolvers<void>()
      const publish = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      const quotaAborted = Promise.withResolvers<void>()
      const jobAborted = Promise.withResolvers<void>()
      let entries = 0
      const location = await transportLocation(scope, 'local', {
        send: async () =>
          new Response(new ReadableStream({ start() {} }), {
            headers: { 'content-type': 'text/event-stream' },
          }),
        quotaFetch: async (_url, _init, options) => {
          entries++
          entered.resolve()
          options.signal?.addEventListener(
            'abort',
            () => quotaAborted.resolve(),
            { once: true },
          )
          await quotaAborted.promise
          return new Response('{}')
        },
      })
      const bridge = await startGaLoopbackBridge({
        send: async () => terminalResponse(),
        execute: async (job, context) => {
          context.signal.addEventListener('abort', () => jobAborted.resolve(), {
            once: true,
          })
          const response = await location.serving.execute(job, context)
          ready.resolve()
          await publish.promise
          return response
        },
      })
      scope.defer(() => bridge.dispose())
      const controller = new AbortController()
      const request = bridge.rewrite(
        new Request(transportJob.url, {
          method: 'POST',
          body: transportJob.body,
        }),
        transportJob,
        {},
      )
      const reply = fetch(request, { signal: controller.signal }).then(
        (response) => response,
        () => undefined,
      )
      try {
        await ready.promise
        if (after) {
          publish.resolve()
          const response = await reply
          expect(response?.status).toBe(200)
          await entered.promise
        }
        controller.abort()
        await jobAborted.promise
        publish.resolve()
        await reply
        if (after) await quotaAborted.promise
        await bridge.dispose()
        await location.dispose()
        expect(entries).toBe(after ? 1 : 0)
      } finally {
        controller.abort()
        publish.resolve()
      }
    },
  )
}

if (lifetimeControl) {
  const baseline = {
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  }
  const events: string[] = []
  let firstRoot: string | undefined
  describe('GA case lifetime child', () => {
    ownedIt(
      'first case fails without abandoning its admitted work',
      async (scope) => {
        if (lifetimeControl === 'timeout') {
          firstRoot = caseEnvironment(scope, 'ga-held-case-', async () => {
            events.push('cleanup')
          })
          await scope.step(
            () =>
              new Promise<void>((resolve) => {
                setTimeout(() => {
                  events.push('drained')
                  resolve()
                }, 100)
              }),
          )
          events.push('late continuation')
        } else {
          const location = await transportLocation(scope, 'local', {})
          firstRoot = dirname(process.env.OPENCODE_CONFIG_DIR ?? '')
          const dispose = location.runtime.dispose.bind(location.runtime)
          spyOn(location.runtime, 'dispose').mockImplementation(async () => {
            await dispose()
            throw new Error('injected disposal failure')
          })
          await location.dispose()
        }
      },
      lifetimeControl === 'timeout' ? 25 : undefined,
    )

    ownedIt(
      'following fixture keeps its own environment and initialized store',
      async (scope) => {
        expect({
          OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
          XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        }).toEqual(baseline)
        expect(existsSync(firstRoot ?? failedSetupRoot ?? '')).toBe(false)
        if (lifetimeControl === 'timeout')
          expect(events).toEqual(['drained', 'cleanup'])
        const location = await transportLocation(scope, 'local', {})
        try {
          const response = await location.serving.execute(transportJob, {
            signal: scope.controller().signal,
            send: async () => terminalResponse(),
          })
          expect(await response.text()).toContain('transport reached')
          expect(networkCalls).toHaveLength(1)
        } finally {
          await location.dispose()
        }
        process.stdout.write(
          `GA_LIFETIME_CONTROL ${JSON.stringify({ mode: lifetimeControl, events, restored: true })}\n`,
        )
      },
    )
  })
} else {
  describe('GA test case lifetime', () => {
    for (const mode of ['timeout', 'setup', 'disposal']) {
      ownedIt(
        `contains ${mode} failure before the following fixture starts`,
        async (scope) => {
          let child: ReturnType<typeof Bun.spawn> | undefined
          scope.defer(async () => {
            if (!child) return
            if (child.exitCode === null) child.kill()
            await child.exited
          })
          const process = Bun.spawn(
            [
              Bun.which('bun') ?? 'bun',
              'test',
              '--isolate',
              import.meta.path,
              '-t',
              '^GA case lifetime child',
            ],
            {
              env: {
                ...globalThis.process.env,
                ANTIGRAVITY_GA_TEST_LIFETIME: mode,
              },
              stdout: 'pipe',
              stderr: 'pipe',
              signal: scope.controller().signal,
            },
          )
          child = process
          const [stdout, stderr, code] = await scope.step(() =>
            Promise.all([
              new Response(process.stdout).text(),
              new Response(process.stderr).text(),
              process.exited,
            ]),
          )
          expect(code).toBe(1)
          expect(stderr).toContain(
            '(fail) GA case lifetime child > first case fails without abandoning its admitted work',
          )
          expect(stderr).toContain(
            '(pass) GA case lifetime child > following fixture keeps its own environment and initialized store',
          )
          expect(stdout).toContain(`"mode":"${mode}"`)
          expect(stdout).toContain('"restored":true')
          expect(stderr).toContain(
            mode === 'timeout'
              ? 'timed out after 25ms'
              : `injected ${mode} failure`,
          )
        },
      )
    }
  })
}

describe('GA composed transport', () => {
  ownedIt(
    'closes a GA vault pipeline after its first admission is cancelled',
    async (scope) => {
      const admitting = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const route = {
        routeId: 'work',
        credentialId: 'credential-work',
        accountIdentity: 'identity-work',
        label: 'Work',
      }
      const send = mock(async () => {
        throw new Error('cancelled request must not send')
      })
      const commitState = mock(async () => ({ status: 'unchanged' as const }))
      const location = await transportLocation(scope, 'vault', { send }, 1, {
        refresh: async () => {},
        routes: () => [route],
        async admit(_ref, signal) {
          admitting.resolve()
          await release.promise
          signal?.throwIfAborted()
          throw new Error('admission was not cancelled')
        },
        reportServedStatus: async () => false,
        send,
        attribution: () => {
          throw new Error('cancelled request has no receipt')
        },
        commitState,
      })
      const controller = scope.controller()
      const cancelled = new DOMException('Request cancelled', 'AbortError')
      const pending = location.serving.execute(transportJob, {
        signal: controller.signal,
        send,
      })
      const outcome = pending.catch((error: unknown) => error)
      try {
        await scope.wait(Promise.race([admitting.promise, pending]))
        controller.abort(cancelled)
        release.resolve()
        expect(await outcome).toBe(cancelled)
      } finally {
        release.resolve()
        await outcome
      }

      await expect(location.dispose()).resolves.toBeUndefined()
      expect(send).not.toHaveBeenCalled()
      expect(commitState).not.toHaveBeenCalled()
    },
  )

  for (const stop of ['caller cancellation', 'disposal'] as const) {
    ownedIt(`ends a pending vault roster wait on ${stop}`, async (scope) => {
      const entered = Promise.withResolvers<void>()
      const read = Promise.withResolvers<void>()
      let admissions = 0
      const source = {
        refresh: async () => {
          entered.resolve()
          await read.promise
          return undefined
        },
        routes: () => [],
        admit: async () => {
          admissions++
          throw new Error('cancelled request must not admit a credential')
        },
        reportServedStatus: async () => false,
        send: async () => {
          throw new Error('cancelled request must not send')
        },
        attribution: () => {
          throw new Error('cancelled request has no receipt')
        },
        commitState: async () => ({ status: 'unchanged' as const }),
      }
      const location = await transportLocation(
        scope,
        'vault',
        {
          send: async () => {
            throw new Error('cancelled request must not send')
          },
        },
        1,
        source,
      )
      const controller = scope.controller()
      const reason = new DOMException('Request cancelled', 'AbortError')
      const pending = location.serving.execute(transportJob, {
        signal: controller.signal,
        send: async () => {
          throw new Error('legacy sender must not be used')
        },
      })
      const outcome = pending.catch((error: unknown) => error)
      try {
        await scope.wait(entered.promise)
        if (stop === 'caller cancellation') controller.abort(reason)
        else await location.dispose()
        const error = await outcome
        if (stop === 'caller cancellation') expect(error).toBe(reason)
        else
          expect(error).toMatchObject({
            id: 'cancelled',
            message: 'Antigravity request cancelled.',
          })
        expect(admissions).toBe(0)
        expect(networkCalls).toHaveLength(0)
      } finally {
        read.resolve()
        await location.dispose()
        await outcome
      }
    })
  }

  ownedIt(
    'returns a kept receipt 401 without re-admission or retry during a vault outage',
    async (scope) => {
      const clock = vaultWaitClock()
      const vault = await outageVault('opencode', { clock })
      scope.defer(async () => vault.dispose())
      const sends: GaSendInput[] = []
      const location = await transportLocation(
        scope,
        'vault',
        {
          send: async (input) => {
            sends.push(input)
            return sends.length === 1
              ? terminalResponse()
              : new Response('{"error":{"code":401}}', { status: 401 })
          },
        },
        1,
        vault.source,
      )
      const execute = () =>
        location.serving.execute(transportJob, {
          signal: scope.controller().signal,
          send: async () => {
            throw new Error('unused transport')
          },
        })
      try {
        expect((await execute()).status).toBe(200)
        const listsBefore401 = vault.lists()
        vault.unreachable()
        const response = await execute()
        expect(response.status).toBe(401)
        expect(sends).toHaveLength(2)
        expect(
          sends.map((input) => ({
            token: input.auth.access,
            project: input.envelope.project,
          })),
        ).toEqual([
          { token: 'outage-bearer', project: 'outage-project' },
          { token: 'outage-bearer', project: 'outage-project' },
        ])
        expect(await keptReceipts(vault)).toEqual([false, true])
        expect(vault.gets).toHaveLength(2)
        expect(vault.lists()).toBe(listsBefore401)
        expect(vault.reports).toHaveLength(0)
        const refused = await clock.drive(execute())
        expect<string | undefined>(responseRefusal(refused)?.id).toBe(
          'vault_unreachable',
        )
        const entry = Reflect.get(ENGINE_REFUSALS, 'vault_unreachable') as
          | { text: string }
          | undefined
        if (!entry) throw new Error('Missing refusal: vault_unreachable')
        expect(refused.status).toBe(412)
        expect(await refused.json()).toEqual({
          error: {
            code: 412,
            status: 'FAILED_PRECONDITION',
            message: entry.text,
          },
        })
        expect(sends).toHaveLength(2)
        expect(vault.gets.length).toBeGreaterThan(2)
        expect(vault.reports).toHaveLength(0)
      } finally {
        await location.dispose()
      }
    },
  )
  ownedIt(
    'sends the switched-account warmup probe and main request through the override',
    async (scope) => {
      const sends: GaSendInput[] = []
      let probeCancelled = 0
      let observations = 0
      const location = await transportLocation(
        scope,
        'local',
        {
          send: async (input) => {
            sends.push(input)
            if (sends.length === 1)
              return new Response(
                '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"rate limit exceeded"}}',
                {
                  status: 429,
                  headers: {
                    'retry-after': '3600',
                    'content-type': 'application/json',
                  },
                },
              )
            if (sends.length !== 2) return terminalResponse()
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('data: {}\n\n'))
                },
                cancel() {
                  probeCancelled++
                },
              }),
              { headers: { 'content-type': 'text/event-stream' } },
            )
          },
          observeRawSenderSignal: () => {
            observations++
            return undefined
          },
        },
        2,
      )
      try {
        expect(location.runtime.config.config.cache_warmup_on_switch).toBe(true)
        const context = {
          signal: scope.controller().signal,
          send: async () => terminalResponse(),
        }
        expect(
          await (await location.serving.execute(transportJob, context)).text(),
        ).toContain('transport reached')
        expect(sends).toHaveLength(3)
        const probe = sends[1]
        const main = sends[2]
        const prepared = location.prepared.mock.calls[1]?.[0]
        if (!probe || !main || !prepared)
          throw new Error('missing switched sends')
        expectFinalizedSend(probe, prepared)
        expectFinalizedSend(main, prepared)
        expect(probe.auth.access).not.toBe(sends[0]?.auth.access)
        expect(probe.auth.access).toBe(main.auth.access)
        expect(probe.envelope.project).not.toBe(sends[0]?.envelope.project)
        expect(probe.envelope.project).toBe(main.envelope.project)
        expect(probe.signal).toBe(main.signal)
        expect(probeCancelled).toBe(1)
        expect(networkCalls).toHaveLength(0)
        expect(observations).toBe(0)
      } finally {
        await location.dispose()
      }
    },
  )

  ownedIt(
    'preserves finalized bytes, signal and idle timeout without an override',
    async (scope) => {
      const observed: AbortSignal[] = []
      const location = await transportLocation(scope, 'local', {
        observeRawSenderSignal: (signal) => {
          expect(networkCalls).toHaveLength(0)
          observed.push(signal)
          return undefined
        },
      })
      try {
        const controller = scope.controller()
        const response = await location.serving.execute(transportJob, {
          signal: controller.signal,
          send: async () => {
            throw new Error('unused')
          },
        })
        expect(await response.text()).toContain('transport reached')
        expect(networkCalls).toHaveLength(1)
        const call = networkCalls[0]
        const prepared = location.prepared.mock.calls[0]?.[0]
        if (!call || !prepared) throw new Error('missing physical send')
        expect(call.url).toBe(prepared.resolvedUrl)
        expect(call.url).toBe(
          'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
        )
        expect(call.init?.body).toBe(prepared.body)
        expect([...new Headers(call.init?.headers)]).toEqual([
          ...new Headers(prepared.headers),
        ])
        expect(new Headers(call.init?.headers).get('authorization')).toBe(
          'Bearer access-refresh-0',
        )
        expect(JSON.parse(String(call.init?.body)).project).toBe('project-0')
        expect(call.options?.signal).toBe(call.init?.signal)
        expect(observed).toHaveLength(1)
        expect(call.options?.signal).toBe(observed[0])
        expect(call.options?.idleTimeoutMs).toBe(180_000)
      } finally {
        await location.dispose()
      }
    },
  )

  for (const domain of ['local', 'vault'] as const) {
    ownedIt(
      `reaches the ${domain} send override with the finalized physical attempt`,
      async (scope) => {
        const sends: GaSendInput[] = []
        const observed: AbortSignal[] = []
        const location = await transportLocation(scope, domain, {
          send: async (input) => {
            sends.push(input)
            return terminalResponse()
          },
          observeRawSenderSignal: (signal) => {
            observed.push(signal)
            return undefined
          },
        })
        try {
          const response = await location.serving.execute(transportJob, {
            signal: scope.controller().signal,
            send: async () => {
              throw new Error('unused')
            },
          })
          expect(await response.text()).toContain('transport reached')
          expect(sends).toHaveLength(1)
          const sent = sends[0]
          const prepared = location.prepared.mock.calls[0]?.[0]
          if (!sent || !prepared) throw new Error('missing override send')
          expectFinalizedSend(sent, prepared)
          expect(sent.auth.access).toBe(
            domain === 'local' ? 'access-refresh-0' : 'vault-access',
          )
          expect(sent.envelope.project).toBe(
            domain === 'local' ? 'project-0' : 'vault-project',
          )
          expect(Object.keys(sent.auth)).toEqual(['access'])
          expect(networkCalls).toHaveLength(0)
          expect(observed).toHaveLength(0)
          if (domain === 'vault') {
            expect(location.admitted).toEqual([
              { signal: sent.signal, credentialId: 'credential-0' },
            ])
          }
        } finally {
          await location.dispose()
        }
      },
    )

    ownedIt(
      `cancels an in-flight ${domain} override through the real request signal`,
      async (scope) => {
        const reached = Promise.withResolvers<AbortSignal>()
        const observed: AbortSignal[] = []
        const location = await transportLocation(scope, domain, {
          send: ({ signal }) =>
            new Promise<Response>((_resolve, reject) => {
              reached.resolve(signal)
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              })
            }),
          observeRawSenderSignal: (signal) => {
            observed.push(signal)
            return undefined
          },
        })
        try {
          const controller = scope.controller()
          const pending = location.serving.execute(transportJob, {
            signal: controller.signal,
            send: async () => {
              throw new Error('unused')
            },
          })
          const failure = pending.catch((error: unknown) => error)
          const physical = await scope.wait(reached.promise)
          const reason = new DOMException(
            'host cancelled transport',
            'AbortError',
          )
          controller.abort(reason)
          expect(physical.aborted).toBe(true)
          expect(physical.reason).toBe(reason)
          expect(await failure).toBe(reason)
          expect(networkCalls).toHaveLength(0)
          expect(observed).toHaveLength(0)
        } finally {
          await location.dispose()
        }
      },
    )
  }
})

describe('GA vault request when the approved vault serves no accounts', () => {
  const CATEGORY_GRANT = [
    {
      selectorKind: 'category',
      selector: 'antigravity-native',
      operation: 'read',
    },
  ]

  /**
   * Runs one job through a GA vault location whose source is the real vault
   * account source and consumer, over a vault whose listing names no account
   * for this host and reports `grants` and `grantTuples` as given
   * (undefined: a vault too old to report them).
   */
  async function requestOnEmptyVault(
    scope: GaTestCase,
    grants: number | undefined,
    grantTuples: typeof CATEGORY_GRANT | undefined,
  ) {
    const vaultRoot = realpathSync(
      mkdtempSync(
        join(
          process.platform === 'win32' ? tmpdir() : '/tmp',
          'ga-empty-vault-',
        ),
      ),
    )
    scope.defer(async () => rmSync(vaultRoot, { recursive: true, force: true }))
    const tokenPath = join(vaultRoot, 'enrollment-token.json')
    await scope.step(() =>
      writeFile(
        tokenPath,
        JSON.stringify({ token: 'ab'.repeat(32), token_generation: 1 }),
        { mode: 0o600 },
      ),
    )
    const source = realCore.createAntigravityVaultAccountSource({
      claustrum: await scope.step(() => realCore.loadCommonAuthClaustrum()),
      host: 'opencode',
      rosterPath: join(vaultRoot, 'roster.json'),
      tokenPath,
      isCustodyActive: () => true,
      reporterSource: 'direct',
      logger: { warn() {}, debug() {} },
      connect: async () => ({
        listScoped: async () => ({
          view: 'empty-view',
          rows: [],
          grants,
          grantTuples,
        }),
        getScoped: async () => {
          throw new Error('an empty roster admits no send')
        },
        reportAuthFailureScoped: async () => {},
        close() {},
      }),
    })
    scope.defer(async () => source.close())
    const location = await transportLocation(scope, 'vault', {}, 1, source)
    try {
      const response = await location.serving.execute(transportJob, {
        signal: scope.controller().signal,
        send: async () => {
          throw new Error('unused')
        },
      })
      expect(networkCalls).toHaveLength(0)
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.json(),
      }
    } finally {
      await location.dispose()
    }
  }

  /** The no-account 401 every case keeps; only the message differs. */
  const noAccountRefusal = (message: string) => ({
    status: 401,
    headers: {
      'content-type': 'application/json',
      'x-antigravity-error-type': 'no_accounts',
      'x-antigravity-requested-model': 'antigravity-gemini-4-neon',
    },
    body: { error: { code: 401, message, status: 'UNAUTHENTICATED' } },
  })

  ownedIt(
    'says no grant exists and points to the Vault menu without naming the enrollment',
    async (scope) => {
      expect(await requestOnEmptyVault(scope, 0, [])).toEqual(
        noAccountRefusal(
          'Vault access is approved, but the vault has not granted this plugin read access. Open the Vault section of the Antigravity menu for grant instructions.',
        ),
      )
    },
  )

  ownedIt(
    'says the grant reaches no login and gives the reclassify and status commands when a grant exists',
    async (scope) => {
      expect(await requestOnEmptyVault(scope, 1, CATEGORY_GRANT)).toEqual(
        noAccountRefusal(
          [
            'Vault access is approved, but the read grant reaches no Antigravity login in the vault.',
            "The vault operator updates the vault's logins with: ck auth reclassify --from-registry",
            'Then they check them with: ck auth status',
          ].join('\n'),
        ),
      )
    },
  )

  ownedIt(
    'keeps the general vault remedy when the vault does not report grants',
    async (scope) => {
      expect(await requestOnEmptyVault(scope, undefined, undefined)).toEqual(
        noAccountRefusal(realCore.VAULT_ACCOUNT_REMEDY),
      )
    },
  )
})

describe('GA composed request context', () => {
  function job(
    kind: GaBridgeJob['kind'],
    modelID: string,
    variant: string | null = null,
    body = transportJob.body,
    sessionID = 'context-session',
  ): GaBridgeJob {
    return {
      ...transportJob,
      sessionID,
      kind,
      modelID,
      variant,
      url: `https://generativelanguage.googleapis.com/v1beta/models/${modelID}:streamGenerateContent?alt=sse`,
      body,
    }
  }

  function physicalBody(index: number) {
    const call = networkCalls[index]
    if (!call) throw new Error(`Missing physical request ${index}`)
    return JSON.parse(String(call.init?.body))
  }

  function execute(
    location: Awaited<ReturnType<typeof transportLocation>>,
    scope: GaTestCase,
    request: GaBridgeJob,
  ) {
    return scope.step(async () => {
      const response = await location.serving.execute(request, {
        signal: scope.controller().signal,
        send: async () => {
          throw new Error('legacy sender must not be used')
        },
      })
      const text = await response.text()
      return { response, text }
    })
  }

  ownedIt('routes an off-catalog title to the text fallback', async (scope) => {
    const location = await transportLocation(scope, 'local', {})
    try {
      const { response, text } = await execute(
        location,
        scope,
        job('title', 'host-off-catalog-title', 'unavailable-on-original-model'),
      )
      expect(response.status).toBe(200)
      expect(text).toContain('transport reached')
      expect(physicalBody(0).model).toBe('gemini-4-neon-low')
      expect(networkCalls).toHaveLength(1)
    } finally {
      await location.dispose()
    }
  })

  ownedIt(
    'applies the selected registered variant to the wire model and thinking',
    async (scope) => {
      const location = await transportLocation(scope, 'local', {})
      const incidentalDefault = JSON.stringify({
        ...JSON.parse(transportJob.body),
        providerOptions: { google: { thinkingLevel: 'high' } },
        generationConfig: {
          thinkingConfig: { includeThoughts: false, thinkingLevel: 'high' },
        },
      })
      try {
        const { response } = await execute(
          location,
          scope,
          job('primary', 'antigravity-gemini-4-neon', 'low', incidentalDefault),
        )
        expect(response.status).toBe(200)
        expect(networkCalls).toHaveLength(1)
        const body = physicalBody(0)
        expect(body.model).toBe('gemini-4-neon-low')
        // Neon uses the captured LOW level rather than the host's incidental budget.
        expect(body.request.generationConfig.thinkingConfig).toEqual({
          includeThoughts: true,
          thinkingLevel: 'LOW',
        })
        expect(body.request).not.toHaveProperty('providerOptions')
      } finally {
        await location.dispose()
      }
    },
  )

  ownedIt(
    'native default variant reaches the base model transport instead of returning 412',
    async (scope) => {
      const sends: GaSendInput[] = []
      const location = await transportLocation(scope, 'local', {
        send: async (input) => {
          sends.push(input)
          return terminalResponse()
        },
      })
      const modelID = 'antigravity-gemini-4-neon'
      const ownership = new GaRequestOwnership()
      let capturedJob: GaBridgeJob | undefined
      const event: GaHttpRequestEvent = {
        sessionID: 'native-default-session',
        kind: 'primary',
        model: { id: modelID, providerID: 'google', variant: 'default' },
        request: new Request(
          `https://generativelanguage.googleapis.com/v1beta/models/${modelID}:streamGenerateContent?alt=sse`,
          {
            method: 'POST',
            headers: { 'x-goog-api-key': placeholderSecret('google') },
            body: transportJob.body,
          },
        ),
      }
      try {
        await rewriteGaHttpRequest(event, {
          bridge: {
            rewrite: (original, job) => {
              capturedJob = job
              return original
            },
          },
          isRegisteredModel: (id) => id === modelID,
          env: {},
          ownership,
        })
        if (!capturedJob) throw new Error('the request hook created no GA job')
        const response = await location.serving.execute(capturedJob, {
          signal: scope.controller().signal,
          send: async () => {
            throw new Error('legacy sender must not be used')
          },
        })
        expect(response.status).toBe(200)
        expect(await response.text()).toContain('transport reached')
        expect(sends).toHaveLength(1)
        expect(sends.map((send) => send.kind)).toEqual(['primary'])
        expect(sends[0]?.envelope.model).toBe('gemini-4-neon-high')
      } finally {
        await location.dispose()
        ownership.clear()
      }
    },
  )

  ownedIt(
    'owned seeded default request reaches the composed sender with pool bearer and prepared envelope',
    async (scope) => {
      const { prepareGaRoot, seedGaHost } = await import(
        '../../../e2e-tests/src/opencode-ga-harness.ts'
      )
      const fixtureRoot = mkdtempSync(join(tmpdir(), 'ga-seeded-default-'))
      scope.defer(async () =>
        rmSync(fixtureRoot, { recursive: true, force: true }),
      )
      const paths = prepareGaRoot(fixtureRoot)
      seedGaHost(
        paths,
        '/owned/wrapper',
        'http://127.0.0.1:1234',
        0,
        false,
        'ga-ownership-pool-login',
      )
      const config = JSON.parse(
        readFileSync(join(paths.opencodeConfig, 'opencode.json'), 'utf8'),
      )
      const sends: GaSendInput[] = []
      const reached = Promise.withResolvers<GaSendInput>()
      const location = await transportLocation(scope, 'local', {
        send: (input) => {
          sends.push(input)
          reached.resolve(input)
          return new Promise<Response>((_resolve, reject) => {
            input.signal.addEventListener(
              'abort',
              () => reject(input.signal.reason),
              { once: true },
            )
          })
        },
      })
      const modelID = 'antigravity-gemini-4-neon-medium'
      const ownership = new GaRequestOwnership()
      let capturedJob: GaBridgeJob | undefined
      const event: GaHttpRequestEvent = {
        sessionID: 'seeded-default-session',
        kind: 'primary',
        model: { id: modelID, providerID: 'google', variant: 'default' },
        request: new Request(
          `${config.providers.google.settings.baseURL}/models/${modelID}:streamGenerateContent?alt=sse`,
          {
            method: 'POST',
            headers: { 'x-goog-api-key': placeholderSecret('google') },
            body: transportJob.body,
          },
        ),
      }
      try {
        await rewriteGaHttpRequest(event, {
          bridge: {
            rewrite: (original, job) => {
              capturedJob = job
              return original
            },
          },
          isRegisteredModel: (id) => id === modelID,
          env: {},
          ownership,
        })
        if (!capturedJob) throw new Error('the request hook created no GA job')
        expect(capturedJob.variant).toBeNull()
        const controller = scope.controller()
        const signal = controller.signal
        const pending = location.serving.execute(capturedJob, {
          signal,
          send: async () => {
            throw new Error('legacy sender must not be used')
          },
        })
        const failure = pending.catch((error: unknown) => error)
        await scope.wait(Promise.race([reached.promise, pending]))
        expect(sends).toHaveLength(1)
        expect(sends.map((send) => send.kind)).toEqual(['primary'])
        expect(sends[0]?.auth).toEqual({ access: 'access-refresh-0' })
        expect(sends[0]?.envelope.project).toBe('project-0')
        expect(sends[0]?.envelope.model).toBe('gemini-4-neon-medium')
        const sent = sends[0]
        const prepared = location.prepared.mock.calls[0]?.[0]
        if (!sent || !prepared) throw new Error('missing prepared primary send')
        expect(prepared.body).toBe(JSON.stringify(sent.envelope))
        expect(new Headers(prepared.headers).get('authorization')).toBe(
          'Bearer access-refresh-0',
        )
        expect(sent.signal.aborted).toBe(false)
        expect(signal.aborted).toBe(false)
        const reason = new DOMException('job cancelled', 'AbortError')
        controller.abort(reason)
        expect(sent.signal.aborted).toBe(true)
        expect(sent.signal.reason).toBe(reason)
        expect(await failure).toBe(reason)
        expect(networkCalls).toHaveLength(0)
      } finally {
        await location.dispose()
        ownership.clear()
      }
    },
  )

  ownedIt(
    'keeps a registered title target and its selected variant',
    async (scope) => {
      const location = await transportLocation(scope, 'local', {})
      try {
        const { response } = await execute(
          location,
          scope,
          job(
            'title',
            'antigravity-gemini-4-neon',
            'medium',
            JSON.stringify({
              ...JSON.parse(transportJob.body),
              generationConfig: { thinkingConfig: { thinkingLevel: 'high' } },
            }),
          ),
        )
        expect(response.status).toBe(200)
        expect(networkCalls).toHaveLength(1)
        const body = physicalBody(0)
        expect(body.model).toBe('gemini-4-neon-medium')
        // The selected Neon tier determines the Antigravity thinking level.
        expect(body.request.generationConfig.thinkingConfig).toEqual({
          includeThoughts: true,
          thinkingLevel: 'MEDIUM',
        })
      } finally {
        await location.dispose()
      }
    },
  )

  ownedIt(
    'refuses unavailable and disabled variants without a physical send',
    async (scope) => {
      const location = await transportLocation(scope, 'local', {})
      const variants =
        realCore.getPublicModelDefinitions()['antigravity-gemini-4-neon']!
          .variants!
      const original = variants.low!
      variants.low = { ...original, disabled: true }
      try {
        for (const kind of [
          'primary',
          'compaction',
          'generate',
          'title',
        ] as const) {
          for (const variant of ['not-registered', 'low', 'toString']) {
            const { response, text } = await execute(
              location,
              scope,
              job(kind, 'antigravity-gemini-4-neon', variant),
            )
            expect(response.status).toBe(412)
            expect(JSON.parse(text)).toEqual({
              error: {
                code: 412,
                status: 'FAILED_PRECONDITION',
                message:
                  'This Antigravity thinking level is not offered. Choose another thinking level.',
              },
            })
            expect(networkCalls).toHaveLength(0)
          }
        }
      } finally {
        variants.low = original
        await location.dispose()
      }
    },
  )

  ownedIt(
    'isolates every auxiliary kind without changing primary steps',
    async (scope) => {
      const location = await transportLocation(scope, 'local', {})
      const begin = spyOn(AgySessionRegistry.prototype, 'beginRequest')
      const neon = 'antigravity-gemini-4-neon'
      const payload = (count: number) =>
        JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: Array.from({ length: count }, (_, i) => ({
                text: `Part ${i}`,
              })),
            },
          ],
        })
      try {
        for (const count of [1, 3, 2]) {
          await execute(
            location,
            scope,
            job('primary', neon, null, payload(count), 'all-primary'),
          )
        }
        await execute(
          location,
          scope,
          job('primary', neon, null, payload(1), 'mixed'),
        )
        for (const kind of ['title', 'compaction', 'generate'] as const) {
          await execute(
            location,
            scope,
            job(
              kind,
              'antigravity-claude-sonnet-5-5',
              null,
              payload(5),
              'mixed',
            ),
          )
        }
        for (const count of [3, 2]) {
          await execute(
            location,
            scope,
            job('primary', neon, null, payload(count), 'mixed'),
          )
        }
        expect(networkCalls).toHaveLength(9)
        expect(
          begin.mock.calls.map(([identity]) => identity.sessionId),
        ).toEqual([
          'all-primary',
          'all-primary',
          'all-primary',
          'mixed',
          'mixed#title',
          'mixed#compaction',
          'mixed#generate',
          'mixed',
          'mixed',
        ])
        const bodies = Array.from({ length: 9 }, (_, i) => physicalBody(i))
        const control = bodies.slice(0, 3)
        const primary = [bodies[3], bodies[7], bodies[8]]
        for (const sequence of [control, primary]) {
          // Antigravity CLI 1.5.8 numbers steps by contents entries, regardless of part counts or auxiliary requests.
          expect(sequence.map((body) => body.requestId.split('/')[4])).toEqual(
            sequence.map((body) => String(body.request.contents.length)),
          )
          expect(
            sequence.map((body) => body.request.labels.last_step_index),
          ).toEqual(
            sequence.map((body) => String(body.request.contents.length - 1)),
          )
          expect(
            new Set(sequence.map((body) => body.request.labels.trajectory_id))
              .size,
          ).toBe(1)
          expect(
            sequence.map((body) => body.request.labels.used_claude),
          ).toEqual(['false', 'false', 'false'])
        }
        const auxiliaries = bodies.slice(4, 7)
        expect(
          new Set(
            [primary[0], ...auxiliaries].map(
              (body) => body.request.labels.trajectory_id,
            ),
          ).size,
        ).toBe(4)
        expect(
          new Set(
            [primary[0], ...auxiliaries].map(
              (body) => body.requestId.split('/')[1],
            ),
          ).size,
        ).toBe(4)
        for (const body of auxiliaries) {
          expect(body.request.labels.last_step_index).toBe(
            String(body.request.contents.length - 1),
          )
          expect(body.requestId.split('/')[4]).toBe(
            String(body.request.contents.length),
          )
          expect(body.request.labels.used_claude).toBe('true')
        }
      } finally {
        begin.mockRestore()
        await location.dispose()
      }
    },
  )
})

describe('GA quota check authorization', () => {
  it('defaults absent purpose to required and skips refresh only on explicit advisory purpose', async () => {
    const { repository, ref, exchanged, cleanup } = await freshRepository()
    try {
      expect(
        (await authorizeGaQuotaCheck(repository, { rowRef: ref }, Date.now))
          .status,
      ).toBe('authorized')
      expect(exchanged).toEqual(['refresh-quota'])
      const expiredNow = () => Date.now() + 7_200_000
      expect(
        await authorizeGaQuotaCheck(
          repository,
          { rowRef: ref },
          expiredNow,
          'advisory',
        ),
      ).toEqual({ status: 'skipped', reason: 'refresh-needed' })
      expect(exchanged).toEqual(['refresh-quota'])
      expect(
        (
          await authorizeGaQuotaCheck(
            repository,
            { rowRef: ref },
            expiredNow,
            'required',
          )
        ).status,
      ).toBe('authorized')
      expect(exchanged).toEqual(['refresh-quota', 'refresh-quota'])
    } finally {
      await cleanup()
    }
  })

  for (const caller of ['manual', 'poller'] as const) {
    it(`${caller} quota still refreshes required credentials without advisory opt-in`, async () => {
      let issueExpired = true
      const {
        repository,
        ref: loginRef,
        exchanged,
        cleanup,
      } = await freshRepository({
        expiresAt: () => Date.now() + (issueExpired ? -3_600_000 : 3_600_000),
      })
      const seeded = await repository.refresh(loginRef)
      if (seeded.status !== 'rotated')
        throw new Error('expired credential unavailable')
      const ref = seeded.ref
      issueExpired = false
      exchanged.length = 0
      const manager = AccountManager.fromRepository(await repository.read(), {
        repository,
      })
      let quotaCalls = 0
      const transport = async () => {
        quotaCalls++
        return new Response(RECOGNIZED_QUOTA_SUMMARY_JSON, {
          headers: { 'content-type': 'application/json' },
        })
      }
      const ensureProject = async (
        auth: ReturnType<typeof manager.toAuthDetails>,
      ) => ({ auth, effectiveProjectId: 'project-q' })
      const quota = createQuotaManager({
        keyOf: (account) => account.refreshToken,
        fetchAccountQuota: createGaFetchAccountQuota({
          repository,
          now: Date.now,
          logger: { debug: () => {} },
          overrides: {
            ensureProjectContext: ensureProject,
            quotaFetch: transport,
          },
        }),
      })
      const service = createStoreQuotaService({
        manager,
        repository,
        logger: {
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
        },
        credentials: {
          ...createLocalAccountCredentials(manager, { repository }),
          ensureProject,
        },
        transport: () => transport,
      })
      let poller: BackgroundQuotaRefresh | undefined
      try {
        if (caller === 'manual') {
          await service.checkStoreQuota([ref])
        } else {
          const snapshots = createMemoryQuotaSnapshots()
          const observed = Promise.withResolvers<void>()
          const write = snapshots.write
          snapshots.write = async (state) => {
            await write(state)
            observed.resolve()
          }
          poller = new BackgroundQuotaRefresh({
            intervalMs: 60_000,
            snapshots,
            getAccountManager: () => manager,
            quotaManager: quota,
            random: () => 0,
          })
          poller.start()
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              observed.promise,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () => reject(new Error('poller quota was not reached')),
                  3_000,
                )
              }),
            ])
          } finally {
            clearTimeout(timer)
          }
        }
        expect(exchanged).toEqual(['refresh-quota'])
        expect(quotaCalls).toBe(1)
      } finally {
        await poller?.dispose()
        await quota.dispose()
        await service.dispose()
        await manager.dispose()
        await cleanup()
      }
    })
  }

  it('refuses a target without a captured ref', async () => {
    const { repository, exchanged, cleanup } = await freshRepository()
    try {
      expect(await authorizeGaQuotaCheck(repository, {}, Date.now)).toEqual({
        status: 'refused',
        reason: 'unattributed',
      })
      expect(exchanged).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('refreshes the captured credential through the repository', async () => {
    const { repository, ref, exchanged, cleanup } = await freshRepository()
    try {
      const result = await authorizeGaQuotaCheck(
        repository,
        { rowRef: ref },
        Date.now,
      )
      expect(result).toMatchObject({
        status: 'authorized',
        auth: { access: 'access-fresh', refresh: 'refresh-quota|project-q' },
      })
      expect(exchanged).toEqual(['refresh-quota'])
      // A second check reuses the stored, unexpired token.
      await authorizeGaQuotaCheck(repository, { rowRef: ref }, Date.now)
      expect(exchanged).toEqual(['refresh-quota'])
    } finally {
      await cleanup()
    }
  })

  it('fetches quota with the bearer of the manager target it was handed', async () => {
    const { repository, exchanged, cleanup } = await freshRepository()
    try {
      const manager = AccountManager.fromRepository(await repository.read(), {
        repository,
      })
      const calls: { url: string; authorization: string | null }[] = []
      const fetchQuota = createGaFetchAccountQuota({
        repository,
        now: Date.now,
        logger: { debug: () => undefined },
        overrides: {
          ensureProjectContext: async (auth) => ({
            auth,
            effectiveProjectId: 'project-q',
          }),
          quotaFetch: async (url, init) => {
            calls.push({
              url,
              authorization: new Headers(init.headers).get('authorization'),
            })
            return new Response(
              url.includes('retrieveUserQuotaSummary')
                ? RECOGNIZED_QUOTA_SUMMARY_JSON
                : '{"buckets":[]}',
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          },
        },
      })
      const [target] = manager.getAccountsForQuotaCheck()
      if (!target) throw new Error('missing target')
      const result = await fetchQuota(target, new AbortController().signal)
      expect(result.status).toBe('ok')
      expect(exchanged).toEqual(['refresh-quota'])
      expect(calls.length).toBeGreaterThan(0)
      expect(
        calls.every((call) => call.authorization === 'Bearer access-fresh'),
      ).toBe(true)
      expect(
        calls.every((call) => call.url.startsWith(ANTIGRAVITY_QUOTA_ENDPOINT)),
      ).toBe(true)

      const { rowRef: _dropped, ...unattributed } = target
      const refused = await fetchQuota(
        unattributed,
        new AbortController().signal,
      )
      expect(refused).toMatchObject({
        status: 'error',
        error: 'quota check refused (unattributed)',
      })
    } finally {
      await cleanup()
    }
  })

  it('keeps GA quota failures on daily instead of recording the production pool', async () => {
    for (const failure of [
      { name: '429', response: 429 },
      { name: '503', response: 503 },
      { name: 'network error', response: null },
    ]) {
      const { repository, cleanup } = await freshRepository()
      try {
        const manager = AccountManager.fromRepository(await repository.read(), {
          repository,
        })
        const calls: string[] = []
        const fetchQuota = createGaFetchAccountQuota({
          repository,
          now: Date.now,
          logger: { debug: () => undefined },
          overrides: {
            ensureProjectContext: async (auth) => ({
              auth,
              effectiveProjectId: 'project-q',
            }),
            quotaFetch: async (url) => {
              calls.push(url)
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
                  '{"groups":[{"displayName":"Gemini","buckets":[{"bucketId":"gemini-weekly","remainingFraction":0.91}]}]}',
                )
              }
              if (failure.response === null)
                throw new Error('daily unavailable')
              return new Response('daily unavailable', {
                status: failure.response,
              })
            },
          },
        })
        const [target] = manager.getAccountsForQuotaCheck()
        if (!target) throw new Error('missing target')
        const result = await fetchQuota(target, new AbortController().signal)

        expect(result.status, failure.name).toBe('error')
        expect(result.quota, failure.name).toBeUndefined()
        expect(calls.length, failure.name).toBeGreaterThan(0)
        expect(
          calls.some((url) => url.includes('fetchAvailableModels')),
          failure.name,
        ).toBe(true)
        expect(
          calls.every((url) => url.startsWith(ANTIGRAVITY_QUOTA_ENDPOINT)),
          failure.name,
        ).toBe(true)
        expect(JSON.stringify(result)).not.toContain('0.91')
      } finally {
        await cleanup()
      }
    }
  })

  it('never checks a stale target on its successor, even with the same token and position', async () => {
    const { repository, ref, exchanged, cleanup } = await freshRepository()
    try {
      const manager = AccountManager.fromRepository(await repository.read(), {
        repository,
      })
      const [target] = manager.getAccountsForQuotaCheck()
      if (!target) throw new Error('missing target')
      // Same position, same refresh token; only the credential epoch moved on.
      await repository.replaceCredential(ref, {
        refreshToken: 'refresh-quota',
        disabled: 'keep',
      })
      const requests: string[] = []
      const fetchQuota = createGaFetchAccountQuota({
        repository,
        now: Date.now,
        logger: { debug: () => undefined },
        overrides: {
          quotaFetch: async (url) => {
            requests.push(url)
            return new Response('{}')
          },
        },
      })
      expect(
        await fetchQuota(target, new AbortController().signal),
      ).toMatchObject({
        status: 'error',
        error: 'quota check refused (stale)',
      })
      expect(requests).toEqual([])
      expect(exchanged).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('refuses a target whose credential was replaced, never checking its successor', async () => {
    const { repository, ref, exchanged, cleanup } = await freshRepository()
    try {
      await repository.replaceCredential(ref, {
        refreshToken: 'refresh-replacement',
        disabled: 'keep',
      })
      expect(
        await authorizeGaQuotaCheck(repository, { rowRef: ref }, Date.now),
      ).toEqual({ status: 'refused', reason: 'stale' })
      expect(exchanged).toEqual([])
    } finally {
      await cleanup()
    }
  })
})

describe('createGaHostSlotReader', () => {
  const reader = (active: unknown, resolved: unknown) =>
    createGaHostSlotReader(
      {
        active: async (id: string) => {
          expect(id).toBe('google')
          return active
        },
        resolve: async () => resolved,
      },
      'google',
    )

  it('reads the host sign-in in the shape the vault library classifies', async () => {
    expect(await reader(undefined, undefined)()).toBeUndefined()
    expect(
      await reader(
        { id: 'connection-1' },
        {
          type: 'oauth',
          methodID: 'oauth',
          refresh: 'host-refresh',
          access: 'host-access',
          expires: 5,
          metadata: { email: 'x' },
        },
      )(),
    ).toEqual({
      type: 'oauth',
      refresh: 'host-refresh',
      access: 'host-access',
      expires: 5,
    })
    expect(
      await reader({ id: 'connection-2' }, { type: 'key', key: 'host-key' })(),
    ).toEqual({ type: 'api', key: 'host-key' })
  })

  it('refuses an active connection it cannot resolve or understand', async () => {
    await expect(reader({ id: 'c' }, undefined)()).rejects.toThrow(
      'could not be resolved',
    )
    await expect(reader({ id: 'c' }, { type: 'other' })()).rejects.toThrow(
      'unknown shape',
    )
  })
})

describe('createGaLocationServices (production factory)', () => {
  it('serves same-read state and exact-credential menu actions over a real store, then disposes', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ga-factory-')))
    const previous = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    }
    // Every user-level path the runtime derives lands under the test root.
    process.env.OPENCODE_CONFIG_DIR = join(root, 'config')
    process.env.XDG_CONFIG_HOME = join(root, 'xdg')
    try {
      const directory = join(root, 'location')
      const { mkdirSync } = await import('node:fs')
      mkdirSync(directory)
      mkdirSync(join(directory, '.opencode'))
      // This test measures manual quota actions. Automatic refreshes would
      // change the same counters before the account is disabled.
      await writeFile(
        join(directory, '.opencode', 'antigravity.json'),
        JSON.stringify({
          background_quota_refresh: false,
          proactive_token_refresh: false,
        }),
      )
      const legacyPath = join(root, 'config', GA_ACCOUNTS_FILE)
      const modules = await loadCommonAuthStoreModules()
      await initializeFreshAccountStore(modules, { legacyPath, now: Date.now })
      const admission = await readAccountStoreAdmission(
        legacyPath,
        modules,
        Date.now,
      )
      if (admission.status !== 'active') throw new Error(admission.status)
      const seed = createAccountRepositoryFactory(modules)({
        paths: admission.paths,
        now: Date.now,
        exchange: async () => {
          throw new Error('token exchange is not part of this test')
        },
      })
      for (const name of ['one', 'two']) {
        await seed.login({
          id: crypto.randomUUID(),
          refreshToken: `refresh-${name}`,
          metadata: {
            email: `${name}@example.com`,
            addedAt: 1,
            lastUsed: 1,
            // A managed project needs no project discovery request.
            managedProjectId: `managed-${name}`,
          },
        })
      }
      await seed.dispose()

      const observed: HarnessAccountsObservation[] = []
      const exchanged: string[] = []
      const notices: unknown[] = []
      const signIns: string[] = []
      const quotaRequests: { url: string; authorization: string | null }[] = []
      const services = await createGaLocationServices({
        directory,
        overrides: {
          refreshAccessToken: async (refreshToken) => {
            exchanged.push(refreshToken)
            return {
              access: `access-for-${refreshToken}`,
              refresh: refreshToken,
              expires: Date.now() + 3_600_000,
            }
          },
          quotaFetch: async (url, init) => {
            quotaRequests.push({
              url,
              authorization: new Headers(init.headers).get('authorization'),
            })
            return new Response(
              url.includes('retrieveUserQuotaSummary')
                ? RECOGNIZED_QUOTA_SUMMARY_JSON
                : '{"buckets":[]}',
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          },
          oauth: {
            authorize: async () => ({
              url: 'https://accounts.example/auth?state=state-1',
              verifier: 'verifier-1',
              projectId: '',
            }),
            waitForCode: async (state) => {
              signIns.push(`wait:${state}`)
              return 'code-1'
            },
            exchange: async (code, state) => {
              signIns.push(`exchange:${code}:${state}`)
              return {
                type: 'success',
                refresh: 'refresh-one-reauthorized|',
                access: 'access-reauthorized',
                expires: Date.now() + 3_600_000,
                email: 'one@example.com',
                projectId: '',
              }
            },
          },
          observeAccountSnapshot: (observation) => {
            observed.push(observation)
            return undefined
          },
        },
      })
      expect(Object.keys(services.runtime)).not.toContain('sidebarStateFile')
      const runtime = await createLocationRuntime({
        ...services.runtime,
        directory,
        operatorSettingsRegistry: createOperatorSettingsRegistry(),
      })
      try {
        const serving = await services.start({
          runtime,
          generation: 'g-test',
          send: async () => new Response('not used'),
          notify: (_scope, entry) => {
            notices.push(entry)
            return null
          },
          isConnected: () => false,
        })
        const signal = new AbortController().signal
        const read = await serving.state.read({
          scope: { kind: 'sessionless' },
          signal,
        })
        if (read.accounts.kind !== 'complete') throw new Error('over limit')
        expect(read.accounts.rows).toHaveLength(2)
        expect(runtime.backgroundQuotaRefresh).toBeNull()
        expect(runtime.refreshQueue()).toBeNull()
        expect(observed.map((entry) => entry.readSeq)).toEqual([read.readSeq])
        const text = JSON.stringify(read)
        expect(text).not.toContain('@example.com')
        expect(text).not.toContain('refresh-')

        // A client learns the menu's item ids from any apply answer; an
        // action the menu does not offer answers with the current menu.
        const scope = { kind: 'sessionless' } as const
        const probe = await serving.commands.apply({
          request: {
            command: 'antigravity',
            sectionId: 'accounts',
            actionId: 'not-an-action',
          },
          scope,
          signal,
        })
        expect(probe).toMatchObject({ ok: false, code: 'unavailable' })
        const items =
          probe.menu.sections.find((section) => section.id === 'accounts')
            ?.items ?? []
        const second = items[1]
        const disable = second?.actions.find(({ label }) => label === 'Disable')
        if (!second || !disable)
          throw new Error('No second account Disable action')
        expect(JSON.stringify(probe)).not.toContain('@example.com')
        const result = await serving.commands.apply({
          request: {
            command: 'antigravity',
            sectionId: 'accounts',
            itemId: second.id,
            actionId: disable.id,
          },
          scope,
          signal,
        })
        expect(result.ok).toBe(true)
        expect(observed.at(-1)?.accounts.map((entry) => entry.enabled)).toEqual(
          [true, true],
        )
        const after = await serving.state.read({
          scope: { kind: 'sessionless' },
          signal,
        })
        expect(observed.at(-1)?.readSeq).toBe(after.readSeq)
        expect(observed.at(-1)?.accounts.map((entry) => entry.enabled)).toEqual(
          [true, false],
        )
        expect(typeof serving.execute).toBe('function')

        // The menu's quota check goes through the store quota service: the
        // enabled account's token is refreshed through the repository and
        // its requests carry exactly that bearer; the disabled one is not
        // checked.
        const checked = await serving.commands.apply({
          request: {
            command: 'antigravity',
            sectionId: 'quota',
            actionId: 'refresh',
          },
          scope,
          signal,
        })
        expect(exchanged).toEqual(['refresh-one'])
        expect(quotaRequests.length).toBeGreaterThan(0)
        expect(
          quotaRequests.every(
            (request) =>
              request.authorization === 'Bearer access-for-refresh-one',
          ),
        ).toBe(true)
        expect(checked.text).toMatch(/^Quota checked for 1 of 2 accounts/)

        // Reauthorize the first account from its menu item: the action
        // answers once the sign-in waits for the browser, and the new login
        // then replaces exactly that row's credential and reaches routing.
        const reauthorized = await serving.commands.apply({
          request: {
            command: 'antigravity',
            sectionId: 'accounts',
            itemId: items[0]?.id ?? '',
            actionId: 'reauthorize',
          },
          scope,
          signal,
        })
        expect(reauthorized.text).toContain('Waiting for the browser')
        for (let attempt = 0; attempt < 50; attempt += 1) {
          if (JSON.stringify(notices).includes('Account reauthorized.')) break
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        expect(JSON.stringify(notices)).toContain('Account reauthorized.')
        expect(signIns).toEqual(['wait:state-1', 'exchange:code-1:state-1'])
        const stored = await createAccountRepositoryFactory(modules)({
          paths: admission.paths,
          now: Date.now,
          exchange: async () => {
            throw new Error('not used')
          },
        })
        try {
          const rows = await stored.read()
          if (rows.status !== 'ready') throw new Error(rows.status)
          expect(rows.rows.map((row) => row.credential?.refreshToken)).toEqual([
            'refresh-one-reauthorized',
            'refresh-two',
          ])
        } finally {
          await stored.dispose()
        }
        const routed = runtime.accounts()
        expect(
          routed?.getAccounts().map((account) => account.parts.refreshToken),
        ).toEqual(['refresh-one-reauthorized', 'refresh-two'])
      } finally {
        await services.dispose()
        await runtime.dispose()
      }
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps an uninitialized local store unopened and refuses its first local admission without creating it', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ga-factory-empty-')))
    let getRepository:
      | (() => Promise<
          import('@cortexkit/antigravity-auth-core').AccountRepository
        >)
      | undefined
    let moduleLoads = 0
    const factory = createGaLocationServicesFactory({
      loadStoreModules: async () => {
        moduleLoads++
        return loadCommonAuthStoreModules()
      },
      resolveAccountFile: (directory) => join(directory, GA_ACCOUNTS_FILE),
      now: Date.now,
      runtime: (input) => {
        getRepository = input.getRepository
        return createGaRuntimeCollaborators({
          ...input,
          accounts: { current: null, quotaLogger: null },
          now: Date.now,
        })
      },
      createPipeline: async () => {
        throw new Error('no pipeline before admission')
      },
    })
    const services = await factory({ directory: root, overrides: {} })
    try {
      const { readdirSync } = await import('node:fs')
      expect(moduleLoads).toBe(0)
      expect(readdirSync(root)).toEqual([])
      if (!getRepository) throw new Error('repository binding missing')
      await expect(getRepository()).rejects.toThrow('not initialized')
      expect(moduleLoads).toBe(1)
      expect(readdirSync(root)).toEqual([])
    } finally {
      await services.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('GA vault custody location', () => {
  it('[hosted] refuses unavailable hosted custody without opening or producing local account state', async () => {
    await withVaultHost('thalamus', undefined, async () => {
      const root = realpathSync(
        mkdtempSync(join(tmpdir(), 'ga-hosted-unavailable-')),
      )
      const previous = {
        OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      }
      process.env.OPENCODE_CONFIG_DIR = join(root, 'config')
      process.env.XDG_CONFIG_HOME = join(root, 'xdg')
      const local = mock(() => {
        throw new Error('local work must stay dormant')
      })
      const custody = createOpenCodeVaultCustody({
        vaultDir: join(root, 'vault'),
        accountFile: join(root, 'accounts.json'),
        readHostSlot: local,
        connectionFile: local,
        connect: local,
        reporterSource: 'direct',
      })
      const factory = createGaLocationServicesFactory({
        loadStoreModules: local,
        resolveAccountFile: () => join(root, 'accounts.json'),
        now: Date.now,
        runtime: (input) =>
          createGaRuntimeCollaborators({
            ...input,
            accounts: { current: null, quotaLogger: null },
            now: Date.now,
          }),
        createPipeline: local,
        custody: () => custody,
        fetchVaultQuota: local,
      })
      const services = await factory({
        directory: root,
        overrides: { send: local, refreshAccessToken: local },
      })
      const runtime = await createLocationRuntime({
        ...services.runtime,
        directory: root,
        operatorSettingsRegistry: createOperatorSettingsRegistry(),
      })
      try {
        const serving = await services.start({
          runtime,
          generation: 'hosted',
          send: local,
          notify: () => null,
          isConnected: () => false,
        })
        const claustrum = await realCore.loadCommonAuthClaustrum()
        await expect(
          serving.execute(transportJob, {
            signal: new AbortController().signal,
            send: local,
          }),
        ).rejects.toBeInstanceOf(claustrum.ClaustrumUnreachableError)
        expect(local).not.toHaveBeenCalled()
      } finally {
        await runtime.dispose()
        await services.dispose()
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        rmSync(root, { recursive: true, force: true })
      }
    })
  })
  it("serves the vault's accounts without a local store, with settings and the Vault section", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ga-vault-')))
    const previous = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    }
    process.env.OPENCODE_CONFIG_DIR = join(root, 'config')
    process.env.XDG_CONFIG_HOME = join(root, 'xdg')
    try {
      const routes = [
        {
          routeId: 'route-a',
          credentialId: 'credential-a',
          accountIdentity: 'identity-a',
          label: 'vault-a@example.com',
          email: 'vault-a@example.com',
        },
      ]
      let refreshed = 0
      let disposed = 0
      let localModuleLoads = 0
      let mode: 'local' | 'custody' | 'unreadable' = 'custody'
      let localConstructions = 0
      let localDisposals = 0
      let localRefreshes = 0
      const generations: string[] = []
      const committed: unknown[] = []
      const source = {
        refresh: async () => {
          refreshed += 1
          return undefined
        },
        routes: () => routes,
        admit: async () => {
          throw new Error('no send in this test')
        },
        reportServedStatus: async () => false,
        attribution: () => {
          throw new Error('no admission in this test')
        },
        commitState: async (
          by: { routeId: string; credentialId: string; recordVersion: number },
          update: (
            current: undefined,
          ) => { quota?: unknown } | null | undefined,
        ) => {
          const next = update(undefined)
          committed.push({ by, quota: next?.quota })
          return {
            status: 'written' as const,
            state: {
              observed: {
                routeId: by.routeId,
                credentialId: by.credentialId,
                recordVersion: by.recordVersion,
              },
            },
          }
        },
        send: async () => {
          throw new Error('no send in this test')
        },
      }
      const factory = createGaLocationServicesFactory({
        loadStoreModules: async () => {
          localModuleLoads++
          return loadCommonAuthStoreModules()
        },
        resolveAccountFile: (directory) =>
          join(directory, 'antigravity-accounts.json'),
        now: Date.now,
        runtime: (input) =>
          createGaRuntimeCollaborators({
            ...input,
            accounts: { current: null, quotaLogger: null },
            now: Date.now,
          }),
        createPipeline: async (input) => {
          localConstructions++
          generations.push(input.generation)
          return {
            execute: async () => {
              await input.assertAdmission?.()
              return new Response('local send')
            },
            refreshAccounts: async () => {
              await input.assertAdmission?.()
              localRefreshes++
            },
            dispose: async () => {
              localDisposals++
            },
          }
        },
        fetchVaultQuota: async ({ ref }) => ({
          quota: {
            groups: { gemini: { remainingFraction: 0.25, modelCount: 3 } },
            modelCount: 3,
          },
          quotaAttribution: {
            routeId: ref.routeId,
            credentialId: ref.credentialId,
            accountIdentity: ref.accountIdentity,
            recordVersion: 4,
          },
        }),
        custody: () => ({
          readMode: async () =>
            mode === 'unreadable'
              ? { ok: false, reason: 'unreadable' }
              : { ok: true, record: { version: 1, mode } },
          custodySource: async () => source,
          // A route's stored state, written for its current credential: the
          // cooldown comes back on restart.
          readState: async () => ({
            schemaVersion: 1,
            accounts: {
              'identity-a': {
                observed: {
                  routeId: 'route-a',
                  credentialId: 'credential-a',
                  recordVersion: 3,
                },
                metadata: {
                  addedAt: 1,
                  lastUsed: 2,
                  coolingDownUntil: Date.now() + 600_000,
                  cooldownReason: 'auth-failure',
                },
              },
            },
          }),
          menuSection: () => ({
            id: 'vault',
            title: 'Vault',
            build: () => ({
              lines: [`Mode: ${mode}`],
              actions: [
                {
                  id: mode === 'local' ? 'use-vault' : 'use-local',
                  label: 'Switch account source',
                  run: async () => {
                    mode = mode === 'local' ? 'custody' : 'local'
                    return 'Account source changed'
                  },
                },
              ],
            }),
          }),
          dispose: async () => {
            disposed += 1
          },
        }),
      })
      const directory = join(root, 'location')
      const { mkdirSync } = await import('node:fs')
      mkdirSync(directory)
      const services = await factory({ directory, overrides: {} })
      const runtime = await createLocationRuntime({
        ...services.runtime,
        directory,
        operatorSettingsRegistry: createOperatorSettingsRegistry(),
      })
      try {
        const notices: unknown[] = []
        const serving = await services.start({
          runtime,
          generation: 'g-vault',
          send: async () => new Response('not used'),
          notify: (_scope, entry) => {
            notices.push(entry)
            return null
          },
          isConnected: () => false,
        })
        expect(refreshed).toBe(0)
        expect(localModuleLoads).toBe(0)
        const signal = new AbortController().signal
        const scope = { kind: 'sessionless' } as const
        const read = await serving.state.read({ scope, signal })
        expect(refreshed).toBe(1)
        expect(localModuleLoads).toBe(0)
        if (read.accounts.kind !== 'complete') throw new Error('over limit')
        expect(read.accounts.rows).toHaveLength(1)
        // The stored cooldown came back for the route's current credential.
        expect(read.accounts.rows[0]?.row.coolingDownUntil).toBeGreaterThan(
          Date.now(),
        )
        expect(JSON.stringify(read)).not.toContain('vault-a@example.com')

        const answer = await serving.commands.apply({
          request: {
            command: 'antigravity',
            sectionId: 'limits',
            actionId: 'set',
            values: { enabled: true },
          },
          scope,
          signal,
        })
        expect(answer.ok).toBe(true)
        expect(answer.menu.sections.map((section) => section.slot)).toEqual([
          'accounts',
          'quota',
          'routing',
          'limits',
          'diagnostics',
          'extra',
        ])
        expect(JSON.stringify(answer)).not.toContain('vault-a@example.com')
        expect(runtime.operatorSettings.get().killswitch.enabled).toBe(true)
        // The apply re-read the vault roster for routing.
        expect(refreshed).toBe(2)

        // Check quota now: the reading is recorded through the source's
        // provider-state commit under the answering admission, and shown.
        const checked = await serving.commands.apply({
          request: {
            command: 'antigravity',
            sectionId: 'quota',
            actionId: 'refresh',
          },
          scope,
          signal,
        })
        expect(checked.text).toBe('Quota checked for 1 of 1 accounts')
        expect(committed).toHaveLength(1)
        const after = await serving.state.read({ scope, signal })
        if (after.accounts.kind !== 'complete') throw new Error('over limit')
        expect(after.accounts.rows[0]?.row.cachedQuota?.gemini).toMatchObject({
          remainingFraction: 0.25,
        })
        expect(localModuleLoads).toBe(0)
        expect(await services.runtime.mayRun?.()).toBe(false)

        const legacyPath = join(directory, GA_ACCOUNTS_FILE)
        const modules = await loadCommonAuthStoreModules()
        await initializeFreshAccountStore(modules, {
          legacyPath,
          now: Date.now,
        })
        const admission = await readAccountStoreAdmission(
          legacyPath,
          modules,
          Date.now,
        )
        if (admission.status !== 'active') throw new Error(admission.status)
        const seed = createAccountRepositoryFactory(modules)({
          paths: admission.paths,
          now: Date.now,
          exchange: async () => {
            throw new Error('no token exchange')
          },
        })
        try {
          await seed.login({
            id: crypto.randomUUID(),
            refreshToken: 'local-refresh',
            metadata: { email: 'local@example.com', addedAt: 1, lastUsed: 1 },
          })
          mode = 'local'
          expect(await services.runtime.mayRun?.()).toBe(true)
          const localRead = await serving.state.read({ scope, signal })
          expect(localRead.readSeq).toBeGreaterThan(after.readSeq)
          expect(localConstructions).toBe(1)
          expect(localModuleLoads).toBe(1)
          const localMenu = await serving.commands.apply({
            request: {
              command: 'antigravity',
              sectionId: 'accounts',
              actionId: 'not-an-action',
            },
            scope,
            signal,
          })
          const account = localMenu.menu.sections.find(
            (section) => section.slot === 'accounts',
          )?.items[0]
          const remove = account?.actions.find(
            ({ label }) => label === 'Remove',
          )
          if (!account || !remove) throw new Error('No local Remove action')
          const before = await seed.read()
          routes.push({
            routeId: 'route-b',
            credentialId: 'credential-b',
            accountIdentity: 'identity-b',
            label: 'vault-b@example.com',
            email: 'vault-b@example.com',
          })
          const refreshesBeforeSwitch = refreshed
          const switched = await serving.commands.apply({
            request: {
              command: 'antigravity',
              sectionId: 'vault',
              actionId: 'use-vault',
            },
            scope,
            signal,
          })
          expect(switched.ok).toBe(true)
          expect(refreshed).toBe(refreshesBeforeSwitch + 1)
          expect(JSON.stringify(notices)).not.toContain(
            'routing has not picked it up',
          )
          const refreshesBeforeReturn = localRefreshes
          const stale = await serving.commands.apply({
            request: {
              command: 'antigravity',
              sectionId: 'accounts',
              actionId: remove.id,
              itemId: account.id,
              confirmed: true,
            },
            scope,
            signal,
          })
          expect(stale.ok).toBe(false)
          expect(await seed.read()).toEqual(before)
          const vaultAgain = await serving.state.read({ scope, signal })
          expect(vaultAgain.readSeq).toBeGreaterThan(localRead.readSeq)
          if (vaultAgain.accounts.kind !== 'complete')
            throw new Error('over limit')
          expect(vaultAgain.accounts.rows).toHaveLength(2)
          expect(localDisposals).toBe(0)
          const restored = await serving.commands.apply({
            request: {
              command: 'antigravity',
              sectionId: 'vault',
              actionId: 'use-local',
            },
            scope,
            signal,
          })
          expect(restored.ok).toBe(true)
          expect(localRefreshes).toBe(refreshesBeforeReturn + 1)
          expect(JSON.stringify(notices)).not.toContain(
            'routing has not picked it up',
          )
          const localAgain = await serving.state.read({ scope, signal })
          expect(localAgain.readSeq).toBeGreaterThan(vaultAgain.readSeq)
          expect(localConstructions).toBe(1)
          expect(localModuleLoads).toBe(1)
          expect(generations).toEqual(['g-vault'])
          mode = 'unreadable'
          expect(await services.runtime.mayRun?.()).toBe(false)
          const recovery = await serving.commands.apply({
            request: {
              command: 'antigravity',
              sectionId: 'accounts',
              actionId: 'not-an-action',
            },
            scope,
            signal,
          })
          expect(
            recovery.menu.sections.find(
              (section) => section.slot === 'accounts',
            )?.actions,
          ).toEqual([])
          expect(
            recovery.menu.sections.some((section) => section.id === 'vault'),
          ).toBe(true)
        } finally {
          await seed.dispose()
        }
      } finally {
        await runtime.dispose()
        await services.dispose()
      }
      expect(disposed).toBe(1)
      expect(localDisposals).toBe(1)
      expect(localModuleLoads).toBe(1)
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('shows the newer vault reading when quota changes during sidebar row sync', async () => {
    const now = Date.now()
    const older = now - 20 * 60_000
    const newer = now - 2 * 60_000
    const route = {
      routeId: 'route-1',
      credentialId: 'credential-1',
      accountIdentity: 'identity-1',
      label: 'Vault account',
    }
    function sample(
      remainingFraction: number,
      cachedQuotaUpdatedAt: number,
    ): VaultProviderStateFile {
      return {
        schemaVersion: 1,
        accounts: {
          [route.accountIdentity]: {
            observed: {
              routeId: route.routeId,
              credentialId: route.credentialId,
              recordVersion: 1,
            },
            quota: {
              schemaVersion: 1,
              cachedQuota: { gemini: { remainingFraction, modelCount: 1 } },
              cachedQuotaUpdatedAt,
            },
          },
        },
      }
    }

    let committed = sample(0.25, older)
    const uncalled = (): never => {
      throw new Error(
        'The sidebar must not open the local store or send a request',
      )
    }
    const factory = createGaLocationServicesFactory({
      loadStoreModules: uncalled,
      resolveAccountFile: (directory) => join(directory, GA_ACCOUNTS_FILE),
      now: () => now,
      runtime: (input) =>
        createGaRuntimeCollaborators({
          ...input,
          accounts: { current: null, quotaLogger: null },
          now: () => now,
        }),
      createPipeline: uncalled,
      custody: () => ({
        readMode: async () => ({
          ok: true,
          record: { version: 1, mode: 'custody' },
        }),
        custodySource: async () => ({
          refresh: async () => {
            committed = sample(0.75, newer)
          },
          routes: () => [route],
          admit: uncalled,
          reportServedStatus: async () => false,
          attribution: uncalled,
          commitState: async () => ({ status: 'unchanged' }),
          send: uncalled,
        }),
        readState: async () => committed,
        menuSection: () => ({
          id: 'vault',
          title: 'Vault',
          build: () => ({ lines: [], actions: [] }),
        }),
        dispose: async () => {},
      }),
    })
    const directory = realpathSync(
      mkdtempSync(join(tmpdir(), 'ga-vault-sync-')),
    )
    try {
      const services = await factory({ directory, overrides: {} })
      try {
        const runtime = await createLocationRuntime({
          ...services.runtime,
          directory,
          operatorSettingsRegistry: createOperatorSettingsRegistry(),
        })
        try {
          const serving = await services.start({
            runtime,
            generation: 'g-vault-quota-freshness',
            send: uncalled,
            notify: () => null,
            isConnected: () => false,
          })
          const request = {
            scope: { kind: 'sessionless' as const },
            signal: new AbortController().signal,
          }
          const read = await serving.state.read(request)
          const nextRead = await serving.state.read(request)
          expect(nextRead.status.checkedAt).toBe(newer)
          const row =
            read.accounts.kind === 'complete' && read.accounts.rows[0]?.row
          if (!row) throw new Error('Expected one vault account in the sidebar')
          expect({
            remaining: row.cachedQuota?.gemini?.remainingFraction,
            rowCheckedAt: row.cachedQuotaUpdatedAt,
            sidebarCheckedAt: read.status.checkedAt,
          }).toEqual({
            remaining: 0.75,
            rowCheckedAt: newer,
            sidebarCheckedAt: newer,
          })
        } finally {
          await runtime.dispose()
        }
      } finally {
        await services.dispose()
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('dates each vault row with its own stored reading and reports the newest as checkedAt', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ga-vault-time-')))
    const previous = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    }
    process.env.OPENCODE_CONFIG_DIR = join(root, 'config')
    process.env.XDG_CONFIG_HOME = join(root, 'xdg')
    const now = Date.now()
    const dated = now - 20 * 60_000
    const routes = ['a', 'b', 'c', 'd'].map((key) => ({
      routeId: `route-${key}`,
      credentialId: `credential-${key}`,
      accountIdentity: `identity-${key}`,
      label: `Vault ${key}`,
    }))
    const reading = (remainingFraction: number, at?: number) => ({
      schemaVersion: 1 as const,
      cachedQuota: { gemini: { remainingFraction, modelCount: 3 } },
      ...(at !== undefined ? { cachedQuotaUpdatedAt: at } : {}),
    })
    const observed = (key: string, routeId = `route-${key}`) => ({
      routeId,
      credentialId: `credential-${key}`,
      recordVersion: 1,
    })
    const source = {
      refresh: async () => undefined,
      routes: () => routes,
      admit: async () => {
        throw new Error('no send in this test')
      },
      reportServedStatus: async () => false,
      attribution: () => {
        throw new Error('no admission in this test')
      },
      commitState: async () => ({ status: 'unchanged' as const }),
      send: async () => {
        throw new Error('no send in this test')
      },
    }
    const factory = createGaLocationServicesFactory({
      loadStoreModules: async () => {
        throw new Error('vault must not open a local store')
      },
      resolveAccountFile: (directory) => join(directory, GA_ACCOUNTS_FILE),
      now: Date.now,
      runtime: (input) =>
        createGaRuntimeCollaborators({
          ...input,
          accounts: { current: null, quotaLogger: null },
          now: Date.now,
        }),
      createPipeline: async () => {
        throw new Error('vault must not construct a local pipeline')
      },
      custody: () => ({
        readMode: async () => ({
          ok: true,
          record: { version: 1, mode: 'custody' },
        }),
        custodySource: async () => source,
        readState: async () => ({
          schemaVersion: 1,
          accounts: {
            // Dated, for the row's current route and credential.
            'identity-a': {
              observed: observed('a'),
              quota: reading(0.25, dated),
            },
            // A reading with no time of its own.
            'identity-b': { observed: observed('b'), quota: reading(0.5) },
            // Newer readings, but recorded for a replaced credential and
            // for another route: neither belongs to its row.
            'identity-c': {
              observed: { ...observed('c'), credentialId: 'credential-old' },
              quota: reading(0.75, now - 60_000),
            },
            'identity-d': {
              observed: observed('d', 'route-other'),
              quota: reading(0.9, now - 30_000),
            },
          },
        }),
        menuSection: () => ({
          id: 'vault',
          title: 'Vault',
          build: () => ({ lines: [], actions: [] }),
        }),
        dispose: async () => {},
      }),
    })
    const directory = join(root, 'location')
    mkdirSync(directory)
    const services = await factory({ directory, overrides: {} })
    const runtime = await createLocationRuntime({
      ...services.runtime,
      directory,
      operatorSettingsRegistry: createOperatorSettingsRegistry(),
    })
    try {
      const serving = await services.start({
        runtime,
        generation: 'g-vault-time',
        send: async () => new Response('not used'),
        notify: () => null,
        isConnected: () => false,
      })
      const read = await serving.state.read({
        scope: { kind: 'sessionless' },
        signal: new AbortController().signal,
      })
      if (read.accounts.kind !== 'complete') throw new Error('over limit')
      const rendered = read.accounts.rows.map(({ row }) =>
        quotaReadingParts(
          'Gemini',
          redactAccountForSidebar(row).quota.gemini,
          now,
        ),
      )
      expect(rendered[0]).toMatchObject({
        figure: '25% left',
        remaining: 25,
      })
      expect(rendered[0]?.detail).toContain('checked 20m ago')
      for (const undated of rendered.slice(1))
        expect(undated.figure).toBe(NO_QUOTA_READING)
      // The undated row does carry quota; only its time is missing.
      expect(read.accounts.rows[1]?.row.cachedQuota?.gemini).toMatchObject({
        remainingFraction: 0.5,
      })
      expect(
        read.accounts.rows.map(({ row }) => row.cachedQuotaUpdatedAt),
      ).toEqual([dated, undefined, undefined, undefined])
      expect(read.status.checkedAt).toBe(dated)
    } finally {
      await runtime.dispose()
      await services.dispose()
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('GA vault state reads and the enrollment files', () => {
  it('reads the account authority twice per state read and rereads the enrollment files only when they change', async () => {
    // The vault library refuses enrollment below a folder others can write:
    // use /tmp on Unix and the system temporary directory on Windows.
    const temporary = process.platform === 'win32' ? tmpdir() : '/tmp'
    const root = realpathSync(mkdtempSync(join(temporary, 'ga-vault-reads-')))
    const previous = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    }
    process.env.OPENCODE_CONFIG_DIR = join(root, 'config')
    process.env.XDG_CONFIG_HOME = join(root, 'xdg')
    process.env.XDG_STATE_HOME = join(root, 'state')
    const cleanups: (() => Promise<unknown>)[] = []
    try {
      mkdirSync(join(root, 'config'), { mode: 0o700 })
      const accountFile = join(root, 'config', 'antigravity-accounts.json')
      const { createOpenCodeVaultCustody, OPENCODE_VAULT_ENROLLMENT_NAME } =
        await import('./vault-custody.ts')
      let approve = false
      const vaultDir = join(root, 'config', 'antigravity-auth-vault')
      const enrolling = createOpenCodeVaultCustody({
        vaultDir,
        accountFile,
        readHostSlot: async () => undefined,
        reporterSource: 'direct',
        connectionFile: () => join(root, 'vault-connection.json'),
        connectEnrollment: async () => ({
          enrollPropose: async () => ({ requestId: 'request-1' }),
          enrollPoll: async () =>
            approve
              ? {
                  status: 'approved' as const,
                  name: OPENCODE_VAULT_ENROLLMENT_NAME,
                  token: 'ab'.repeat(32),
                  tokenGeneration: 1,
                }
              : { status: 'pending' as const },
          close() {},
        }),
        connect: async () => {
          throw new Error('enrollment only')
        },
      })
      expect((await enrolling.requestAccess()).state).toBe('pending')
      approve = true
      expect((await enrolling.requestAccess()).state).toBe('approved')
      await enrolling.dispose()

      const claustrum = await realCore.loadCommonAuthClaustrum()
      const libraryReads = { authority: 0, status: 0 }
      let modeReads = 0
      const factory = createGaLocationServicesFactory({
        loadStoreModules: loadCommonAuthStoreModules,
        resolveAccountFile: () => accountFile,
        now: Date.now,
        runtime: (input) =>
          createGaRuntimeCollaborators({
            ...input,
            accounts: { current: null, quotaLogger: null },
            now: Date.now,
          }),
        createPipeline: async () => {
          throw new Error('the local pipeline is not part of this test')
        },
        custody: ({ accountFile: file }) => {
          const custody = createOpenCodeVaultCustody({
            vaultDir,
            accountFile: file,
            readHostSlot: async () => undefined,
            reporterSource: 'direct',
            connectionFile: () => join(root, 'vault-connection.json'),
            loadClaustrum: async () => ({
              ...claustrum,
              vaultAuthority: async (...args) => {
                libraryReads.authority++
                return claustrum.vaultAuthority(...args)
              },
              readClaustrumEnrollmentStatus: async (...args) => {
                libraryReads.status++
                return claustrum.readClaustrumEnrollmentStatus(...args)
              },
            }),
            connect: async () =>
              ({
                listScoped: async () => ({
                  view: 'view-1',
                  rows: [
                    {
                      id: 'credential',
                      accountId: 'identity',
                      credentialType: 'oauth',
                      createdAtMs: 1,
                      state: 'active',
                      recordVersion: 1,
                      categories: ['antigravity-native'],
                      serves: ['google'],
                      providerIds: ['google'],
                      operations: ['read'],
                      refreshAdapter: 'antigravity',
                    },
                  ],
                  grants: undefined,
                  grantTuples: undefined,
                }),
                getScoped: async () => {
                  throw new Error('no credential send in this test')
                },
                reportAuthFailureScoped: async () => {},
                close: () => {},
              }) as never,
          })
          // Counts the location's own authority reads, not the vault source's.
          const readMode = custody.readMode.bind(custody)
          custody.readMode = () => {
            modeReads++
            return readMode()
          }
          return custody
        },
      })
      const directory = join(root, 'location')
      mkdirSync(join(directory, '.opencode'), { recursive: true })
      writeFileSync(
        join(directory, '.opencode', 'antigravity.json'),
        JSON.stringify({
          background_quota_refresh: false,
          proactive_token_refresh: false,
          auto_update: false,
        }),
      )
      const services = await factory({ directory, overrides: {} })
      const runtime = await createLocationRuntime(
        {
          ...services.runtime,
          directory,
          operatorSettingsRegistry: createOperatorSettingsRegistry(),
        },
        services,
      )
      cleanups.push(() => runtime.dispose())
      const serving = await services.start({
        runtime,
        generation: 'g-reads',
        send: async () => new Response('not used'),
        notify: () => null,
        isConnected: () => true,
      })
      const read = async () => {
        const answer = await serving.state.read({
          scope: { kind: 'sessionless' },
          signal: new AbortController().signal,
        })
        if (answer.accounts.kind !== 'complete') throw new Error('over limit')
        return answer.accounts.rows
      }
      expect(await read()).toHaveLength(1)
      const modeBefore = modeReads
      const libraryBefore = { ...libraryReads }
      const polls = 10
      for (let poll = 0; poll < polls; poll++)
        expect(await read()).toHaveLength(1)
      // One authority read selects the services and one confirms the answer;
      // a third read in between used to pick the services again.
      expect(modeReads - modeBefore).toBe(2 * polls)
      // Unchanged enrollment files are not read again. Windows may re-read
      // after a short expiry, since a file's identity there can be coarse.
      if (process.platform !== 'win32')
        expect(libraryReads).toEqual(libraryBefore)
      else
        expect(
          libraryReads.authority - libraryBefore.authority,
        ).toBeLessThanOrEqual(polls)
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {})
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  }, 20_000)
})

describe('GA browser action lifetime', () => {
  it('returns the sign-in link before a held browser callback and drains it on disposal', async () => {
    const fixture = await freshRepository()
    let deliver: (code: string) => void = () => {}
    const browser = new Promise<string>((resolve) => {
      deliver = resolve
    })
    let exchanged = 0
    const notices: string[] = []
    const action = createGaReauthorize({
      repository: fixture.repository,
      afterChange: async () => {},
      overrides: {
        oauth: {
          authorize: async () => ({
            url: 'https://accounts.google.com/authorize?state=owned-test-state',
            verifier: 'synthetic-verifier',
            projectId: '',
          }),
          waitForCode: () => browser,
          exchange: async () => {
            exchanged++
            throw new Error('shutdown must prevent exchange')
          },
        },
      },
    })
    let answered = false
    const opening = action
      .run(fixture.ref, {
        notify: (message) => {
          notices.push(message)
        },
      })
      .then((response) => {
        answered = true
        return response
      })
    try {
      await new Promise((resolve) => setImmediate(resolve))
      expect(answered).toBe(true)
      const response = await opening
      expect(response).toContain('Waiting for the browser')
      expect(exchanged).toBe(0)
      await action.dispose()
      deliver('late-code')
      await Promise.resolve()
      expect(exchanged).toBe(0)
      expect(notices).toEqual([])
    } finally {
      await action.dispose()
      deliver('fixture-cleanup')
      await opening
      await fixture.cleanup()
    }
  })
})

describe('GA drawer account actions through native RPC', () => {
  for (const flow of ['account actions', 'settings report'] as const) {
    it(`drawer renders the issued ${flow} and applies each choice once in its location`, async () => {
      const { setupGaTui } = await import('../ga/tui/host-ga')
      const { diagnosticsMenuSection } = await import('./command-apply')
      const commandModule = await loadCommonAuthCommands()
      const requestScope = {
        kind: 'session',
        sessionID: 'same-session',
      } as const
      const signal = new AbortController().signal
      const operations: unknown[] = []
      const activate = (location: string) => {
        const repository = new MemoryRepository([row(A)])
        let report = true
        const menu = realCore.createAntigravityCommandMenu({
          source: 'repository',
          commands: commandModule,
          accounts: Object.assign(repository, {
            async updateMetadata(ref: RowRef) {
              operations.push([location, 'clear', ref.id])
              return { ref, outcome: 'unchanged' as const }
            },
          }),
          settings: {
            read: async () => ({
              selectionStrategy: 'sticky',
              killswitch: { enabled: false, minimumRemainingPercent: 0 },
            }),
            updateKillswitch: async () => {},
          },
          accountLimits: {
            read: () => 18,
            write: async (ref, value) => {
              operations.push([location, 'floor', ref.id, value])
              return 'applied'
            },
          },
          accountModels: {
            read: () => null,
            writable: () => true,
            catalog: ['gemini-4-neon'],
            write: async (ref, value) => {
              operations.push([location, 'models', ref.id, value])
              return 'applied'
            },
          },
          reauthorize: {
            run: async (ref, invocation) => {
              operations.push([
                location,
                'reauthorize',
                ref.id,
                invocation.sessionId,
              ])
              return 'Sign-in started.'
            },
          },
          diagnostics: diagnosticsMenuSection({
            settings: { get: emptyOperatorSettings, update: async () => {} },
            dump: { ...dumpOff, setEnabled() {} },
            applyLogLevel() {},
            settingsFile: {
              diagnosticsNotices: async () =>
                report ? ['Settings were moved.'] : [],
              moveReport: {
                present: async () => report,
                async dismiss() {
                  report = false
                  operations.push([location, 'dismiss'])
                },
              },
            },
          }),
        })
        const commands: ReturnType<typeof createGaMenuCommandService> =
          createGaMenuCommandService({
            menu,
            notify: (scope, payload) => rpc.notify(scope, payload),
            isConnected: (scope) => rpc.isConnected(scope),
          })
        const rpc = createGaRpcActivation({
          state: stateSource(repository),
          commands,
          parseApplyRequest: commandModule.parseApplyRequest,
        })
        return { rpc, commands }
      }

      const first = activate('/locations/other')
      const second = activate('/locations/initiator')
      const closed = Promise.withResolvers<void>()
      const rows: Array<readonly import('../tui/host-api').MenuSelectOption[]> =
        []
      const titles: string[] = []
      const choices =
        flow === 'account actions'
          ? [
              'Accounts',
              'Account 1',
              'Models',
              'Off',
              'On',
              'Account 1',
              'Set quota floor',
              'Account 1',
              'Reauthorize',
              'Account 1',
              'Clear limits',
            ]
          : ['Diagnostics', 'Dismiss the settings move report']
      let tick = () => {}
      const cleanup = setupGaTui(
        {
          location: { directory: '/locations/other' },
          client: {
            session: {
              get: async () => ({
                location: { directory: '/locations/initiator' },
              }),
            },
            rpc: {
              call: async ({ location, method, input }) => {
                const target =
                  location?.directory === '/locations/initiator'
                    ? second
                    : first
                if (method !== 'state' && method !== 'apply')
                  throw new Error('Unexpected RPC method')
                return { output: await target.rpc.handlers[method](input) }
              },
            },
          },
          ui: {
            dialog: {
              set() {},
              clear() {},
              prompt: async () => '29',
              confirm: async () => true,
              alert: async () => {},
              select: async ({ title, options }) => {
                titles.push(title)
                rows.push(
                  options.map(
                    ({ title, value, description, category, footer }) => ({
                      title,
                      value: String(value),
                      description,
                      category,
                      footer,
                    }),
                  ),
                )
                const wanted = choices.shift()
                const selected = options.find(
                  (option) => option.title === wanted,
                )
                if (!selected) closed.resolve()
                return selected?.value
              },
            },
            router: {
              current: () => ({
                type: 'session',
                sessionID: requestScope.sessionID,
              }),
            },
            toast: { show() {} },
            slot: () => () => {},
          },
        },
        {
          schedule: (callback) => {
            tick = callback
            return () => {}
          },
        },
      )
      try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        await second.commands.open({ scope: requestScope, signal })
        tick()
        await closed.promise
        if (flow === 'account actions') {
          const options = rows[titles.indexOf('Accounts: Account 1')]
          expect(options?.map((option) => option.title)).toEqual([
            'Disable',
            'Use this account',
            'Remove',
            'Set quota floor',
            'Models',
            'Reauthorize',
            'Clear limits',
            'Back',
          ])
          expect(
            options?.find((option) => option.title === 'Models')?.description,
          ).toContain('quotaFloorPercent: 18')
          expect(
            options?.find((option) => option.title === 'Models')?.description,
          ).toContain('Choose the models this account serves.')
          expect(operations).toEqual([
            ['/locations/initiator', 'models', A.id, ['gemini-4-neon']],
            ['/locations/initiator', 'floor', A.id, 29],
            [
              '/locations/initiator',
              'reauthorize',
              A.id,
              requestScope.sessionID,
            ],
            ['/locations/initiator', 'clear', A.id],
          ])
        } else {
          expect(titles).toEqual(['Antigravity', 'Diagnostics', 'Diagnostics'])
          expect(rows[2]?.map((option) => option.title)).not.toContain(
            'Dismiss the settings move report',
          )
          expect(operations).toEqual([['/locations/initiator', 'dismiss']])
        }
      } finally {
        await cleanup()
        await first.rpc.dispose()
        await second.rpc.dispose()
      }
    })
  }

  async function drawer(
    scope: GaTestCase,
    fixture: Awaited<ReturnType<typeof transportLocation>>,
  ) {
    const host = await import('../ga/tui/host-ga')
    const commands = await loadCommonAuthCommands()
    const rpc = createGaRpcActivation({
      generation: 'transport-generation',
      state: fixture.serving.state,
      commands: fixture.serving.commands,
      parseApplyRequest: commands.parseApplyRequest,
    })
    fixture.bindConnected(rpc.isConnected)
    scope.defer(() => rpc.dispose())
    const completed = Promise.withResolvers<void>()
    fixture.bindNotify((scope, payload) => {
      if ('notify' in payload && payload.notify.message === 'Account added.')
        completed.resolve()
      return rpc.notify(scope, payload)
    })
    const client = host.createGaLocationClient({
      location: undefined,
      call: async ({ method, input }) => {
        if (method !== 'state' && method !== 'apply')
          throw new Error('Unexpected RPC method')
        return { output: await rpc.handlers[method](input) }
      },
    })
    const read = await client.pull(sessionless)
    if (read.kind !== 'snapshot') throw new Error('Missing snapshot')
    await fixture.serving.commands.open({
      scope: sessionless,
      signal: new AbortController().signal,
    })
    const opened = await client.pull(sessionless)
    if (opened.kind !== 'snapshot') throw new Error('Missing opened snapshot')
    const payload = opened.snapshot.notifications[0]?.payload
    if (!payload || !('menu' in payload)) throw new Error('Missing server menu')
    const view = host.presentGaMenu(payload.menu)
    return {
      client,
      rpc,
      view,
      snapshot: opened.snapshot,
      source: payload.menu,
      completed: completed.promise,
    }
  }

  function scripted(picks: string[], confirmation: boolean) {
    const confirms: string[] = []
    const notices: string[] = []
    const pages: string[] = []
    const ui: import('../tui/host-api').MenuUi = {
      async select(input) {
        pages.push(
          `${input.title}\n${input.options.map((option) => option.title).join('\n')}`,
        )
        const wanted = picks.shift()
        return input.options.find((option) => option.title === wanted)?.value
      },
      async prompt() {
        return undefined
      },
      async confirm(input) {
        confirms.push(input.message)
        return confirmation
      },
      async alert(input) {
        notices.push(input.message)
      },
      toast(text) {
        notices.push(text)
      },
      clear() {},
    }
    return { ui, confirms, notices, pages }
  }

  ownedIt(
    'drawer Add starts native local sign-in through strict RPC and shared menu dispatch',
    async (scope) => {
      let oauthCalls = 0
      const callback = Promise.withResolvers<string>()
      const fixture = await transportLocation(scope, 'local', {
        oauth: {
          authorize: async () => {
            oauthCalls++
            return {
              url: 'https://accounts.google.com/signin?state=drawer',
              verifier: 'test',
              projectId: '',
            }
          },
          waitForCode: () => callback.promise,
          exchange: async () => ({
            type: 'success',
            refresh: 'new-drawer-refresh',
            access: 'new-drawer-access',
            expires: Date.now() + 3_600_000,
            email: 'drawer@example.test',
            projectId: 'drawer-project',
          }),
        },
      })
      const { client, view, completed } = await drawer(scope, fixture)
      const { openAntigravityMenu } = await import('../tui/command-dialogs')
      const ui = scripted(['Accounts', 'Add account'], true)
      const applied: import('../tui/host-api').MenuApplyRequest[] = []
      await openAntigravityMenu(
        {
          ui: ui.ui,
          apply: async (choice) => {
            const request = view.request(choice)
            applied.push(request)
            return client.apply(sessionless, { request })
          },
        },
        { command: 'antigravity', menu: view.menu },
      )
      expect(oauthCalls).toBe(1)
      expect(applied).toEqual([
        {
          command: 'antigravity',
          sectionId: 'accounts',
          actionId: 'add',
          values: {},
        },
      ])
      expect(ui.notices.join('\n')).toContain(
        'https://accounts.google.com/signin?state=drawer',
      )
      expect(ui.notices.join('\n')).toContain(
        "Paste the redirect URL from your browser's address bar, or wait for the browser to finish.",
      )
      expect(ui.confirms).toEqual([])
      callback.resolve('browser-code')
      await scope.wait(completed)
      const after = await fixture.serving.state.read({
        scope: sessionless,
        signal: new AbortController().signal,
      })
      if (after.accounts.kind !== 'complete')
        throw new Error('Missing accounts')
      expect(after.accounts.rows).toHaveLength(2)
    },
  )

  for (const winner of ['listener', 'paste', 'empty'] as const) {
    ownedIt(
      `drawer redirect prompt ${winner} completes through native RPC and closes without a second exchange`,
      async (scope) => {
        let exchanges = 0
        const callback = Promise.withResolvers<string>()
        const fixture = await transportLocation(scope, 'local', {
          oauth: {
            authorize: async () => ({
              url: 'https://accounts.google.com/signin?state=drawer-redirect',
              verifier: 'drawer-verifier',
              projectId: '',
            }),
            waitForCode: () => callback.promise,
            exchange: async () => {
              exchanges++
              return {
                type: 'success',
                refresh: 'drawer-redirect-refresh',
                access: 'drawer-access',
                expires: Date.now() + 3_600_000,
                email: 'redirect@example.test',
                projectId: '',
              }
            },
          },
        })
        const { client, view, completed } = await drawer(scope, fixture)
        const host = await import('../ga/tui/host-ga')
        const prompt = Promise.withResolvers<string | undefined>()
        const opened = Promise.withResolvers<void>()
        let clears = 0
        const ui = scripted([], true).ui
        ui.prompt = async (input) => {
          expect(input.title).toBe('Add account')
          expect(input.description).toContain(
            'https://accounts.google.com/signin?state=drawer-redirect',
          )
          expect(input.placeholder).toBe(
            "Paste the redirect URL from your browser's address bar",
          )
          opened.resolve()
          return prompt.promise
        }
        ui.clear = () => {
          clears++
          prompt.resolve(undefined)
        }
        const request = {
          command: 'antigravity',
          sectionId: 'accounts',
          actionId: 'add',
          values: {},
        }
        const result = host.runGaDrawerLogin({
          ui,
          request,
          completed: completed.then(() => true),
          apply: (choice) =>
            client.apply(sessionless, { request: view.request(choice) }),
        })
        await scope.wait(opened.promise)
        if (winner === 'paste')
          prompt.resolve(
            'http://localhost:51121/oauth-callback?state=drawer-redirect&code=drawer-paste-secret',
          )
        else {
          if (winner === 'empty') {
            prompt.resolve('')
            await new Promise((resolve) => setImmediate(resolve))
            expect(exchanges).toBe(0)
          }
          callback.resolve('drawer-listener-code')
        }
        expect((await scope.wait(result)).text).toBe('Account added.')
        expect(clears).toBe(winner === 'listener' ? 1 : 0)
        callback.resolve('late-code')
        await new Promise((resolve) => setImmediate(resolve))
        expect(exchanges).toBe(1)
        const after = await fixture.serving.state.read({
          scope: sessionless,
          signal: new AbortController().signal,
        })
        if (after.accounts.kind !== 'complete')
          throw new Error('Missing account state')
        expect(after.accounts.rows).toHaveLength(2)
      },
    )
  }

  ownedIt(
    'drawer Remove confirms and removes exactly the selected credential through strict RPC',
    async (scope) => {
      const fixture = await transportLocation(scope, 'local', {}, 2)
      const { client, view } = await drawer(scope, fixture)
      const signal = new AbortController().signal
      const before = await fixture.serving.state.read({
        scope: sessionless,
        signal,
      })
      if (before.accounts.kind !== 'complete')
        throw new Error('Missing accounts')
      const second = view.menu.sections.find(
        (section) => section.id === 'accounts',
      )?.items[1]
      const remove = second?.actions.find(({ label }) => label === 'Remove')
      if (!second || !remove)
        throw new Error('Missing second account Remove action')
      const request = view.request({
        command: 'antigravity',
        sectionId: 'accounts',
        itemId: second.id,
        actionId: remove.id,
        values: {},
      })
      const unconfirmed = await client.apply(sessionless, { request })
      expect(unconfirmed.ok).toBe(false)
      expect(unconfirmed.needsConfirmation).toBe(true)
      expect(
        (await fixture.serving.state.read({ scope: sessionless, signal }))
          .accounts,
      ).toEqual(before.accounts)
      const { openAntigravityMenu } = await import('../tui/command-dialogs')
      const cancelled = scripted(['Accounts', 'Account 2', 'Remove'], false)
      let sent = 0
      const apply = async (
        choice: import('../tui/host-api').MenuApplyRequest,
      ) => {
        sent++
        return client.apply(sessionless, { request: view.request(choice) })
      }
      await openAntigravityMenu(
        { ui: cancelled.ui, apply },
        { command: 'antigravity', menu: view.menu },
      )
      expect(sent).toBe(0)
      const confirmed = scripted(['Accounts', 'Account 2', 'Remove'], true)
      await openAntigravityMenu(
        { ui: confirmed.ui, apply },
        { command: 'antigravity', menu: view.menu },
      )
      expect(sent).toBe(1)
      expect(confirmed.confirms).toEqual([
        'Remove account 2? Its saved login is deleted.',
      ])
      const after = await fixture.serving.state.read({
        scope: sessionless,
        signal,
      })
      if (after.accounts.kind !== 'complete')
        throw new Error('Missing accounts')
      expect(after.accounts.rows).toHaveLength(1)
      expect(after.accounts.rows[0]?.selector).toBe(
        before.accounts.rows[0]?.selector,
      )
      const removedSelector = before.accounts.rows[1]?.selector
      expect(
        after.accounts.rows.some((row) => row.selector === removedSelector),
      ).toBe(false)
    },
  )

  ownedIt(
    'issue69 drawer Clear limits refreshes the sidebar and live routing state',
    async (scope) => {
      const fixture = await transportLocation(scope, 'local', {}, 1)
      const { client, view, snapshot } = await drawer(scope, fixture)
      const manager = fixture.runtime.accounts()
      if (!(manager instanceof AccountManager))
        throw new Error('Missing local manager')
      const row = manager.getAccounts()[0]!
      manager.markRateLimited(
        row,
        65 * 60 * 60 * 1000,
        'gemini',
        'gemini-3.8-flash',
      )
      await manager.flushSaveToDisk()
      const item = view.menu.sections.find(
        (section) => section.id === 'accounts',
      )?.items[0]
      expect(
        item?.actions.find((action) => action.id === 'clear-limits')?.label,
      ).toBe('Clear limits')
      const result = await client.apply(sessionless, {
        request: view.request({
          command: 'antigravity',
          sectionId: 'accounts',
          itemId: item!.id,
          actionId: 'clear-limits',
          values: {},
        }),
      })
      expect(result.ok).toBe(true)
      const after = await client.pull(sessionless)
      if (after.kind !== 'snapshot')
        throw new Error('Missing refreshed sidebar')
      expect(after.snapshot.readSeq).toBeGreaterThan(snapshot.readSeq)
      expect(manager.isRateLimited(row, 'gemini', 'gemini-3.8-flash')).toBe(
        false,
      )
    },
  )

  ownedIt(
    'issue69 vault drawer Clear limits refreshes without any local-store access',
    async (scope) => {
      const route = {
        routeId: 'route-clear',
        credentialId: 'credential-clear',
        accountIdentity: 'identity-clear',
        label: 'Private account',
      }
      const by = {
        routeId: route.routeId,
        credentialId: route.credentialId,
        accountIdentity: route.accountIdentity,
        recordVersion: 1,
      }
      let current: import('@cortexkit/antigravity-auth-core').VaultAccountState =
        {
          observed: by,
          metadata: {
            addedAt: 1,
            lastUsed: 0,
            rateLimitResetTimes: {
              'gemini:gemini-3.8-flash': Date.now() + 99_000_000,
            },
          },
        }
      const source: import('./ga-location-services.ts').GaVaultCustodySource = {
        refresh: async () => undefined,
        routes: () => [route],
        admit: async () => ({
          ...route,
          ...by,
          accessToken: 'vault-access',
          projectId: 'vault-project',
          expiresAtMs: null,
        }),
        reportServedStatus: async () => false,
        attribution: () => by,
        send: async () => {
          throw new Error('Clear limits must not send a request')
        },
        commitState: async (_by, update) => {
          const next = update(current)
          if (!next) return { status: 'unchanged', state: current }
          expect(Object.hasOwn(next, 'observed')).toBe(false)
          current = { ...next, observed: by }
          return { status: 'written', state: current }
        },
      }
      const fixture = await transportLocation(scope, 'vault', {}, 1, source)
      const { client, view, snapshot } = await drawer(scope, fixture)
      const item = view.menu.sections.find(
        (section) => section.id === 'accounts',
      )?.items[0]
      expect(
        item?.actions.find((action) => action.id === 'clear-limits')?.label,
      ).toBe('Clear limits')
      const answer = await client.apply(sessionless, {
        request: view.request({
          command: 'antigravity',
          sectionId: 'accounts',
          itemId: item!.id,
          actionId: 'clear-limits',
          values: {},
        }),
      })
      expect(answer.ok).toBe(true)
      expect(current.metadata?.rateLimitResetTimes).toEqual({})
      const after = await client.pull(sessionless)
      if (after.kind !== 'snapshot')
        throw new Error('Missing refreshed sidebar')
      expect(after.snapshot.readSeq).toBeGreaterThan(snapshot.readSeq)
      expect(fixture.localStoreAccesses()).toBe(0)
    },
  )

  ownedIt(
    'drawer account routing and settings controls dispatch the issued server actions',
    async (scope) => {
      const fixture = await transportLocation(scope, 'local', {}, 2)
      const wired = await drawer(scope, fixture)
      let view = wired.view
      const host = await import('../ga/tui/host-ga')
      const choices = [
        ['accounts', 'Disable', {}],
        ['accounts', 'Enable', {}],
        ['accounts', 'select', { target: 'active' }],
        ['accounts', 'select', { target: 'claude' }],
        ['accounts', 'select', { target: 'gemini' }],
        ['limits', 'set', { enabled: true }],
        ['limits', 'set', { minimumRemainingPercent: 30 }],
        ['limits', 'set', { enabled: false }],
        ['diagnostics', 'logging', { level: 'debug' }],
        ['diagnostics', 'dump', {}],
        ['diagnostics', 'dump', {}],
      ] as const
      for (const [sectionId, choice, values] of choices) {
        const section = view.menu.sections.find(
          (entry) => entry.id === sectionId,
        )
        const item = sectionId === 'accounts' ? section?.items[1] : undefined
        const action = (item?.actions ?? section?.actions)?.find(
          ({ id, label }) => id === choice || label === choice,
        )
        if (!action) throw new Error(`Missing ${sectionId} action ${choice}`)
        const request = view.request({
          command: 'antigravity',
          sectionId,
          actionId: action.id,
          values,
          ...(item ? { itemId: item.id } : {}),
        })
        expect(request.actionId).toBe(action.id)
        expect(request.values).toEqual(values)
        const result = await wired.client.apply(sessionless, { request })
        expect(result.ok).toBe(true)
        const fresh = await wired.client.pull(sessionless)
        if (fresh.kind !== 'snapshot')
          throw new Error('Missing refreshed snapshot')
        view = host.presentGaMenu(result.menu)
      }
      expect(fixture.runtime.operatorSettings.get().killswitch).toMatchObject({
        enabled: false,
        minimum_remaining_percent: 30,
      })
      expect(fixture.runtime.operatorSettings.get().log_level).toBe('debug')
      expect(fixture.runtime.dump.isEnabled()).toBe(false)
      const quota = view.request({
        command: 'antigravity',
        sectionId: 'quota',
        actionId: 'refresh',
        values: {},
      })
      expect(quota).toEqual({
        command: 'antigravity',
        sectionId: 'quota',
        actionId: 'refresh',
        values: {},
      })
    },
  )

  for (const mode of ['vault', 'host', 'unreadable'] as const) {
    ownedIt(
      `drawer ${mode} omits local actions and refuses stale Add/Remove before OAuth or writes`,
      async (scope) => {
        let oauthCalls = 0
        const authority: { mode: 'local' | 'custody' | 'unreadable' } = {
          mode: 'local',
        }
        const fixture = await transportLocation(
          scope,
          'local',
          {
            oauth: {
              authorize: async () => {
                oauthCalls++
                throw new Error('OAuth must not start')
              },
            },
          },
          2,
          undefined,
          authority,
        )
        const { client, view } = await drawer(scope, fixture)
        const accounts = view.menu.sections.find(
          (section) => section.id === 'accounts',
        )
        const item = accounts?.items[1]
        const add = accounts?.actions.find(
          ({ label }) => label === 'Add account',
        )
        const remove = item?.actions.find(({ label }) => label === 'Remove')
        if (!item || !add || !remove)
          throw new Error('Missing local Add or Remove action')
        const stale = [
          view.request({
            command: 'antigravity',
            sectionId: 'accounts',
            actionId: add.id,
            values: {},
          }),
          view.request({
            command: 'antigravity',
            sectionId: 'accounts',
            actionId: remove.id,
            itemId: item.id,
            confirmed: true,
            values: {},
          }),
        ]
        const bytes = () =>
          [
            ...new Bun.Glob('**/*').scanSync({
              cwd: join(fixture.root, 'config'),
              onlyFiles: true,
              dot: true,
            }),
          ]
            .sort()
            .map((path) => [
              path,
              readFileSync(join(fixture.root, 'config', path)).toString('hex'),
            ])
        const before = bytes()
        authority.mode = mode === 'unreadable' ? 'unreadable' : 'custody'
        const restricted = async () => {
          for (const request of stale) {
            const answer = await client.apply(sessionless, { request })
            expect(answer.ok).toBe(false)
            const snapshot = await client.pull(sessionless)
            if (snapshot.kind !== 'snapshot')
              throw new Error('Missing restricted snapshot')
            const host = await import('../ga/tui/host-ga')
            const shown = host.presentGaMenu(answer.menu).menu
            const accounts = shown.sections.find(
              (section) => section.id === 'accounts',
            )
            expect(accounts?.actions).toEqual([])
            // Clear limits changes vault provider state, not local credentials.
            expect(
              accounts?.items.flatMap((entry) =>
                entry.actions.map((action) => action.id),
              ),
            ).toEqual(mode === 'unreadable' ? [] : ['clear-limits'])
            expect(
              answer.menu.sections.find((section) => section.id === 'accounts')
                ?.actions,
            ).toEqual([])
            if (mode === 'host')
              expect(
                shown.sections.find((section) => section.id === 'host')?.lines,
              ).toEqual(['Served by Thalamus'])
          }
          expect(oauthCalls).toBe(0)
          expect(bytes()).toEqual(before)
          await expect(
            fixture.services.localLogin?.assertAdmission(),
          ).rejects.toThrow()
        }
        if (mode === 'host')
          await withVaultHost('thalamus', undefined, restricted)
        else await restricted()
      },
    )
  }

  for (const mode of ['local', 'vault', 'host'] as const)
    ownedIt(
      `drawer option-text capture for ${mode} (not a host screenshot)`,
      async (scope) => {
        const host = await import('../ga/tui/host-ga')
        const { sectionListOptions, sectionOptions, itemOptions } =
          await import('../tui/command-dialogs')
        const capture = async (mode: 'local' | 'vault' | 'host') => {
          const fixture = await transportLocation(
            scope,
            mode === 'local' ? 'local' : 'vault',
            {},
            1,
            undefined,
            undefined,
            true,
          )
          let source: import('../tui/host-api').MenuModel | undefined
          fixture.bindNotify((_scope, payload) => {
            if ('menu' in payload)
              source = payload.menu as import('../tui/host-api').MenuModel
            return null
          })
          const commands = await loadCommonAuthCommands()
          const rpc = createGaRpcActivation({
            generation: 'transport-generation',
            state: fixture.serving.state,
            commands: fixture.serving.commands,
            parseApplyRequest: commands.parseApplyRequest,
          })
          fixture.bindConnected(rpc.isConnected)
          scope.defer(() => rpc.dispose())
          const client = host.createGaLocationClient({
            location: undefined,
            call: async ({ method, input }) => {
              if (method !== 'state' && method !== 'apply')
                throw new Error('Unexpected RPC method')
              return { output: await rpc.handlers[method](input) }
            },
          })
          const read = await client.pull(sessionless)
          if (read.kind !== 'snapshot')
            throw new Error('Missing frame snapshot')
          await fixture.serving.commands.open({
            scope: sessionless,
            signal: new AbortController().signal,
          })
          if (!source) throw new Error('Missing frame menu')
          const menu = host.presentGaMenu(source).menu
          const lines: string[] = [
            `OPTION-TEXT ${mode} (not a host screenshot)`,
          ]
          const page = (
            name: string,
            options: readonly import('../tui/host-api').MenuSelectOption[],
          ) => {
            lines.push(`[${name}]`)
            for (const option of options) {
              if (option.category) lines.push(`  ${option.category}`)
              lines.push(
                `  ${option.title}${option.description ? ` — ${option.description}` : ''}${option.footer ? ` — ${option.footer}` : ''}`,
              )
            }
          }
          page(menu.title, sectionListOptions(menu))
          for (const section of menu.sections) {
            page(section.title, sectionOptions(section))
            for (const item of section.items)
              if (item.actions.length)
                page(`${section.title} / ${item.label}`, itemOptions(item))
            for (const action of [
              ...section.actions,
              ...section.items.flatMap((item) => item.actions),
            ]) {
              for (const knob of action.knobs)
                lines.push(
                  `[${action.label} / ${knob.label}] ${JSON.stringify(knob)}`,
                )
              if (action.confirm)
                lines.push(
                  `[${action.label} / confirm] ${action.confirm.message}`,
                )
            }
          }
          console.log(`${lines.join('\n')}\nEND OPTION-TEXT ${mode}`)
          expect(
            menu.sections.map((section) => section.title).slice(0, 5),
          ).toEqual(['Accounts', 'Quota', 'Routing', 'Limits', 'Diagnostics'])
          await fixture.dispose()
        }
        if (mode === 'host')
          await withVaultHost('thalamus', undefined, () => capture(mode))
        else await capture(mode)
      },
    )
})
