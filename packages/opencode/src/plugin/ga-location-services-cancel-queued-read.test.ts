import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { vaultWaitClock } from '../../../../test/support/vault-wait-clock.test.ts'
import {
  createGaLocationServicesFactory,
  createGaRuntimeCollaborators,
} from './ga-location-services.ts'
import { createOperatorSettingsRegistry } from './operator-settings.ts'
import { createLocationRuntime } from './shared/runtime.ts'

it('rejects an aborted queued state read before the first read finishes', async () => {
  const testRoot = process.env.ANTIGRAVITY_TEST_ROOT
  if (!testRoot)
    throw new Error('test/setup.ts did not pin ANTIGRAVITY_TEST_ROOT')
  const directory = mkdtempSync(join(testRoot, 'ga-queued-read-'))
  const previous = {
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  }
  process.env.OPENCODE_CONFIG_DIR = join(directory, 'config')
  process.env.XDG_CONFIG_HOME = join(directory, 'xdg')

  const modeReadStarted = Promise.withResolvers<void>()
  const releaseModeRead = Promise.withResolvers<void>()
  const clock = vaultWaitClock()
  let holdNextModeRead = true
  const factory = createGaLocationServicesFactory({
    loadStoreModules: async () => {
      throw new Error('Recovery must not open a local store')
    },
    resolveAccountFile: (directory) => join(directory, 'accounts.json'),
    now: clock.now,
    runtime: (input) =>
      createGaRuntimeCollaborators({
        ...input,
        accounts: { current: null, quotaLogger: null },
        now: clock.now,
      }),
    createPipeline: async () => {
      throw new Error('Recovery must not construct a local pipeline')
    },
    custody: () => ({
      readMode: async () => {
        if (holdNextModeRead) {
          holdNextModeRead = false
          modeReadStarted.resolve()
          await releaseModeRead.promise
        }
        return { ok: false, reason: 'unreadable fixture authority' }
      },
      custodySource: async () => {
        throw new Error('Recovery must not open a vault source')
      },
      readState: async () => ({ schemaVersion: 1, accounts: {} }),
      menuSection: () => ({
        id: 'vault',
        title: 'Vault',
        build: () => ({ lines: [], actions: [] }),
      }),
      dispose: async () => {},
    }),
  })

  const reads: Promise<unknown>[] = []
  let services: Awaited<ReturnType<typeof factory>> | undefined
  let runtime: Awaited<ReturnType<typeof createLocationRuntime>> | undefined
  try {
    services = await factory({ directory, overrides: {} })
    runtime = await createLocationRuntime({
      ...services.runtime,
      directory,
      operatorSettingsRegistry: createOperatorSettingsRegistry(),
    })
    const serving = await services.start({
      runtime,
      generation: 'g-queued-read',
      send: async () => new Response('not used'),
      notify: () => null,
      isConnected: () => false,
    })
    const scope = { kind: 'sessionless' } as const
    const first = serving.state.read({
      scope,
      signal: new AbortController().signal,
    })
    reads.push(first)
    await Promise.race([modeReadStarted.promise, first])

    const controller = new AbortController()
    const reason = new Error('second read canceled')
    const second = serving.state.read({ scope, signal: controller.signal })
    reads.push(second)
    const barrier = Promise.withResolvers<string>()
    clock.schedule(() => barrier.resolve('second read still pending'), 1)
    const outcome = Promise.race([
      second.then(
        () => 'second read fulfilled',
        (error: unknown) => error,
      ),
      barrier.promise,
    ])

    await Promise.resolve()
    controller.abort(reason)
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
    clock.advance(1)

    expect(await outcome).toBe(reason)
  } finally {
    releaseModeRead.resolve()
    await Promise.allSettled(reads)
    try {
      await services?.dispose()
    } finally {
      try {
        await runtime?.dispose()
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        rmSync(directory, { recursive: true, force: true })
      }
    }
  }
})
