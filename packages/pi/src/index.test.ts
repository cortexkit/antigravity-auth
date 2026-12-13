import { describe, expect, it, mock, spyOn } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getPublicModelDefinitions,
  loadCommonAuthClaustrum,
  loadCommonAuthFs,
  loadCommonAuthPiSlot,
  setLogSink,
  type VaultScopedClient,
} from '@cortexkit/antigravity-auth-core'
import {
  type ExtensionAPI,
  ModelRegistry,
  ModelRuntime,
  type ProviderConfig,
} from '@earendil-works/pi-coding-agent'
import {
  hostFileError,
  hostFileErrorKinds,
  retryHintPath,
} from '../../../test/support/host-file-errors.test.ts'
import { withVaultHost } from '../../../test/support/vault-host.ts'
import modelFactsFixture from '../../core/src/__fixtures__/cortexkit-model-facts.json'
import { expectNoOpenCodeRetryHints } from '../../opencode/src/plugin/__fixtures__/opencode-retry-hints.test.ts'

import cortexKitPiAntigravityAuth, {
  CUSTODY_PROVIDER_KEY_MARKER,
  registerCortexKitPiAntigravity,
} from './index.ts'
import {
  getPiAntigravityVaultDir,
  getPiAntigravityVaultModeFile,
} from './paths.ts'
import {
  PI_ANTIGRAVITY_ENROLLMENT_NAME,
  PI_ANTIGRAVITY_VAULT_HOST,
  PiVaultSetup,
  PiVaultSetupError,
} from './vault-setup.ts'
import type { PiVaultSeams } from './vault-source.ts'
import * as vaultSource from './vault-source.ts'

async function shutdownFixture(extra: Partial<PiVaultSeams> = {}) {
  const fixture = await recoveryFixture()
  const createRuntime = vaultSource.createPiVaultRuntime
  let runtime: vaultSource.PiVaultRuntime | undefined
  const runtimeSpy = spyOn(
    vaultSource,
    'createPiVaultRuntime',
  ).mockImplementation((...args) => {
    runtime = createRuntime(...args)
    return runtime
  })
  const handlers = new Map<
    string,
    (event: unknown, context: unknown) => Promise<void>
  >()
  const client: VaultScopedClient = {
    listScoped: async () => ({
      view: 'shutdown-roster',
      rows: [
        {
          id: 'shutdown-credential',
          accountId: 'shutdown-account',
          categories: ['antigravity-native'],
          credentialType: 'oauth',
          serves: [],
          providerIds: [],
          refreshAdapter: 'antigravity',
          state: 'active',
          recordVersion: 1,
          operations: ['read'],
          createdAtMs: null,
        },
      ],
      grants: undefined,
      grantTuples: undefined,
    }),
    getScoped: async () => ({
      material: 'shutdown-bearer',
      recordVersion: 1,
      expiresAtMs: Date.now() + 3_600_000,
      credentialId: 'shutdown-credential',
      projectId: 'shutdown-project',
      accountId: 'shutdown-account',
    }),
    reportAuthFailureScoped: async () => {},
    close: () => {},
  }
  try {
    await writeFile(
      fixture.modeFile,
      JSON.stringify({ version: 1, mode: 'custody' }),
    )
    await registerCortexKitPiAntigravity(
      {
        registerProvider: mock(),
        registerCommand: mock(),
        on: (event: string, handler: never) => handlers.set(event, handler),
      } as never,
      {
        ...fixture.seams,
        ...extra,
        readHostSlot: () => undefined,
        connect: async () => client,
        connectEnrollment: async () => ({
          enrollPropose: async () => ({ requestId: 'shutdown-enrollment' }),
          enrollPoll: async () => ({
            status: 'approved',
            name: PI_ANTIGRAVITY_ENROLLMENT_NAME,
            token: 'b'.repeat(64),
            tokenGeneration: 1,
          }),
          close: () => {},
        }),
      },
    )
    if (!runtime) throw new Error('No Pi vault runtime was created')
    expect((await (await runtime.setup()).connectStep()).state).toBe('approved')
    return { ...fixture, runtime, handlers }
  } catch (error) {
    await rm(fixture.directory, { recursive: true, force: true })
    throw error
  } finally {
    runtimeSpy.mockRestore()
  }
}

describe('Pi vault session shutdown', () => {
  it('closes the settings watcher the factory opened, so no session leaks one into the next', async () => {
    const settingsDir = await mkdtemp(join(tmpdir(), 'pi-settings-watch-'))
    const settingsFile = join(settingsDir, 'antigravity-auth.jsonc')
    await writeFile(settingsFile, '{ "schema_version": 1 }\n')
    const watched = () =>
      (
        (globalThis as Record<symbol, unknown>)[
          Symbol.for('cortexkit.common-auth.settings.watchers.v1')
        ] as Map<string, unknown> | undefined
      )?.has(settingsFile) ?? false
    const fixture = await shutdownFixture({ settingsFile })
    try {
      // The factory opens and watches the settings file in the background.
      const deadline = Date.now() + 5_000
      while (!watched() && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10))
      expect(watched()).toBe(true)
      const shutdown = fixture.handlers.get('session_shutdown')
      if (!shutdown) throw new Error('No session_shutdown handler registered')
      await shutdown({ type: 'session_shutdown', reason: 'new' }, {})
      expect(watched()).toBe(false)
    } finally {
      await fixture.runtime.dispose?.()
      await rm(fixture.directory, { recursive: true, force: true })
      await rm(settingsDir, { recursive: true, force: true })
    }
  })

  it.each([
    'quit',
    'reload',
    'new',
    'resume',
    'fork',
  ])('awaits the vault source and consumer dispose on %s', async (reason) => {
    const fixture = await shutdownFixture()
    const source = await fixture.runtime.requestPath.source()
    const drain = Promise.withResolvers<void>()
    const originalDispose =
      fixture.claustrum.ClaustrumConsumer.prototype.dispose
    const consumerDispose = spyOn(
      fixture.claustrum.ClaustrumConsumer.prototype,
      'dispose',
    ).mockImplementation(async function (
      this: InstanceType<typeof fixture.claustrum.ClaustrumConsumer>,
    ) {
      await drain.promise
      await originalDispose.call(this)
    })
    const sourceDispose = spyOn(source, 'dispose')
    try {
      const shutdown = fixture.handlers.get('session_shutdown')
      expect(shutdown).toBeDefined()
      if (!shutdown) throw new Error('No session_shutdown handler registered')
      let finished = false
      const pending = shutdown({ type: 'session_shutdown', reason }, {}).then(
        () => {
          finished = true
        },
      )
      await Promise.resolve()
      expect(sourceDispose).toHaveBeenCalledTimes(1)
      expect(consumerDispose).toHaveBeenCalledTimes(1)
      expect(finished).toBe(false)
      drain.resolve()
      await pending
      expect(finished).toBe(true)
    } finally {
      drain.resolve()
      sourceDispose.mockRestore()
      consumerDispose.mockRestore()
      await source.dispose()
      await fixture.runtime.dispose?.()
      await rm(fixture.directory, { recursive: true, force: true })
    }
  })

  it('uses a fresh vault source for requests after shutdown and session_start', async () => {
    const fixture = await shutdownFixture()
    let first: vaultSource.PiVaultAccountSource | undefined
    try {
      const send = vaultSource.createPiVaultSend(fixture.runtime.requestPath)
      const dispatch = mock(async () => new Response('ok', { status: 200 }))
      expect((await send(dispatch, new AbortController().signal)).status).toBe(
        200,
      )
      first = await fixture.runtime.requestPath.source()
      const firstDispose = spyOn(first, 'dispose')
      const shutdown = fixture.handlers.get('session_shutdown')
      expect(shutdown).toBeDefined()
      if (!shutdown) throw new Error('No session_shutdown handler registered')
      await shutdown({ type: 'session_shutdown', reason: 'new' }, {})
      expect(firstDispose).toHaveBeenCalledTimes(1)
      firstDispose.mockRestore()
      const start = fixture.handlers.get('session_start')
      if (!start) throw new Error('No session_start handler registered')
      await start(
        { type: 'session_start', reason: 'new' },
        { modelRegistry: { refresh: mock() } },
      )
      expect((await send(dispatch, new AbortController().signal)).status).toBe(
        200,
      )
      expect(await fixture.runtime.requestPath.source()).not.toBe(first)
      expect(dispatch).toHaveBeenCalledTimes(2)
    } finally {
      await first?.dispose()
      await fixture.runtime.dispose?.()
      await rm(fixture.directory, { recursive: true, force: true })
    }
  })

  it('saves a pending coalesced quota write and leaves no roster lock after shutdown', async () => {
    const fixture = await shutdownFixture()
    const rosterPath = fixture.seams.rosterFile
    if (!rosterPath) throw new Error('No fixture roster path')
    let source: vaultSource.PiVaultAccountSource | undefined
    try {
      const send = vaultSource.createPiVaultSend(fixture.runtime.requestPath)
      await send(async () => new Response('ok'), new AbortController().signal)
      source = await fixture.runtime.requestPath.source()
      const route = source.routes()[0]
      if (!route) throw new Error('No fixture vault route')
      const observation = {
        checkedAt: Date.now(),
        readings: [{ label: 'all', usedPercent: 10 }],
      }
      expect(
        await fixture.claustrum.recordVaultAccountQuota(rosterPath, {
          routeId: route.routeId,
          accountIdentity: route.accountIdentity,
          observation,
        }),
      ).toBe(true)
      expect(
        JSON.parse(readFileSync(rosterPath, 'utf8')).rows[0].quota,
      ).toBeUndefined()
      const shutdown = fixture.handlers.get('session_shutdown')
      expect(shutdown).toBeDefined()
      if (!shutdown) throw new Error('No session_shutdown handler registered')
      await shutdown({ type: 'session_shutdown', reason: 'quit' }, {})
      const fs = await loadCommonAuthFs()
      expect(
        existsSync(fs.lockPathFor(rosterPath, 'claustrum-roster-write')),
      ).toBe(false)
      const persisted = JSON.parse(await readFile(rosterPath, 'utf8'))
      expect(persisted.rows[0].quota).toEqual({
        limits: [
          {
            scope: 'all',
            label: 'all',
            kind: 'reading',
            checkedAt: observation.checkedAt,
            usedPercent: 10,
          },
        ],
      })
    } finally {
      await source?.dispose()
      await fixture.runtime.dispose?.()
      await rm(fixture.directory, { recursive: true, force: true })
    }
  })
})

describe('Pi Antigravity model catalog', () => {
  it('overlays hosted Pi model records and leaves standalone records byte-identical', async () => {
    const fixture = await recoveryFixture()
    const previous = process.env.CORTEXKIT_MODEL_FACTS
    async function registeredModels() {
      let config: ProviderConfig | undefined
      let shutdown: (() => Promise<void>) | undefined
      try {
        await registerCortexKitPiAntigravity(
          {
            registerProvider: (id: unknown, provider?: ProviderConfig) => {
              expect(id).toBe('google')
              config = provider
            },
            registerCommand: mock(),
            on: (event: string, handler: unknown) => {
              if (event === 'session_shutdown')
                shutdown = handler as () => Promise<void>
              return () => {}
            },
          },
          fixture.seams,
        )
        if (!config?.models) throw new Error('Pi did not register any models')
        return config.models
      } finally {
        await shutdown?.()
      }
    }

    try {
      delete process.env.CORTEXKIT_MODEL_FACTS
      const standalone = await registeredModels()
      const legacy = Object.values(getPublicModelDefinitions()).map(
        (model) => ({
          id: model.id,
          name: model.name,
          reasoning: model.reasoning,
          thinkingLevelMap: {
            off: null,
            minimal: null,
            low: 'low',
            medium: 'medium',
            high: 'high',
            xhigh: model.variants?.xhigh ? 'xhigh' : null,
            max: null,
          },
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: model.limit.context,
          maxTokens: model.limit.output,
        }),
      )
      expect(JSON.stringify(standalone)).toBe(JSON.stringify(legacy))

      const path = join(fixture.directory, 'model-facts.json')
      await writeFile(
        path,
        JSON.stringify({
          ...modelFactsFixture,
          sign_ins: {
            antigravity: {
              ...modelFactsFixture.sign_ins.antigravity,
              'google/antigravity-gemini-4-carbon': {
                name: 'Catalog Carbon on Antigravity',
                limit: { output: 60000 },
                reasoning_options: ['medium', 'high', 'xhigh'],
              },
            },
          },
        }),
      )
      process.env.CORTEXKIT_MODEL_FACTS = path
      const hosted = await registeredModels()
      expect(hosted.map((model) => model.id)).toEqual(
        standalone.map((model) => model.id),
      )
      const carbon = 'antigravity-gemini-4-carbon'
      expect(hosted.find((model) => model.id === carbon)).toMatchObject({
        name: 'Catalog Carbon on Antigravity',
        contextWindow: 1048576,
        maxTokens: 60000,
        input: ['text', 'image'],
        thinkingLevelMap: {
          low: null,
          medium: 'medium',
          high: 'high',
          xhigh: null,
        },
      })
      expect(
        hosted.find((model) => model.id === 'antigravity-gemini-4-neon'),
      ).toMatchObject({
        contextWindow: 524288,
        maxTokens: 65536,
        input: ['text', 'image'],
        thinkingLevelMap: {
          low: 'low',
          medium: 'medium',
          high: 'high',
          xhigh: 'xhigh',
        },
      })
    } finally {
      if (previous === undefined) delete process.env.CORTEXKIT_MODEL_FACTS
      else process.env.CORTEXKIT_MODEL_FACTS = previous
      await rm(fixture.directory, { recursive: true, force: true })
    }
  })

  // Neon's context follows Google's documented 512K window (issue #123).
  it.each([
    ['Hydrogen', 1048576],
    ['Neon', 524288],
  ] as const)('publishes %s with reasoning and the declared output limit', async (family, contextWindow) => {
    const registerProvider = mock()
    await cortexKitPiAntigravityAuth({
      registerProvider,
      registerCommand: mock(),
    } as never)
    const config = registerProvider.mock.calls[0]?.[1] as {
      models: Array<{ id: string }>
    }
    expect(
      config.models.find(
        (model) => model.id === `antigravity-gemini-4-${family.toLowerCase()}`,
      ),
    ).toMatchObject({
      name: `Gemini 4 ${family} (Antigravity)`,
      reasoning: true,
      contextWindow,
      maxTokens: 65536,
    })
  })

  it('publishes Carbon with reasoning and the declared output limit', async () => {
    const registerProvider = mock()
    await cortexKitPiAntigravityAuth({
      registerProvider,
      registerCommand: mock(),
    } as never)
    const config = registerProvider.mock.calls[0]?.[1] as {
      models: Array<{ id: string }>
    }
    expect(
      config.models.find((model) => model.id === 'antigravity-gemini-4-carbon'),
    ).toMatchObject({
      name: 'Gemini 4 Carbon (Antigravity)',
      reasoning: true,
      contextWindow: 1048576,
      maxTokens: 65536,
    })
  })

  it('registers only the current Antigravity text catalog', async () => {
    const registerProvider = mock()
    await cortexKitPiAntigravityAuth({
      registerProvider,
      registerCommand: mock(),
    } as never)
    const config = registerProvider.mock.calls[0]?.[1] as {
      models: Array<{ id: string }>
    }
    expect(config.models.map((model) => model.id).sort()).toEqual([
      'antigravity-claude-opus-5-5',
      'antigravity-claude-sonnet-5-5',
      'antigravity-gemini-4-carbon',
      'antigravity-gemini-4-hydrogen',
      'antigravity-gemini-4-neon',
    ])
  })

  it('keeps retired and unsupported image-output chat models out of the Google provider', async () => {
    const registerProvider = mock()
    await cortexKitPiAntigravityAuth({
      registerProvider,
      registerCommand: mock(),
    } as never)

    expect(registerProvider).toHaveBeenCalledTimes(1)
    const [providerId, config] = registerProvider.mock.calls[0] as [
      string,
      {
        models: Array<{ id: string }>
      },
    ]
    expect(providerId).toBe('google')
    const modelIds = config.models.map((model) => model.id)

    expect(modelIds).not.toContain('antigravity-gemini-3.1-pro')
    expect(modelIds).not.toContain('antigravity-gemini-3.6-flash')
    expect(modelIds).not.toContain('antigravity-gemini-3.7-flash')
    expect(modelIds).not.toContain('antigravity-gemini-3.1-flash-image')
    expect(modelIds).not.toContain('antigravity-gemini-3.8-flash-cyber')
  })
})

it('replaces the native Google catalog and reads only the google OAuth credential in the real Pi registry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antigravity-pi-provider-'))
  try {
    const authPath = join(directory, 'auth.json')
    const credentials = JSON.stringify({
      google: {
        type: 'oauth',
        access: 'synthetic-google-access',
        refresh: 'synthetic-google-refresh|synthetic-project',
        expires: Date.now() + 3_600_000,
      },
      'google-antigravity': {
        type: 'oauth',
        access: 'synthetic-old-provider-access',
        refresh: 'synthetic-old-provider-refresh|synthetic-old-project',
        expires: Date.now() + 3_600_000,
      },
    })
    await writeFile(authPath, credentials, { mode: 0o600 })
    const runtime = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    })
    const registry = new ModelRegistry(runtime)
    const nativeGoogle = registry
      .getAll()
      .filter((model) => model.provider === 'google')
    expect(nativeGoogle.length).toBeGreaterThan(0)
    expect(
      nativeGoogle.some((model) => !model.id.startsWith('antigravity-')),
    ).toBe(true)

    const registerProvider: ExtensionAPI['registerProvider'] =
      registry.registerProvider.bind(registry)
    await cortexKitPiAntigravityAuth({
      registerProvider,
      registerCommand: mock(),
    } as never)

    const models = registry
      .getAll()
      .filter((model) => model.provider === 'google')
    expect(models.map((model) => model.id).sort()).toEqual([
      'antigravity-claude-opus-5-5',
      'antigravity-claude-sonnet-5-5',
      'antigravity-gemini-4-carbon',
      'antigravity-gemini-4-hydrogen',
      'antigravity-gemini-4-neon',
    ])
    for (const family of ['opus', 'sonnet']) {
      expect(
        registry.find('google', `antigravity-claude-${family}-5-5`),
      ).toMatchObject({
        reasoning: true,
        contextWindow: 1000000,
        maxTokens: 128000,
      })
      expect(
        registry.find('google', `antigravity-claude-${family}-4-6-thinking`),
      ).toBeUndefined()
    }
    expect(models.every((model) => model.id.startsWith('antigravity-'))).toBe(
      true,
    )
    expect(registry.find('google', 'antigravity-gemini-4-neon')).toBeDefined()
    expect(
      registry.find('google-antigravity', 'antigravity-gemini-4-neon'),
    ).toBeUndefined()
    expect(registry.getRegisteredProviderIds()).toEqual(['google'])
    expect(
      registry.getRegisteredProviderConfig('google')?.streamSimple,
    ).toBeDefined()
    expect((await registry.getProviderAuth('google'))?.auth.apiKey).toBe(
      'synthetic-google-access',
    )
    expect(await readFile(authPath, 'utf8')).toBe(credentials)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('the production default entry selects the vault stream and registers the shared menu', async () => {
  const directory = await mkdtemp(
    join(
      process.platform === 'win32' ? tmpdir() : '/tmp',
      'antigravity-pi-default-',
    ),
  )
  const previous = process.env.PI_ANTIGRAVITY_AUTH_FILE
  process.env.PI_ANTIGRAVITY_AUTH_FILE = join(directory, 'accounts.json')
  try {
    const { mkdir } = await import('node:fs/promises')
    const { dirname } = await import('node:path')
    const modeFile = getPiAntigravityVaultModeFile()
    await mkdir(dirname(modeFile), { recursive: true, mode: 0o700 })
    await writeFile(
      modeFile,
      JSON.stringify({
        version: 1,
        mode: 'custody',
        routeId: 'synthetic-route',
      }),
      { mode: 0o600 },
    )
    const claustrum = await loadCommonAuthClaustrum()
    const setup = new PiVaultSetup({
      claustrum,
      stateDir: getPiAntigravityVaultDir(),
      modeFile,
      readHostSlot: () => {
        throw new Error('Vault setup must not read a native login')
      },
      connectEnrollment: async () => ({
        enrollPropose: async () => ({ requestId: 'synthetic-request' }),
        enrollPoll: async () => ({
          status: 'approved',
          name: PI_ANTIGRAVITY_ENROLLMENT_NAME,
          token: 'b'.repeat(64),
          tokenGeneration: 1,
        }),
        close: () => {},
      }),
    })
    expect((await setup.connectStep()).state).toBe('approved')
    const registerProvider = mock()
    const registerCommand = mock()
    await cortexKitPiAntigravityAuth({
      registerProvider,
      registerCommand,
    } as never)
    expect(registerProvider).toHaveBeenCalledTimes(1)
    const [provider, config] = registerProvider.mock.calls[0] as [
      string,
      { apiKey?: string; oauth?: unknown; streamSimple?: unknown },
    ]
    expect(provider).toBe('google')
    expect(config.apiKey).toBe(CUSTODY_PROVIDER_KEY_MARKER)
    expect(config.oauth).toBeUndefined()
    expect(config.streamSimple).toBeFunction()
    expect(registerCommand).toHaveBeenCalledTimes(1)
    expect(registerCommand.mock.calls[0]?.[0]).toBe('antigravity')
  } finally {
    if (previous === undefined) delete process.env.PI_ANTIGRAVITY_AUTH_FILE
    else process.env.PI_ANTIGRAVITY_AUTH_FILE = previous
    await rm(directory, { recursive: true, force: true })
  }
})

/** Owned temporary Pi and plugin paths; nothing reads the user's real slots. */
async function recoveryFixture() {
  const directory = await mkdtemp(
    join(
      process.platform === 'win32' ? tmpdir() : '/tmp',
      'antigravity-pi-recovery-',
    ),
  )
  const vaultDir = join(directory, 'plugin-vault')
  await mkdir(vaultDir, { recursive: true, mode: 0o700 })
  const claustrum = await loadCommonAuthClaustrum()
  const paths = {
    directory,
    vaultDir,
    modeFile: join(vaultDir, 'pi-mode.json'),
    authPath: join(directory, 'native-agent', 'auth.json'),
    stashPath: join(vaultDir, 'google-login-stash.json'),
  }
  await mkdir(join(directory, 'native-agent'), { recursive: true, mode: 0o700 })
  const enrollment = claustrum.hostEnrollmentPaths({
    stateDir: vaultDir,
    host: PI_ANTIGRAVITY_VAULT_HOST,
  })
  const seams: PiVaultSeams = {
    vaultDir,
    modeFile: paths.modeFile,
    rosterFile: join(vaultDir, 'roster.json'),
    nativeAuthPath: paths.authPath,
    nativeStashPath: paths.stashPath,
    readHostSlot: () => {
      throw new Error('Startup recovery read the native Google login')
    },
    connect: async () => {
      throw new Error('Startup recovery opened a vault connection')
    },
    connectEnrollment: async () => {
      throw new Error('Startup recovery opened an enrollment connection')
    },
  }
  return { ...paths, claustrum, enrollment, seams }
}

// Pretty-printed with a neighbour so a re-serialization would change the bytes.
const NATIVE_AUTH = `{
  "google": { "type": "oauth", "access": "synthetic-native-access", "refresh": "synthetic-native-refresh|synthetic-native-project", "expires": 1 },
  "anthropic": { "type": "api_key", "key": "synthetic-neighbour" }
}
`

type RecoveryFixture = Awaited<ReturnType<typeof recoveryFixture>>

/**
 * States in which the startup slot synchronization refuses: authority or mode
 * cannot be read, custody is selected without an approved enrollment, or a
 * legacy credential path is unsafe. Before the recovery
 * provider existed, each one made the extension fail to load on every start.
 */
const LOCKOUTS: Array<{
  name: string
  prepare: (fixture: RecoveryFixture) => Promise<void>
  reason: string
  /** Local mode: the Vault section legitimately reports the native login. */
  local?: boolean
}> = [
  {
    name: 'an unreadable enrollment state',
    prepare: async (fixture) => {
      await writeFile(fixture.enrollment.statePath, '{ torn', { mode: 0o600 })
      await writeFile(fixture.authPath, NATIVE_AUTH, { mode: 0o600 })
    },
    reason: 'cannot be read',
  },
  {
    name: 'an unreadable mode file',
    prepare: async (fixture) => {
      await writeFile(fixture.modeFile, '{ torn', { mode: 0o600 })
      await writeFile(fixture.authPath, NATIVE_AUTH, { mode: 0o600 })
    },
    reason: 'cannot be read',
  },
  {
    name: 'custody mode with no enrollment',
    prepare: async (fixture) => {
      await writeFile(
        fixture.modeFile,
        JSON.stringify({ version: 1, mode: 'custody' }),
        { mode: 0o600 },
      )
      await writeFile(fixture.authPath, NATIVE_AUTH, { mode: 0o600 })
    },
    reason: 'must be approved',
  },
  {
    name: 'an unsafe legacy Google login path',
    prepare: async (fixture) => {
      await writeFile(fixture.authPath, NATIVE_AUTH, { mode: 0o600 })
      await mkdir(fixture.stashPath, { mode: 0o700 })
    },
    reason: 'Check the plugin log for details.',
    local: true,
  },
]

/** Model ids of the provider a clean local start registers. */
async function localModelIds(): Promise<string[]> {
  const fixture = await recoveryFixture()
  try {
    const registerProvider = mock()
    await registerCortexKitPiAntigravity(
      { registerProvider, registerCommand: mock() } as never,
      fixture.seams,
    )
    const [, config] = registerProvider.mock.calls[0] as unknown as [
      string,
      ProviderConfig,
    ]
    expect(config.oauth).toBeDefined()
    return (config.models ?? []).map((model) => model.id).sort()
  } finally {
    await rm(fixture.directory, { recursive: true, force: true })
  }
}

async function refusal(
  config: ProviderConfig,
  apiKey: string,
): Promise<{ stopReason: string; errorMessage?: string }> {
  const model = {
    ...config.models?.find((entry) => entry.id === 'antigravity-gemini-4-neon'),
    api: config.api,
    provider: 'google',
    baseUrl: config.baseUrl,
  } as never
  const stream = config.streamSimple?.(
    model,
    {
      messages: [{ role: 'user', content: 'recovery-nonce', timestamp: 0 }],
    } as never,
    { apiKey },
  )
  if (!stream) throw new Error('The provider has no stream')
  return stream.result()
}

describe('Pi startup when the credential slot cannot be synchronized', () => {
  it('leaves vault mode by clearing the placeholder and legacy stash, then asks for a Google login', async () => {
    const fixture = await recoveryFixture()
    const handlers = new Map<
      string,
      (event: unknown, context: unknown) => Promise<void>
    >()
    const network = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(async () => {
        throw new Error('The cleared slot fixture refuses network fetches')
      }, globalThis.fetch),
    )
    try {
      await writeFile(fixture.authPath, NATIVE_AUTH, { mode: 0o600 })
      const setup = new PiVaultSetup({
        claustrum: fixture.claustrum,
        stateDir: fixture.vaultDir,
        modeFile: fixture.modeFile,
        readHostSlot: () => {
          throw new Error('Vault setup must not read a dormant native login')
        },
        connectEnrollment: async () => ({
          enrollPropose: async () => ({
            requestId: 'clear-slot-enrollment',
          }),
          enrollPoll: async () => ({
            status: 'approved',
            name: PI_ANTIGRAVITY_ENROLLMENT_NAME,
            token: 'b'.repeat(64),
            tokenGeneration: 1,
          }),
          close: () => {},
        }),
      })
      expect((await setup.connectStep()).state).toBe('approved')
      const registerProvider = mock()
      const extension = await registerCortexKitPiAntigravity(
        {
          registerProvider,
          registerCommand: mock(),
          on: (event: string, handler: never) => handlers.set(event, handler),
        } as never,
        fixture.seams,
      )
      expect(
        (registerProvider.mock.calls.at(-1) as [string, ProviderConfig])[1]
          .oauth,
      ).toBeUndefined()
      expect(existsSync(fixture.stashPath)).toBe(false)
      await writeFile(fixture.stashPath, 'legacy credentials, not JSON', {
        mode: 0o600,
      })
      const content = await extension.vaultSection.build({
        sessionId: 'clear-slot',
        notify: () => {},
      })
      const forget = content.actions?.find((entry) => entry.id === 'forget')
      if (!forget)
        throw new Error('The Vault section offers no disconnect action')
      const warning = await forget
        .run({
          values: {},
          invocation: { sessionId: 'clear-slot', notify: () => {} },
        })
        .catch((error: unknown) => error)
      expect(warning).toBeInstanceOf(PiVaultSetupError)
      const message =
        'Pi is no longer using the vault. Sign in to Google again with /login google.'
      expect((warning as Error).message).toBe(message)
      expect((warning as Error).message).not.toMatch(
        /\d|rate limited|rate_limit|resource_exhausted|try again later|unavailable|exhausted|overloaded/i,
      )
      expect(JSON.parse(await readFile(fixture.modeFile, 'utf8')).mode).toBe(
        'local',
      )
      const local = (
        registerProvider.mock.calls.at(-1) as [string, ProviderConfig]
      )[1]
      expect(local.oauth).toBeDefined()
      expect(await refusal(local, CUSTODY_PROVIDER_KEY_MARKER)).toMatchObject({
        stopReason: 'error',
        errorMessage: message,
      })
      expect(JSON.parse(await readFile(fixture.authPath, 'utf8'))).toEqual({
        anthropic: { type: 'api_key', key: 'synthetic-neighbour' },
      })
      expect(existsSync(fixture.stashPath)).toBe(false)
      expect(network).not.toHaveBeenCalled()
    } finally {
      network.mockRestore()
      await handlers.get('session_shutdown')?.({}, {})
      await rm(fixture.directory, { recursive: true, force: true })
    }
  })

  it('still refuses a different PiSlotError when leaving vault mode without exposing its message', async () => {
    const fixture = await recoveryFixture()
    const slotModule = await loadCommonAuthPiSlot()
    const failure = new slotModule.PiSlotError('unsafe-path')
    const handlers = new Map<
      string,
      (event: unknown, context: unknown) => Promise<void>
    >()
    const logged: string[] = []
    setLogSink((record) => logged.push(record.message))
    try {
      await writeFile(fixture.authPath, NATIVE_AUTH, { mode: 0o600 })
      const registerProvider = mock()
      await registerCortexKitPiAntigravity(
        {
          registerProvider,
          registerCommand: mock(),
          on: (event: string, handler: never) => handlers.set(event, handler),
        } as never,
        {
          ...fixture.seams,
          loadPiSlot: async () => ({
            ...slotModule,
            openPiSlot: (options) => ({
              ...slotModule.openPiSlot(options),
              exitVault: async () => {
                throw failure
              },
            }),
          }),
        },
      )
      await expect(
        handlers.get('session_start')?.(
          {},
          { modelRegistry: { refresh: mock() } },
        ),
      ).rejects.toThrow('Check the plugin log for details.')
      const config = (
        registerProvider.mock.calls.at(-1) as [string, ProviderConfig]
      )[1]
      expect(config.oauth).toBeUndefined()
      expect(
        (await refusal(config, CUSTODY_PROVIDER_KEY_MARKER)).errorMessage,
      ).toContain('Check the plugin log for details.')
      expect(
        logged.filter((message) => message.includes(failure.message)),
      ).toHaveLength(2)
      expect(await readFile(fixture.authPath, 'utf8')).toBe(NATIVE_AUTH)
    } finally {
      setLogSink(null)
      await handlers.get('session_shutdown')?.({}, {})
      await rm(fixture.directory, { recursive: true, force: true })
    }
  })

  for (const changedSlot of [false, true])
    it(`[hosted] replaces the native slot without a stash, refuses a missing bridge, then ${changedSlot ? 'preserves a changed slot without a notice' : 'clears the marker and asks for login'} on leaving host mode`, async () => {
      await withVaultHost('thalamus', undefined, async () => {
        const fixture = await recoveryFixture()
        const fetchImpl = Object.assign(async () => {
          throw new Error('hosted test must not fetch')
        }, globalThis.fetch)
        const network = spyOn(globalThis, 'fetch').mockImplementation(fetchImpl)
        const handlers = new Map<
          string,
          (event: unknown, context: unknown) => Promise<void>
        >()
        const registerProvider = mock()
        try {
          await writeFile(fixture.authPath, NATIVE_AUTH, { mode: 0o600 })
          await writeFile(fixture.stashPath, 'legacy credentials, not JSON', {
            mode: 0o600,
          })
          const extension = await registerCortexKitPiAntigravity(
            {
              registerProvider,
              registerCommand: mock(),
              on: (event: string, handler: never) =>
                handlers.set(event, handler),
            } as never,
            fixture.seams,
          )
          expect(
            JSON.parse(await readFile(fixture.authPath, 'utf8')).google,
          ).toEqual({ type: 'api_key', key: CUSTODY_PROVIDER_KEY_MARKER })
          expect(existsSync(fixture.stashPath)).toBe(false)
          const [, config] = registerProvider.mock.calls.at(-1) as unknown as [
            string,
            ProviderConfig,
          ]
          expect(config.oauth).toBeUndefined()
          for (const apiKey of [
            CUSTODY_PROVIDER_KEY_MARKER,
            'synthetic-native-access',
          ]) {
            const result = await refusal(config, apiKey)
            expect(result.stopReason).toBe('error')
          }
          const content = await extension.vaultSection.build({
            sessionId: 'hosted',
            notify: () => {},
          })
          expect(content.lines?.[0]).toBe('Served by Thalamus')
          expect(content.actions ?? []).toEqual([])
          expect(network).not.toHaveBeenCalled()
          expect(existsSync(fixture.enrollment.tokenPath)).toBe(false)
          if (changedSlot)
            await writeFile(
              fixture.authPath,
              NATIVE_AUTH.replace(
                'synthetic-native-access',
                'new-native-access',
              ),
            )
          delete process.env.CORTEXKIT_VAULT_HOST
          const synchronize = handlers.get('session_start')
          expect(synchronize).toBeDefined()
          const changing = synchronize?.(
            {},
            { modelRegistry: { refresh: mock() } },
          )
          if (!changedSlot) {
            await expect(changing).rejects.toThrow(
              'Pi is no longer using the vault. Sign in to Google again with /login google.',
            )
          } else expect(await changing).toBeUndefined()
          expect(
            (registerProvider.mock.calls.at(-1) as [string, ProviderConfig])[1]
              .oauth,
          ).toBeDefined()
          expect(
            JSON.parse(await readFile(fixture.authPath, 'utf8')).google,
          ).toEqual(
            changedSlot
              ? JSON.parse(
                  NATIVE_AUTH.replace(
                    'synthetic-native-access',
                    'new-native-access',
                  ),
                ).google
              : undefined,
          )
        } finally {
          network.mockRestore()
          await handlers.get('session_shutdown')?.({}, {})
          await rm(fixture.directory, { recursive: true, force: true })
        }
      })
    })
  for (const lockout of LOCKOUTS)
    it(`registers the menu and a refusing google provider for ${lockout.name}`, async () => {
      const fixture = await recoveryFixture()
      const savedFetch = globalThis.fetch
      let fetches = 0
      globalThis.fetch = Object.assign(async () => {
        fetches++
        throw new Error('The recovery fixture refuses network fetches')
      }, savedFetch)
      try {
        await lockout.prepare(fixture)
        const nativeBefore = await readFile(fixture.authPath, 'utf8')
        const stashBefore = await readFile(fixture.stashPath, 'utf8').catch(
          () => undefined,
        )
        const order: string[] = []
        const registerProvider = mock((id: string) => {
          order.push(`provider:${id}`)
        })
        const registerCommand = mock((name: string) => {
          order.push(`command:${name}`)
        })

        const extension = await registerCortexKitPiAntigravity(
          { registerProvider, registerCommand } as never,
          lockout.local
            ? {
                ...fixture.seams,
                readHostSlot: () =>
                  JSON.parse(readFileSync(fixture.authPath, 'utf8')).google,
              }
            : fixture.seams,
        )

        expect(order).toEqual(['provider:google', 'command:antigravity'])
        const [, config] = registerProvider.mock.calls[0] as unknown as [
          string,
          ProviderConfig,
        ]
        // Same provider id and the same models local and vault serving list.
        expect(config.models?.map((model) => model.id).sort()).toEqual(
          await localModelIds(),
        )
        // No OAuth: Pi can never refresh or replace the native login here.
        expect(config.oauth).toBeUndefined()
        for (const apiKey of [
          CUSTODY_PROVIDER_KEY_MARKER,
          'synthetic-native-access',
        ]) {
          const result = await refusal(config, apiKey)
          expect(result.stopReason).toBe('error')
          expect(result.errorMessage).toContain('No request was sent')
        }
        expect(fetches).toBe(0)
        expect(await readFile(fixture.authPath, 'utf8')).toBe(nativeBefore)
        expect(
          await readFile(fixture.stashPath, 'utf8').catch(() => undefined),
        ).toBe(stashBefore)
        // The Vault section is reachable and offers, as the state allows,
        // requesting vault access again, serving from the local login, or
        // forgetting the enrollment.
        // Replacing a native login stays with Pi's /login and /logout.
        const content = await extension.vaultSection.build({
          sessionId: 'recovery',
          notify: () => {},
        })
        expect(content.actions?.length ?? 0).toBeGreaterThan(0)
      } finally {
        globalThis.fetch = savedFetch
        await rm(fixture.directory, { recursive: true, force: true })
      }
    })

  it('refuses unsynchronized slots without showing the library error code', async () => {
    for (const lockout of LOCKOUTS) {
      const fixture = await recoveryFixture()
      try {
        await lockout.prepare(fixture)
        const registerProvider = mock()
        await registerCortexKitPiAntigravity(
          { registerProvider, registerCommand: mock() } as never,
          fixture.seams,
        )
        const [, config] = registerProvider.mock.calls[0] as unknown as [
          string,
          ProviderConfig,
        ]
        expect(
          (await refusal(config, CUSTODY_PROVIDER_KEY_MARKER)).errorMessage,
        ).toContain(lockout.reason)
      } finally {
        await rm(fixture.directory, { recursive: true, force: true })
      }
    }
  })

  it.each(
    hostFileErrorKinds,
  )('keeps a Pi slot loader %s error out of the model refusal', async (kind) => {
    const fixture = await recoveryFixture()
    const error = await hostFileError(kind)
    const logs: string[] = []
    const registerProvider = mock()
    setLogSink((record) => logs.push(record.message))
    try {
      await registerCortexKitPiAntigravity(
        { registerProvider, registerCommand: mock() } as never,
        {
          ...fixture.seams,
          loadPiSlot: async () => {
            throw error
          },
        },
      )
      const [, config] = registerProvider.mock.calls[0] as unknown as [
        string,
        ProviderConfig,
      ]
      const result = await refusal(config, CUSTODY_PROVIDER_KEY_MARKER)
      expect(result.stopReason).toBe('error')
      expectNoOpenCodeRetryHints(result.errorMessage ?? '')
      expect(result.errorMessage).not.toContain('x.json')
      expect(
        logs.filter((entry) => entry.includes(retryHintPath)),
      ).toHaveLength(1)
    } finally {
      setLogSink(null)
      await rm(fixture.directory, { recursive: true, force: true })
    }
  })

  it('serves local again once the Vault section chooses the local login', async () => {
    const fixture = await recoveryFixture()
    try {
      await LOCKOUTS[2]?.prepare(fixture)
      const nativeBefore = await readFile(fixture.authPath, 'utf8')
      const registerProvider = mock()
      const extension = await registerCortexKitPiAntigravity(
        { registerProvider, registerCommand: mock() } as never,
        fixture.seams,
      )
      const content = await extension.vaultSection.build({
        sessionId: 'recovery',
        notify: () => {},
      })
      const useLocal = content.actions?.find(
        (entry) => entry.id === 'use-local',
      )
      if (!useLocal) throw new Error('The Vault section offers no local remedy')
      await useLocal.run({
        values: {},
        invocation: { sessionId: 'recovery', notify: () => {} },
      })
      expect(registerProvider).toHaveBeenCalledTimes(2)
      const [, config] = registerProvider.mock.calls[1] as unknown as [
        string,
        ProviderConfig,
      ]
      expect(config.oauth).toBeDefined()
      expect(await readFile(fixture.authPath, 'utf8')).toBe(nativeBefore)
    } finally {
      await rm(fixture.directory, { recursive: true, force: true })
    }
  })
})

it('finishes an older slot synchronization before a mode change registers its provider', async () => {
  const fixture = await recoveryFixture()
  const admitted = Promise.withResolvers<void>()
  let armed = false
  let readEntries = 0
  let readsBeforeRequest = 0
  const createRuntime = vaultSource.createPiVaultRuntime
  const runtimeSpy = spyOn(
    vaultSource,
    'createPiVaultRuntime',
  ).mockImplementation((readHostSlot, seams, changed) =>
    createRuntime(
      readHostSlot,
      seams,
      changed &&
        ((record) => {
          if (armed && record.mode === 'local') readsBeforeRequest = readEntries
          const pending = changed(record)
          if (armed && record.mode === 'local') admitted.resolve()
          return pending
        }),
    ),
  )
  try {
    await writeFile(
      fixture.modeFile,
      JSON.stringify({ version: 1, mode: 'custody' }),
      { mode: 0o600 },
    )
    await writeFile(fixture.authPath, NATIVE_AUTH, { mode: 0o600 })
    const setup = new PiVaultSetup({
      claustrum: fixture.claustrum,
      stateDir: fixture.vaultDir,
      modeFile: fixture.modeFile,
      readHostSlot: () => {
        throw new Error('Vault setup must not read a native login')
      },
      connectEnrollment: async () => ({
        enrollPropose: async () => ({ requestId: 'synthetic-request' }),
        enrollPoll: async () => ({
          status: 'approved',
          name: PI_ANTIGRAVITY_ENROLLMENT_NAME,
          token: 'b'.repeat(64),
          tokenGeneration: 1,
        }),
        close: () => {},
      }),
    })
    expect((await setup.connectStep()).state).toBe('approved')

    // Hold one enrollment read after it has read the files, the way a slow
    // continuation would deliver an authority that a later change overtook.
    let holdAt: number | undefined
    let release = () => {}
    const held = Promise.withResolvers<void>()
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const claustrum = {
      ...fixture.claustrum,
      readClaustrumEnrollmentStatus: async (
        ...args: Parameters<
          typeof fixture.claustrum.readClaustrumEnrollmentStatus
        >
      ) => {
        readEntries++
        const status = await fixture.claustrum.readClaustrumEnrollmentStatus(
          ...args,
        )
        if (holdAt !== undefined && --holdAt === 0) {
          held.resolve()
          await gate
        }
        return status
      },
    }
    const slotModule = await loadCommonAuthPiSlot()
    let exited = false
    const loadPiSlot: typeof loadCommonAuthPiSlot = async () => ({
      ...slotModule,
      openPiSlot: (options) => {
        const slot = slotModule.openPiSlot(options)
        return {
          ...slot,
          exitVault: async () => {
            const result = await slot.exitVault()
            exited = true
            return result
          },
        }
      },
    })
    const handlers: Array<(event: unknown, context: unknown) => Promise<void>> =
      []
    const registerProvider = mock()
    const extension = await registerCortexKitPiAntigravity(
      {
        registerProvider,
        registerCommand: mock(),
        on: (_event: string, handler: never) => handlers.push(handler),
      } as never,
      {
        ...fixture.seams,
        loadClaustrum: async () => claustrum,
        loadPiSlot,
      },
    )
    expect(
      (registerProvider.mock.calls.at(-1) as [string, ProviderConfig])[1]
        .apiKey,
    ).toBe(CUSTODY_PROVIDER_KEY_MARKER)
    const content = await extension.vaultSection.build({
      sessionId: 'race',
      notify: () => {},
    })
    const forget = content.actions?.find((entry) => entry.id === 'forget')
    if (!forget) throw new Error('The Vault section offers no forget action')

    // The session_start synchronization reads custody twice; hold its second read.
    holdAt = 2
    const handler = handlers[0]
    if (!handler) throw new Error('No session_start handler was registered')
    const sessionStart = handler(
      { type: 'session_start' },
      { modelRegistry: { refresh: () => {} } },
    )
    await held.promise
    const registrationsBeforeRequest = registerProvider.mock.calls.length
    const authBeforeRequest = await readFile(fixture.authPath, 'utf8')
    armed = true
    const forgetting = forget.run({
      values: {},
      invocation: { sessionId: 'race', notify: () => {} },
    })
    const finished = Promise.allSettled([sessionStart, forgetting])
    try {
      // The mode-change callback has queued its synchronization before acknowledging admission.
      await admitted.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(readEntries).toBe(readsBeforeRequest)
      expect(exited).toBe(false)
      expect(registerProvider.mock.calls).toHaveLength(
        registrationsBeforeRequest,
      )
      expect(await readFile(fixture.authPath, 'utf8')).toBe(authBeforeRequest)
    } finally {
      release()
      await finished
    }
    // The held run may fail closed once it re-reads authority (Pi reports a
    // session_start failure without stopping); Forget must finish with its login notice.
    const [, forgot] = await finished
    expect(forgot.status).toBe('rejected')
    if (forgot.status === 'rejected')
      expect((forgot.reason as Error).message).toBe(
        'Pi is no longer using the vault. Sign in to Google again with /login google.',
      )

    expect(exited).toBe(true)
    const [, last] = registerProvider.mock.calls.at(-1) as [
      string,
      ProviderConfig,
    ]
    // The mode file now says local and the vault marker is gone: the last
    // registration must be the local provider, not whatever the overtaken
    // session_start run registered (the vault provider when it trusted its
    // stale authority read, the refusing provider when it failed closed).
    expect(last.oauth).toBeDefined()
    expect(
      JSON.parse(await readFile(fixture.authPath, 'utf8')).google,
    ).toBeUndefined()
  } finally {
    runtimeSpy.mockRestore()
    await rm(fixture.directory, { recursive: true, force: true })
  }
})
