import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  type AccountMetadataV3,
  type AccountMigrationOutcome,
  type AccountQuotaResult,
  type AccountRepository,
  type AccountRow,
  type AccountStorageV4,
  assertPublishedForwardResumable,
  createAccountMigrationFactory,
  createAccountRepositoryFactory,
  createAccountRollbackFactory,
  type EnrollmentAuthority,
  initializeFreshAccountStore,
  loadCommonAuthStoreModules,
  readAccountStoreAdmission,
  readAccountStoreBinding,
  refreshAntigravityToken,
} from '@cortexkit/antigravity-auth-core'
import { authorizeAntigravity, exchangeAntigravity } from './antigravity/oauth'
import type {
  SetupCallbackContext,
  SetupHost,
  SetupIO,
} from './common-auth-embedded/setup/index.js'
import { createLogger } from './plugin/logger'
import {
  type AntigravityTokenExchangeSuccess,
  type OAuthLoginRequest,
  performOAuthLogin,
} from './plugin/oauth-login'
import { commitLogins, replacePoolLogins } from './plugin/persist-account-pool'
import { checkAccountsQuotaStandalone } from './plugin/quota'
import { startOAuthListener } from './plugin/server'
import {
  accountFileForVault,
  getStoragePath,
  initializeFreshAccountStoreFor,
  loadAccounts,
  openAccountStore,
} from './plugin/storage'
import {
  holdCliProcessHeartbeat,
  removeProcessHeartbeat,
} from './process-heartbeat'
import {
  runStoreMove,
  type StoreMoveInput,
  type StoreMoveResult,
  writeStateHomeStoreForward,
} from './runtime-layout'
import {
  decidedAccountStoreAnchor,
  discoveredAccountFile,
  legacyAccountFile,
  readForwardedAccountStore,
  runtimeLayoutLocation,
  stateHomeAccountFile,
} from './runtime-paths'
import {
  assertLocalOpenCodeLogin,
  assertSetupHostsStopped,
  persistPiSetupLogin,
  readOpenCodeAuthority,
  runPluginSetup,
} from './setup.ts'
import { prepareVaultFolder } from './vault-folder'

interface WritableOutput {
  write(value: string): unknown
}

export interface CliDependencies {
  stdout: WritableOutput
  stderr: WritableOutput
  /**
   * Puts this process's heartbeat on disk once a command is about to use the
   * plugin's data. `runCliProcess` supplies it; when it is absent (a caller
   * driving `runCli` directly), no heartbeat is written.
   */
  processHeartbeat?: () => Promise<void>
  /**
   * Settles where the plugin's vault files live, moving them out of
   * OpenCode's config folder when that is safe, and where its account store
   * lives, moving that too when that is safe. Runs before a command that
   * uses them and before its heartbeat. Rejects with the reason when the
   * vault folder cannot be settled; the command then fails with it.
   * `runCliProcess` supplies it; when it is absent, commands read the vault
   * files where the layout marker says and the account store where a
   * forwarding pointer says, without moving anything.
   */
  prepareVaultFolder?: (options?: { accountStore?: boolean }) => Promise<void>
  prompt(message: string): Promise<string>
  openBrowser(url: string): Promise<void>
  isHeadless?(): boolean
  performLogin(
    request: OAuthLoginRequest,
    openBrowser: (url: string) => Promise<void>,
    host?: SetupHost,
    context?: SetupCallbackContext,
  ): Promise<AntigravityTokenExchangeSuccess>
  loadAccounts(): Promise<AccountStorageV4 | null>
  readAuthority?: () => Promise<EnrollmentAuthority>
  getQuota(
    accounts: AccountMetadataV3[],
    options: { refresh: boolean; assertAdmission?: () => Promise<void> },
  ): Promise<AccountQuotaResult[]>
  /** Offline operations on the account store; see `AccountStoreOperations`. */
  accountStore: AccountStoreOperations
  setupIO?: SetupIO
}

/**
 * The offline account-store operations, each bound to the canonical
 * migration module. `migrate` and `rollback` run only after the operator
 * confirmed that every Antigravity process and timer has stopped; `init`
 * creates an empty store only where no account file exists.
 */
export interface AccountStoreOperations {
  /** The absolute path of the pre-store account file the store is derived from. */
  legacyPath(): string
  migrate(legacyPath: string): Promise<AccountMigrationOutcome>
  rollback(legacyPath: string): Promise<AccountMigrationOutcome>
  initialize(legacyPath: string): Promise<AccountMigrationOutcome>
  /** Reads the accounts list and quota show, without writing. */
  read(legacyPath: string): Promise<CliAccountsRead>
  /** Refuses a move before the CLI writes a heartbeat or asks for confirmation. */
  checkRelocation?(back: boolean): void | Promise<void>
  /**
   * Moves the account store between OpenCode's config folder and the
   * state-home folder, or back for a downgrade. Requires `--offline`, like
   * `migrate`.
   */
  relocate?(back: boolean): Promise<StoreMoveResult>
  /**
   * Writes the forwarding pointer a move leaves at the config anchor for a
   * store this version initializes at the state-home anchor.
   */
  leaveForward?(id: string, stateAnchor: string): Promise<void>
}

/**
 * Where `list` and `quota` read accounts from. Once the account store is
 * active the pre-store file is retired, so the store is the only source;
 * before migration (or after a rollback) the pre-store file still is.
 */
export type CliAccountsRead =
  | { kind: 'store'; accounts: AccountMetadataV3[]; reconnectReady: boolean }
  | { kind: 'legacy' }
  | { kind: 'uninitialized' }
  | { kind: 'unavailable'; reason: string }

const HELP = `Usage: antigravity-auth <command> [options]

Commands:
  setup [--yes] [--dry-run] [--claustrum|--no-claustrum] [--login] [--opencode=1|2|both]
  login [--project <id>] [--no-browser]
  list [--json]
  quota [--json] [--refresh]
  init
  migrate --offline [--yes]
  rollback --offline [--yes]
  store relocate [--back] --offline [--yes]

migrate moves the account file into the account store; rollback restores
it. Both require --offline: stop every OpenCode and Antigravity process
first. Without --yes you are asked to confirm.

store relocate moves the account store into the Antigravity state folder,
or, with --back, back into OpenCode's config folder. It needs the same
--offline confirmation. Going back replaces the old pre-move backup with
your current accounts.

Options:
  --help  Show help
`

type ParsedCommand =
  | { command: 'help' }
  | { command: 'setup'; args: string[] }
  | { command: 'login'; projectId?: string; noBrowser: boolean }
  | { command: 'list'; json: boolean }
  | { command: 'quota'; json: boolean; refresh: boolean }
  | { command: 'init' }
  | { command: 'migrate'; confirmed: boolean }
  | { command: 'rollback'; confirmed: boolean }
  | { command: 'store-relocate'; back: boolean; confirmed: boolean }

type ParseResult =
  | { ok: true; value: ParsedCommand }
  | { ok: false; error: string }

function parseArgs(argv: string[]): ParseResult {
  const [command, ...args] = argv
  if (command === '--help') {
    return args.length === 0
      ? { ok: true, value: { command: 'help' } }
      : { ok: false, error: `Unknown argument: ${args[0]}` }
  }
  if (!command) return { ok: false, error: 'Missing command' }
  if (command === 'setup') return { ok: true, value: { command, args } }

  if (command === 'login') {
    let projectId: string | undefined
    let noBrowser = false
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]
      if (arg === '--no-browser') {
        noBrowser = true
        continue
      }
      if (arg === '--project') {
        const value = args[index + 1]
        if (!value || value.startsWith('--')) {
          return { ok: false, error: 'Missing value for --project' }
        }
        projectId = value
        index += 1
        continue
      }
      return { ok: false, error: `Unknown option for login: ${arg}` }
    }
    return { ok: true, value: { command, projectId, noBrowser } }
  }

  if (command === 'list') {
    let json = false
    for (const arg of args) {
      if (arg === '--json') json = true
      else return { ok: false, error: `Unknown option for list: ${arg}` }
    }
    return { ok: true, value: { command, json } }
  }

  if (command === 'quota') {
    let json = false
    let refresh = false
    for (const arg of args) {
      if (arg === '--json') json = true
      else if (arg === '--refresh') refresh = true
      else return { ok: false, error: `Unknown option for quota: ${arg}` }
    }
    return { ok: true, value: { command, json, refresh } }
  }

  if (command === 'init') {
    if (args.length > 0)
      return { ok: false, error: `Unknown option for init: ${args[0]}` }
    return { ok: true, value: { command } }
  }

  if (command === 'store') {
    const [subcommand, ...rest] = args
    // `store --help` prints the same help as `--help`, and, like it, must
    // create nothing.
    if (subcommand === '--help' && rest.length === 0)
      return { ok: true, value: { command: 'help' } }
    if (subcommand !== 'relocate')
      return {
        ok: false,
        error: subcommand
          ? `Unknown command: store ${subcommand}`
          : 'Missing command for store: expected store relocate',
      }
    let offline = false
    let back = false
    let confirmed = false
    for (const arg of rest) {
      if (arg === '--offline') offline = true
      else if (arg === '--back') back = true
      else if (arg === '--yes') confirmed = true
      else if (arg === '--help') return { ok: true, value: { command: 'help' } }
      else
        return { ok: false, error: `Unknown option for store relocate: ${arg}` }
    }
    if (!offline) {
      return {
        ok: false,
        error:
          'store relocate runs only offline: stop every OpenCode and Antigravity process, then pass --offline',
      }
    }
    return { ok: true, value: { command: 'store-relocate', back, confirmed } }
  }

  if (command === 'migrate' || command === 'rollback') {
    let offline = false
    let confirmed = false
    for (const arg of args) {
      if (arg === '--offline') offline = true
      else if (arg === '--yes') confirmed = true
      else return { ok: false, error: `Unknown option for ${command}: ${arg}` }
    }
    if (!offline) {
      return {
        ok: false,
        error: `${command} runs only offline: stop every OpenCode and Antigravity process, then pass --offline`,
      }
    }
    return { ok: true, value: { command, confirmed } }
  }

  return { ok: false, error: `Unknown command: ${command}` }
}

function describeOutcome(
  operation: string,
  outcome: AccountMigrationOutcome,
): { code: number; text: string } {
  if (outcome.status === 'pending') {
    return {
      code: 1,
      text: `${operation} did not finish (${outcome.reason}); another process holds the account store. Stop it and run the command again.\n`,
    }
  }
  const receipt = outcome.receipt
  const lines = [
    `${operation} completed: generation ${receipt.id} is ${receipt.status}.`,
    `Account store: ${receipt.storeDir}`,
    ...(receipt.restartRequired
      ? ['Restart OpenCode before using Antigravity accounts.']
      : []),
  ]
  return { code: 0, text: `${lines.join('\n')}\n` }
}

/** The store's position this process settled, for messages and the forward. */
function localStore() {
  const location = runtimeLayoutLocation()
  const configAnchor = legacyAccountFile(location.configDir)
  const forward = readForwardedAccountStore(configAnchor)
  return {
    source: forward?.legacyPath ?? configAnchor,
    configAnchor,
    stateAnchor: stateHomeAccountFile(location),
  }
}

function storeMoveInput(back: boolean): StoreMoveInput {
  // The on-disk forward tells us where the store is, not which way to move it.
  const { source, configAnchor, stateAnchor } = localStore()
  const inConfig = samePath(source, configAnchor)
  const inState = samePath(source, stateAnchor)
  if (!inConfig && !inState)
    throw new Error(
      'The forwarding pointer names a different state folder. Restore the state-folder setting used for the move before retrying.',
    )
  if (back && inConfig)
    throw new Error(
      'The account store is already in the config folder. Nothing was moved.',
    )
  if (!back && inState)
    return {
      source: configAnchor,
      target: stateAnchor,
      back: false,
      resumePublishedForward: true,
    }
  return { source, target: back ? configAnchor : stateAnchor, back }
}

/**
 * If `init` created a store at the state-home anchor, leave the forwarding
 * pointer at the config anchor, so a version without the store move refuses
 * there instead of creating a second store.
 */
async function leaveForwardFor(
  deps: CliDependencies,
  store: { source: string; stateAnchor: string },
  outcome: AccountMigrationOutcome,
): Promise<void> {
  if (outcome.status !== 'completed') return
  if (samePath(store.source, store.stateAnchor))
    await deps.accountStore.leaveForward?.(
      outcome.receipt.id,
      store.stateAnchor,
    )
}

/** What `store relocate` prints for the outcome of one offline move. */
function describeStoreMove(
  operation: 'forward' | 'reverse',
  moved: StoreMoveResult,
): { code: number; text: string } {
  const what = operation === 'reverse' ? 'Reverse relocation' : 'Relocation'
  if (moved.status === 'pending')
    return {
      code: 1,
      text: `${what} did not finish (${moved.reason}); another process holds the account store. Stop it and run the command again.\n`,
    }
  if (moved.status === 'cancelled')
    return {
      code: 1,
      text: `${what} was cancelled: another process changed the account store while it was being copied. Run the command again.\n`,
    }
  return {
    code: 0,
    text: `${what} completed: generation ${moved.id} is active.\nRestart OpenCode before using Antigravity accounts.\n`,
  }
}

function accountStatus(account: AccountMetadataV3): string {
  if (account.enabled === false) return 'disabled'
  if (account.accountIneligible) return 'ineligible'
  if (account.verificationRequired) return 'verification-required'
  return 'active'
}

function accountSummary(storage: AccountStorageV4 | null) {
  return {
    accounts: (storage?.accounts ?? []).map((account, index) => ({
      index: index + 1,
      email: account.email ?? `Account ${index + 1}`,
      status: accountStatus(account),
    })),
  }
}

function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => row[column]?.length ?? 0)),
  )
  const formatRow = (row: string[]) =>
    row
      .map((value, column) =>
        column === row.length - 1
          ? value
          : value.padEnd((widths[column] ?? value.length) + 2),
      )
      .join('')
  return `${[formatRow(headers), ...rows.map(formatRow)].join('\n')}\n`
}

function quotaSummary(results: AccountQuotaResult[]) {
  return {
    accounts: results.map((result) => ({
      index: result.index + 1,
      email: result.email ?? `Account ${result.index + 1}`,
      status: result.status,
      ...(result.error ? { error: result.error } : {}),
      groups: Object.entries(result.quota?.groups ?? {}).map(
        ([name, group]) => ({
          name,
          ...(typeof group.remainingFraction === 'number'
            ? { remainingPercent: group.remainingFraction * 100 }
            : {}),
          ...(group.resetTime ? { resetTime: group.resetTime } : {}),
        }),
      ),
    })),
  }
}

function formatQuotaTable(results: AccountQuotaResult[]): string {
  const rows: string[][] = []
  for (const account of quotaSummary(results).accounts) {
    if (account.groups.length === 0) {
      rows.push([account.email, account.status, '-', '-', account.error ?? '-'])
      continue
    }
    for (const group of account.groups) {
      rows.push([
        account.email,
        account.status,
        group.name,
        group.remainingPercent === undefined
          ? '-'
          : `${group.remainingPercent}%`,
        group.resetTime ?? '-',
      ])
    }
  }
  return formatTable(['ACCOUNT', 'STATUS', 'GROUP', 'REMAINING', 'RESET'], rows)
}

/**
 * Extra `stage`/`code` fields a failed `store relocate` carries, if any. The
 * Windows relocation proof reads them from the CLI's stderr next to the
 * message: an owner write that fails the same way on every attempt and a
 * genuinely lost lock race fail the same move, and only stage and code tell
 * them apart. Other commands keep their exact output.
 */
function storeRelocateFailureDetail(
  parsed: ParseResult,
  error: unknown,
): string {
  if (
    !parsed.ok ||
    parsed.value.command !== 'store-relocate' ||
    !(error instanceof Error)
  )
    return ''
  const stage = (error as { stage?: unknown }).stage
  const code = (error as { code?: unknown }).code
  const fields = [
    ...(typeof stage === 'string' && stage ? [`stage: ${stage}`] : []),
    ...(typeof code === 'string' && code ? [`code: ${code}`] : []),
  ]
  return fields.length ? ` (${fields.join(', ')})` : ''
}

export async function runCli(
  argv: string[],
  deps: CliDependencies,
): Promise<number> {
  const parsed = parseArgs(argv)
  if (!parsed.ok) {
    deps.stderr.write(`${parsed.error}\n`)
    return 2
  }

  if (parsed.value.command === 'help') {
    deps.stdout.write(HELP)
    return 0
  }

  try {
    const assertLocalAccounts = async () => {
      const authority = await (deps.readAuthority ?? readOpenCodeAuthority)()
      if (authority === 'local') return
      const source =
        authority === 'vault'
          ? "Accounts are served by the vault, not this computer's local sign-ins."
          : authority === 'host'
            ? "Accounts are served by Thalamus, not this computer's local sign-ins."
            : "Account authority could not be read, so this computer's local sign-ins were not used."
      throw new Error(
        `${source} Use the /antigravity menu in OpenCode to see them and their quota.`,
      )
    }
    if (parsed.value.command === 'list' || parsed.value.command === 'quota')
      await assertLocalAccounts()

    if (parsed.value.command === 'store-relocate')
      await deps.accountStore.checkRelocation?.(parsed.value.back)

    // Setup itself moves the vault folder to its current location and writes
    // this process's running-version record, and only on a real run that
    // passed its checks. `list` and `quota` read the vault layout as it is and
    // move nothing.
    if (parsed.value.command !== 'setup') {
      // Login reads a vault file, so it settles the vault folder. The store
      // commands move the store themselves and settle nothing: their anchor
      // comes only from what is on disk (`localStore`), so `store relocate`
      // can also run `--back` and finish a move a crashed start left behind.
      if (parsed.value.command === 'login') await deps.prepareVaultFolder?.()
      await deps.processHeartbeat?.()
    }
    if (parsed.value.command === 'setup') {
      await runPluginSetup(
        parsed.value.args,
        deps,
        () => runCli(['migrate', '--offline', '--yes'], deps),
        deps.setupIO,
      )
      return 0
    }
    if (parsed.value.command === 'init') {
      const legacyPath = deps.accountStore.legacyPath()
      const outcome = await deps.accountStore.initialize(legacyPath)
      await leaveForwardFor(deps, localStore(), outcome)
      const result = describeOutcome('Initialization', outcome)
      ;(result.code === 0 ? deps.stdout : deps.stderr).write(result.text)
      return result.code
    }

    if (parsed.value.command === 'store-relocate') {
      if (!deps.accountStore.relocate)
        throw new Error('store relocate is not available here')
      const operation = parsed.value.back ? 'reverse' : 'forward'
      if (!parsed.value.confirmed) {
        const answer = await deps.prompt(
          `Move the Antigravity account store ${parsed.value.back ? "back into OpenCode's config folder" : 'into the Antigravity state folder'}${parsed.value.back ? ' (this replaces the old pre-move backup with your current accounts)' : ''}? Every OpenCode and Antigravity process must be stopped. Type "yes" to continue: `,
        )
        if (answer.trim().toLowerCase() !== 'yes') {
          deps.stderr.write(
            `store relocate (${operation}) cancelled; nothing was changed.\n`,
          )
          return 1
        }
      }
      const moved = await deps.accountStore.relocate(parsed.value.back)
      const result = describeStoreMove(operation, moved)
      ;(result.code === 0 ? deps.stdout : deps.stderr).write(result.text)
      return result.code
    }

    if (
      parsed.value.command === 'migrate' ||
      parsed.value.command === 'rollback'
    ) {
      const operation = parsed.value.command
      if (!parsed.value.confirmed) {
        const answer = await deps.prompt(
          `${operation === 'migrate' ? 'Migrate' : 'Roll back'} the Antigravity account store? Every OpenCode and Antigravity process must be stopped. Type "yes" to continue: `,
        )
        if (answer.trim().toLowerCase() !== 'yes') {
          deps.stderr.write(`${operation} cancelled; nothing was changed.\n`)
          return 1
        }
      }
      const legacyPath = deps.accountStore.legacyPath()
      const outcome =
        operation === 'migrate'
          ? await deps.accountStore.migrate(legacyPath)
          : await deps.accountStore.rollback(legacyPath)
      const result = describeOutcome(
        operation === 'migrate' ? 'Migration' : 'Rollback',
        outcome,
      )
      ;(result.code === 0 ? deps.stdout : deps.stderr).write(result.text)
      return result.code
    }

    if (parsed.value.command === 'login') {
      const result = await deps.performLogin(
        {
          projectId: parsed.value.projectId,
          noBrowser: parsed.value.noBrowser,
          isHeadless: deps.isHeadless?.() ?? false,
          refreshAccountIndex: undefined,
          accounts: [],
          startFresh: true,
        },
        deps.openBrowser,
      )
      deps.stdout.write(
        `Authenticated ${result.email ?? 'Antigravity account'}\n`,
      )
      return 0
    }

    const source = await deps.accountStore.read(deps.accountStore.legacyPath())
    if (source.kind === 'unavailable') {
      deps.stderr.write(`Accounts are unavailable: ${source.reason}\n`)
      return 1
    }
    const storage: AccountStorageV4 | null =
      source.kind === 'legacy'
        ? await deps.loadAccounts()
        : source.kind === 'store'
          ? { version: 4, accounts: source.accounts, activeIndex: 0 }
          : null
    if (parsed.value.command === 'list') {
      const summary = accountSummary(storage)
      deps.stdout.write(
        parsed.value.json
          ? `${JSON.stringify(summary)}\n`
          : formatTable(
              ['INDEX', 'EMAIL', 'STATUS'],
              summary.accounts.map((account) => [
                String(account.index),
                account.email,
                account.status,
              ]),
            ),
      )
      return 0
    }

    const results = await deps.getQuota(storage?.accounts ?? [], {
      refresh: parsed.value.refresh,
      ...(parsed.value.refresh ? { assertAdmission: assertLocalAccounts } : {}),
    })
    deps.stdout.write(
      parsed.value.json
        ? `${JSON.stringify(quotaSummary(results))}\n`
        : formatQuotaTable(results),
    )
    return 0
  } catch (error) {
    deps.stderr.write(
      `${error instanceof Error ? error.message : String(error)}${storeRelocateFailureDetail(parsed, error)}\n`,
    )
    return 1
  }
}

const execFileAsync = promisify(execFile)

/**
 * Run one CLI command as this process's whole run. Commands settle the vault
 * folder (when they read it) and put the heartbeat on disk through
 * `prepareVaultFolder` and `processHeartbeat` only once they are about to use
 * the plugin's data:
 * never for help, a rejected command line, a setup preview or a setup that
 * refuses before its first change, which must leave the disk untouched. The
 * heartbeat is removed when the command finishes, because the process exits
 * right after.
 */
export async function runCliProcess(
  argv: string[],
  deps: CliDependencies,
): Promise<number> {
  const logger = createLogger('process-heartbeat')
  try {
    return await runCli(argv, {
      ...deps,
      prepareVaultFolder:
        deps.prepareVaultFolder ??
        (async (options) => {
          const folder = await prepareVaultFolder({
            accountFile: resolve(accountFileForVault()),
            ...options,
          })
          if (folder.refusal) throw folder.refusal
        }),
      processHeartbeat:
        deps.processHeartbeat ?? (() => holdCliProcessHeartbeat(logger)),
    })
  } finally {
    await removeProcessHeartbeat(logger)
  }
}

async function openBrowserDefault(url: string): Promise<void> {
  if (process.platform === 'win32') {
    await execFileAsync('cmd', ['/c', 'start', '', url])
    return
  }
  await execFileAsync(process.platform === 'darwin' ? 'open' : 'xdg-open', [
    url,
  ])
}

export function createDefaultCliDependencies(): CliDependencies {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    prompt: async (message) => {
      const readline = createInterface({
        input: process.stdin,
        output: process.stdout,
      })
      try {
        return (await readline.question(message)).trim()
      } finally {
        readline.close()
      }
    },
    openBrowser: openBrowserDefault,
    isHeadless: () =>
      Boolean(
        process.env.SSH_CONNECTION ||
          process.env.SSH_CLIENT ||
          process.env.SSH_TTY ||
          process.env.OPENCODE_HEADLESS,
      ),
    performLogin: async (request, openBrowser, host, context) => {
      if (host === 'pi' && !context)
        throw new Error(
          'Pi setup requires its detected native agent directory.',
        )
      if (host !== 'pi')
        await assertLocalOpenCodeLogin(
          resolve(accountFileForVault()),
          context?.opencodeGeneration,
        )
      const repository =
        host === 'pi'
          ? undefined
          : await prepareCliLoginStore(
              resolve(getStoragePath()),
              context?.opencodeGeneration,
            )
      try {
        return await performOAuthLogin(request, {
          authorize: authorizeAntigravity,
          exchange: exchangeAntigravity,
          startListener: startOAuthListener,
          openBrowser,
          upsert: async (result) => {
            if (host === 'pi') {
              await persistPiSetupLogin(result, context!)
              return
            }
            if (host === 'opencode') await assertSetupHostsStopped()
            await assertLocalOpenCodeLogin(
              resolve(accountFileForVault()),
              context?.opencodeGeneration,
            )
            await persistCliStoreLogin(
              repository!,
              result,
              request.startFresh && request.accounts.length === 0,
            )
          },
        })
      } finally {
        await repository?.dispose()
      }
    },
    loadAccounts,
    getQuota: (accounts, options) =>
      checkAccountsQuotaStandalone(accounts, options),
    accountStore: createDefaultAccountStoreOperations(),
  }
}

async function prepareCliLoginStore(
  legacyPath: string,
  generation?: SetupCallbackContext['opencodeGeneration'],
): Promise<AccountRepository> {
  await assertLocalOpenCodeLogin(resolve(accountFileForVault()), generation)
  const modules = await loadCommonAuthStoreModules()
  const options = {
    legacyPath,
    modules,
    createRepository: createAccountRepositoryFactory(modules),
    exchange: async ({ refreshToken }: { refreshToken: string }) => {
      const result = await refreshAntigravityToken(refreshToken)
      return {
        accessToken: result.access,
        refreshToken: result.refresh,
        expiresAt: result.expires,
      }
    },
  }
  let opened = await openAccountStore(options)
  if (opened.status === 'initialization-required') {
    const outcome = await initializeFreshAccountStoreFor(modules, {
      legacyPath,
    })
    if (outcome.status !== 'completed')
      throw new Error(describeOutcome('Initialization', outcome).text.trim())
    opened = await openAccountStore(options)
  }
  if (opened.status !== 'ready')
    throw new Error(
      opened.status === 'initialization-required'
        ? 'The account store changed while it was initialized; try again.'
        : opened.message,
    )
  return opened.repository
}

async function persistCliStoreLogin(
  repository: AccountRepository,
  result: AntigravityTokenExchangeSuccess,
  replaceAll: boolean,
): Promise<void> {
  if (replaceAll) {
    const receipt = await replacePoolLogins(repository, [result])
    if (receipt.outcome !== 'completed')
      throw new Error(
        'Account pool replacement is pending; finish it before using the accounts.',
      )
    return
  }
  const [login] = await commitLogins(repository, [result])
  if (login?.status === 'refused')
    throw new Error(
      `Login refused: ${login.message} Use re-authentication for an existing account.`,
    )
  if (login?.status !== 'committed')
    throw new Error(
      'Login returned no usable refresh token; no account was saved.',
    )
}

function present<T>(value: T | null | undefined): T | undefined {
  return value === null ? undefined : value
}

/**
 * One store row in the account shape `list` and `quota` print. Only display
 * fields and what a quota check needs; nothing is written back.
 */
export function cliAccountOf(row: AccountRow): AccountMetadataV3 {
  const metadata =
    row.metadata.status === 'present' ? row.metadata.metadata : undefined
  const groups =
    row.quota.status === 'present' ? row.quota.quota.cachedQuota : undefined
  const cachedQuota: NonNullable<AccountMetadataV3['cachedQuota']> = {}
  for (const [name, group] of Object.entries(groups ?? {})) {
    cachedQuota[name] = {
      modelCount: group.modelCount,
      ...(typeof group.remainingFraction === 'number'
        ? { remainingFraction: group.remainingFraction }
        : {}),
      ...(typeof group.resetTime === 'string'
        ? { resetTime: group.resetTime }
        : {}),
    }
  }
  const email = present(metadata?.email)
  const projectId = present(metadata?.projectId)
  const managedProjectId = present(metadata?.managedProjectId)
  return {
    refreshToken: row.credential?.refreshToken ?? '',
    addedAt: metadata?.addedAt ?? row.storeAddedAt ?? 0,
    lastUsed: metadata?.lastUsed ?? 0,
    enabled: row.enabled,
    ...(email !== undefined ? { email } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(managedProjectId !== undefined ? { managedProjectId } : {}),
    ...(metadata?.verificationRequired === true
      ? { verificationRequired: true }
      : {}),
    ...(metadata?.accountIneligible === true
      ? { accountIneligible: true }
      : {}),
    ...(Object.keys(cachedQuota).length > 0 ? { cachedQuota } : {}),
  }
}

/**
 * Reads the bound account store's rows; the repository is closed after.
 * Binding opens a completed generation; a store whose own clear or replace
 * work is still pending reads as not ready, which is reported, not shown.
 */
async function readAccountStore(legacyPath: string): Promise<CliAccountsRead> {
  const modules = await loadCommonAuthStoreModules()
  const admission = await readAccountStoreBinding(legacyPath, modules, Date.now)
  switch (admission.status) {
    case 'initialization-required':
      return { kind: 'uninitialized' }
    case 'inactive':
      return { kind: 'legacy' }
    case 'pending':
      return admission.operation === undefined
        ? { kind: 'legacy' }
        : {
            kind: 'unavailable',
            reason: `an account-store ${admission.operation} is unfinished; run \`antigravity-auth ${admission.operation} --offline\` again`,
          }
    case 'error':
      return { kind: 'unavailable', reason: admission.reason }
    case 'bound':
      break
  }
  const generationId = admission.receipt.id
  const repository = createAccountRepositoryFactory(modules)({
    paths: admission.paths,
    now: Date.now,
    exchange: async ({ refreshToken }) => {
      const result = await refreshAntigravityToken(refreshToken)
      return {
        accessToken: result.access,
        refreshToken: result.refresh,
        expiresAt: result.expires,
      }
    },
  })
  try {
    const servingBefore = await readAccountStoreAdmission(
      legacyPath,
      modules,
      Date.now,
      generationId,
    )
    const read = await repository.read()
    if (read.status !== 'ready') {
      return {
        kind: 'unavailable',
        reason: `the account store is ${read.status}`,
      }
    }
    const servingAfter =
      servingBefore.status === 'active'
        ? await readAccountStoreAdmission(
            legacyPath,
            modules,
            Date.now,
            generationId,
          )
        : servingBefore
    const reconnectReady =
      servingBefore.status === 'active' &&
      servingAfter.status === 'active' &&
      read.rows.some(
        (row) =>
          row.enabled &&
          row.usable &&
          row.credential !== undefined &&
          !row.torn &&
          !row.unbound &&
          row.invalid === undefined &&
          row.metadata.status === 'present' &&
          row.metadata.metadata.verificationRequired !== true &&
          row.metadata.metadata.accountIneligible !== true,
      )
    return {
      kind: 'store',
      accounts: read.rows.map(cliAccountOf),
      reconnectReady,
    }
  } finally {
    await repository.dispose()
  }
}

/**
 * The account-store operations over the embedded common-auth `./store` and
 * `./fs` modules. The operator's `--offline` flag and confirmation are what
 * `processesStopped` records; the migration module itself verifies the
 * pointer, journal and retired-writer state before it writes.
 */
export function createDefaultAccountStoreOperations(): AccountStoreOperations {
  const offline = { processesStopped: true } as const
  return {
    legacyPath: () =>
      resolve(
        decidedAccountStoreAnchor(runtimeLayoutLocation())
          ? getStoragePath()
          : discoveredAccountFile(),
      ),
    migrate: async (legacyPath) =>
      createAccountMigrationFactory(await loadCommonAuthStoreModules())({
        legacyPath,
        offline,
        now: Date.now,
      }),
    rollback: async (legacyPath) =>
      createAccountRollbackFactory(await loadCommonAuthStoreModules())({
        legacyPath,
        offline,
        now: Date.now,
      }),
    initialize: async (legacyPath) =>
      initializeFreshAccountStore(await loadCommonAuthStoreModules(), {
        legacyPath,
        now: Date.now,
      }),
    read: readAccountStore,
    checkRelocation: async (back) => {
      const move = storeMoveInput(back)
      if (move.resumePublishedForward)
        await assertPublishedForwardResumable(
          await loadCommonAuthStoreModules(),
          {
            legacyPath: move.source,
            targetPath: move.target,
            now: Date.now,
          },
        )
    },
    // The pointer may have changed while the operator was confirming the move.
    relocate: async (back) => runStoreMove(storeMoveInput(back)),
    leaveForward: (id, stateAnchor) =>
      writeStateHomeStoreForward(id, stateAnchor),
  }
}

/** Whether two paths name the same file, on a case-insensitive volume too. */
function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right)
}

function isCliEntry(): boolean {
  if (import.meta.main !== undefined) return import.meta.main
  // Node 20 has no import.meta.main; npx also invokes the CLI through a symlink.
  try {
    return (
      !!process.argv[1] &&
      realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
    )
  } catch {
    return false
  }
}

if (isCliEntry()) {
  process.exitCode = await runCliProcess(
    process.argv.slice(2),
    createDefaultCliDependencies(),
  )
}

export { performOAuthLogin }
