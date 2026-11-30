import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import {
  createAccountRepositoryFactory,
  initializeFreshAccountStore,
  loadCommonAuthStoreModules,
  readAccountStoreBinding,
} from '@cortexkit/antigravity-auth-core'

import { createDefaultAccountStoreOperations, runCli } from './cli'
import { __resetProcessHeartbeatForTest } from './process-heartbeat'
import { __resetRuntimeLayoutRunsForTest } from './runtime-layout'
import {
  __resetRuntimeLayoutsForTest,
  readForwardedAccountStore,
  runtimeLayoutLocation,
  stateHomeAccountFile,
} from './runtime-paths'
import { __resetVaultFoldersForTest } from './vault-folder'

const ENV = ['OPENCODE_CONFIG_DIR', 'XDG_STATE_HOME'] as const
let root: string
let saved: Record<string, string | undefined>
let count = 0

beforeEach(() => {
  const testRoot = process.env.ANTIGRAVITY_TEST_ROOT
  if (!testRoot)
    throw new Error('test/setup.ts did not pin ANTIGRAVITY_TEST_ROOT')
  const dir = join(testRoot, 'store-relocation-back-flag', String(++count))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  root = realpathSync.native(dir)
  saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]))
  process.env.OPENCODE_CONFIG_DIR = join(root, 'config', 'opencode')
  process.env.XDG_STATE_HOME = join(root, 'state')
  resetProcess()
})

afterEach(() => {
  for (const name of ENV) {
    const value = saved[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  resetProcess()
})

function resetProcess() {
  __resetRuntimeLayoutsForTest()
  __resetRuntimeLayoutRunsForTest()
  __resetVaultFoldersForTest()
  __resetProcessHeartbeatForTest()
}

const configAnchor = () =>
  join(root, 'config', 'opencode', 'antigravity-accounts.json')
const stateAnchor = () => stateHomeAccountFile(runtimeLayoutLocation())

async function publishStore(): Promise<string> {
  const modules = await loadCommonAuthStoreModules()
  const outcome = await initializeFreshAccountStore(modules, {
    legacyPath: configAnchor(),
    now: Date.now,
  })
  if (outcome.status !== 'completed')
    throw new Error(`fresh store is ${outcome.status}`)
  return outcome.receipt.id
}

async function publishedId(anchor: string): Promise<string | undefined> {
  const modules = await loadCommonAuthStoreModules()
  const binding = await readAccountStoreBinding(anchor, modules, Date.now)
  return binding.status === 'bound' ? binding.receipt.id : undefined
}

async function publishedStateId(): Promise<string> {
  const id = await publishedId(stateAnchor())
  if (!id) throw new Error('the state folder did not publish a generation')
  return id
}

async function addAccount(anchor: string) {
  const modules = await loadCommonAuthStoreModules()
  const binding = await readAccountStoreBinding(anchor, modules, Date.now)
  if (binding.status !== 'bound') throw new Error(`store is ${binding.status}`)
  const repository = createAccountRepositoryFactory(modules)({
    paths: binding.paths,
    now: Date.now,
    exchange: async () => {
      throw new Error('the test never refreshes an account')
    },
  })
  try {
    await repository.login({
      id: crypto.randomUUID(),
      refreshToken: 'synthetic-post-move-refresh',
      identity: 'post-move@example.test',
      metadata: { email: 'post-move@example.test', addedAt: 1, lastUsed: 2 },
    })
  } finally {
    await repository.dispose()
  }
}

function snapshot(dir: string): Record<string, unknown> {
  return Object.fromEntries(
    readdirSync(dir, { withFileTypes: true }).map((entry) => {
      const path = join(dir, entry.name)
      return [
        entry.name,
        entry.isDirectory() ? snapshot(path) : readFileSync(path),
      ]
    }),
  )
}

function harness() {
  const stdout: string[] = []
  const stderr: string[] = []
  const prompts: string[] = []
  let heartbeats = 0
  const deps = {
    stdout: { write: (value: string) => stdout.push(value) },
    stderr: { write: (value: string) => stderr.push(value) },
    prompt: async (message: string) => {
      prompts.push(message)
      return 'yes'
    },
    processHeartbeat: async () => {
      heartbeats++
    },
    openBrowser: async () => {},
    performLogin: async () => {
      throw new Error('not expected')
    },
    loadAccounts: async () => null,
    getQuota: async () => [],
    accountStore: createDefaultAccountStoreOperations(),
  }
  return { deps, stdout, stderr, prompts, heartbeats: () => heartbeats }
}

it('does not move a config-folder store forward when --back is given', async () => {
  const id = await publishStore()
  const before = snapshot(root)
  const cli = harness()

  const code = await runCli(
    ['store', 'relocate', '--back', '--offline'],
    cli.deps,
  )

  expect(readForwardedAccountStore(configAnchor())).toBeUndefined()
  expect(snapshot(root)).toEqual(before)
  await expect(publishedId(configAnchor())).resolves.toBe(id)
  await expect(publishedId(stateAnchor())).resolves.toBeUndefined()
  expect(code).toBe(1)
  expect(cli.prompts).toEqual([])
  expect(cli.heartbeats()).toBe(0)
  expect(cli.stdout).toEqual([])
  expect(cli.stderr.join('')).toBe(
    'The account store is already in the config folder. Nothing was moved.\n',
  )
}, 120_000)

it('does not reverse a completed move when relocate is repeated without --back', async () => {
  await publishStore()
  const first = harness()
  expect(
    await runCli(['store', 'relocate', '--offline', '--yes'], first.deps),
  ).toBe(0)
  const id = await publishedStateId()
  const pointer = readForwardedAccountStore(configAnchor())
  expect(pointer).toEqual({ legacyPath: stateAnchor(), id })
  // Make the active store differ from the backup a reverse move would replace.
  await addAccount(stateAnchor())
  resetProcess()
  const before = snapshot(root)
  const second = harness()

  const code = await runCli(['store', 'relocate', '--offline'], second.deps)

  expect(readForwardedAccountStore(configAnchor())).toEqual(pointer)
  expect(snapshot(root)).toEqual(before)
  await expect(publishedId(stateAnchor())).resolves.toBe(id)
  expect(code).toBe(1)
  expect(second.prompts).toEqual([])
  expect(second.heartbeats()).toBe(0)
  expect(second.stdout).toEqual([])
  expect(second.stderr.join('')).toBe(
    'The account store is already in the state folder. Nothing was moved. Run `antigravity-auth store relocate --back --offline` only if you want to return it to the config folder.\n',
  )
}, 120_000)

it('refuses a store forwarded outside the current state folder in either direction', async () => {
  await publishStore()
  const first = harness()
  expect(
    await runCli(['store', 'relocate', '--offline', '--yes'], first.deps),
  ).toBe(0)
  process.env.XDG_STATE_HOME = join(root, 'another-state-home')
  resetProcess()
  const before = snapshot(root)

  for (const direction of [[], ['--back']]) {
    const cli = harness()
    expect(
      await runCli(['store', 'relocate', '--offline', ...direction], cli.deps),
    ).toBe(1)
    expect(cli.prompts).toEqual([])
    expect(cli.heartbeats()).toBe(0)
    expect(cli.stdout).toEqual([])
    expect(cli.stderr.join('')).toBe(
      'The forwarding pointer names a different state folder. Restore the state-folder setting used for the move before retrying.\n',
    )
    expect(snapshot(root)).toEqual(before)
  }
}, 120_000)

it('moves and describes both requested directions after confirmation', async () => {
  const originalId = await publishStore()
  const forward = harness()
  expect(await runCli(['store', 'relocate', '--offline'], forward.deps)).toBe(0)
  const movedId = await publishedStateId()
  expect(readForwardedAccountStore(configAnchor())).toEqual({
    legacyPath: stateAnchor(),
    id: movedId,
  })
  expect(forward.prompts).toEqual([
    expect.stringContaining('into the Antigravity state folder'),
  ])
  expect(forward.stdout.join('')).toContain(
    `Relocation completed: generation ${movedId} is active.`,
  )
  expect(forward.stderr).toEqual([])

  resetProcess()
  const reverse = harness()
  expect(
    await runCli(['store', 'relocate', '--back', '--offline'], reverse.deps),
  ).toBe(0)
  expect(readForwardedAccountStore(configAnchor())).toBeUndefined()
  await expect(publishedId(configAnchor())).resolves.toBe(originalId)
  expect(reverse.prompts).toEqual([
    expect.stringContaining("back into OpenCode's config folder"),
  ])
  expect(reverse.prompts[0]).toContain(
    'replaces the old pre-move backup with your current accounts',
  )
  expect(reverse.stdout.join('')).toContain(
    `Reverse relocation completed: generation ${originalId} is active.`,
  )
  expect(reverse.stderr).toEqual([])
}, 120_000)

it('the mover refuses both wrong directions without the CLI check', async () => {
  await publishStore()
  const { relocate } = createDefaultAccountStoreOperations()
  if (!relocate) throw new Error('the default mover is required')
  const beforeBack = snapshot(root)
  await expect(relocate(true)).rejects.toThrow(
    'The account store is already in the config folder. Nothing was moved.',
  )
  expect(snapshot(root)).toEqual(beforeBack)

  expect(await relocate(false)).toMatchObject({ status: 'completed' })
  const beforeForward = snapshot(root)
  await expect(relocate(false)).rejects.toThrow(
    'The account store is already in the state folder. Nothing was moved.',
  )
  expect(snapshot(root)).toEqual(beforeForward)
}, 120_000)
