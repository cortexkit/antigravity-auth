import { expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { __resetProcessHeartbeatForTest } from './process-heartbeat'
import {
  __resetRuntimeLayoutRunsForTest,
  prepareRuntimeLayout,
  RuntimeLayoutRefusal,
} from './runtime-layout'
import {
  __resetRuntimeLayoutsForTest,
  RUNTIME_LAYOUT_MARKER_FILE,
  runtimeLayoutLocation,
  stateHomeVaultDir,
} from './runtime-paths'

function resetProcess() {
  __resetRuntimeLayoutsForTest()
  __resetRuntimeLayoutRunsForTest()
  __resetProcessHeartbeatForTest()
}

const invalidMarkers = [
  ['an empty layout marker', () => ({})],
  ['a layout marker without a version', (oldDir: string) => ({ oldDir })],
  ['a layout marker without an old folder', () => ({ version: 1 })],
  [
    'an unknown layout marker version',
    (oldDir: string) => ({ version: 2, oldDir }),
  ],
] as const

it.each(
  invalidMarkers,
)('refuses %s while the roster is still in the old vault', async (_label, marker) => {
  const testRoot = process.env.ANTIGRAVITY_TEST_ROOT
  if (!testRoot)
    throw new Error('test/setup.ts did not pin ANTIGRAVITY_TEST_ROOT')
  const root = realpathSync.native(mkdtempSync(join(testRoot, 'empty-marker-')))
  const envNames = ['OPENCODE_CONFIG_DIR', 'XDG_STATE_HOME'] as const
  const saved = Object.fromEntries(
    envNames.map((name) => [name, process.env[name]]),
  )
  const configDir = join(root, 'config', 'opencode')
  try {
    process.env.OPENCODE_CONFIG_DIR = configDir
    process.env.XDG_STATE_HOME = join(root, 'state')
    resetProcess()

    const oldVault = join(configDir, 'antigravity-auth-vault')
    const oldRoster = join(oldVault, 'opencode-roster.json')
    const roster = '{"accounts":[{"id":"synthetic-account"}]}'
    mkdirSync(oldVault, { recursive: true, mode: 0o700 })
    writeFileSync(oldRoster, roster)

    const location = runtimeLayoutLocation()
    const newRoster = join(stateHomeVaultDir(location), 'opencode-roster.json')
    mkdirSync(location.stateHomeDir, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(location.stateHomeDir, RUNTIME_LAYOUT_MARKER_FILE),
      JSON.stringify(marker(location.key)),
    )

    const outcome = await prepareRuntimeLayout({
      version: '3.2.3',
      fence: async () => ({ open: false, blockers: [] }),
      log: { info() {}, warn() {} },
    }).catch((error: unknown) => {
      if (!(error instanceof RuntimeLayoutRefusal)) throw error
      return error.errorClass
    })

    expect(readFileSync(oldRoster, 'utf8')).toBe(roster)
    expect(existsSync(newRoster)).toBe(false)
    expect(outcome).toBe('malformed-marker')
  } finally {
    resetProcess()
    for (const name of envNames) {
      const value = saved[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
})
