import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  decodeProviderState,
  decodeQuotaState,
  decodeRoutingSettings,
  encodeProviderState,
  encodeQuotaState,
  encodeRoutingSettings,
} from './account-repository-codecs.ts'
import type {
  AccountStorePaths,
  JsonObject,
  RoutingSettings,
  RowRef,
} from './account-repository-types.ts'
import {
  legacyAccountsLock,
  MANAGEMENT_LOCK_NAME,
  MANAGEMENT_SETTINGS_KEY,
  ROUTING_SETTINGS_KEY,
} from './account-repository-types.ts'
import {
  ACCOUNT_MIGRATION_PHASES,
  ACCOUNT_STORE_GENERATION_SETTINGS_KEY,
  AccountMigrationError,
  type AccountMigrationJournal,
  type AccountMigrationModules,
  type AccountMigrationOptions,
  type AccountMigrationOutcome,
  type AccountMigrationPhase,
  type AccountMigrationReceipt,
  type AccountStoreAdmissionModules,
  AccountStoreBusyError,
  type AccountStorePointer,
  accountMigrationDurability,
  accountStorePointerPath,
  allocateGeneration,
  assertPublishedAccountStoreGeneration,
  assertSourceAbsent,
  assertSourceForwarded,
  canonical,
  captureJson,
  cleanupPointerStage,
  currentSuccessor,
  decodeAccountMigrationJournal,
  decodeAccountStoreGeneration,
  digest,
  errno,
  exact,
  exclusiveBytes,
  exists,
  exportLegacyAccountStorage,
  finishPointerPublication,
  forwardTarget,
  generationJson,
  generationPaths,
  healthyRow,
  journalJson,
  jsonBytes,
  type LegacyAccountManifest,
  legacyRouting,
  list,
  type MigrationLease,
  type MigrationPhaseOptions,
  type MigrationPoolRow,
  type MigrationPoolStore,
  type MigrationRollback,
  management,
  manifestJson,
  object,
  openAdmissionStore,
  openMigrationStore,
  parseAccount,
  parseLegacyAccountStorage,
  pathGenerationId,
  pendingLockFailure,
  privateMode,
  publishGenerationPointer,
  readJournal,
  readPointer,
  readPointerRecord,
  receipt,
  resolveAccountStorePaths,
  resolvePublishedAccountStorePaths,
  rowRef,
  rowsOf,
  sameFilesystemPath,
  saveJournal,
  secureRead,
  settingsOf,
  syncDirectory,
  syncFile,
  synchronizedSnapshot,
  trustedCurrentGeneration,
  verifyCopies,
  withParentTopology,
  writeObserver,
} from './account-store-journal.ts'
import { restoredRelocationAnchor } from './account-store-relocation.ts'

export {
  ACCOUNT_MIGRATION_MANAGEMENT_STEPS,
  ACCOUNT_MIGRATION_PHASES,
  ACCOUNT_STORE_GENERATION_SETTINGS_KEY,
  AccountMigrationError,
  type AccountMigrationJournal,
  type AccountMigrationModules,
  type AccountMigrationOptions,
  type AccountMigrationOutcome,
  type AccountMigrationPhase,
  type AccountMigrationReceipt,
  type AccountMigrationSourceKind,
  type AccountStoreAdmissionModules,
  AccountStoreBusyError,
  type AccountStoreForward,
  type AccountStoreGeneration,
  type AccountStorePointer,
  accountMigrationDurability,
  accountStorePointerPath,
  assertPublishedAccountStoreGeneration,
  decodeAccountMigrationJournal,
  decodeAccountStoreGeneration,
  decodeAccountStorePointer,
  decodeAccountStorePointerRecord,
  decodeRelocationSnapshot,
  exportLegacyAccountStorage,
  type LegacyAccountManifest,
  type LegacyMigrationManifest,
  type MigrationLease,
  type MigrationPoolRow,
  type MigrationPoolStore,
  type MigrationPublicWriteStep,
  type MigrationRelocation,
  type MigrationRelocationSource,
  type MigrationRollback,
  type MigrationVerification,
  parseLegacyAccountStorage,
  type RelocationSnapshot,
  resolveAccountStorePaths,
  resolvePublishedAccountStorePaths,
} from './account-store-journal.ts'
export {
  type AccountRelocationOptions,
  type AccountRelocationOutcome,
  assertPublishedForwardResumable,
  createAccountRelocationFactory,
} from './account-store-relocation.ts'

/** Where the account store for a pool-file anchor lives. */
export interface AccountStoreAnchor {
  /** The anchor whose schema-1 pointer publishes the store, or the caller's anchor when it holds no forward. */
  legacyPath: string
  /** The caller's anchor, when its forwarding pointer led to `legacyPath`. */
  forwardedFrom?: string
}
export interface AccountStoreAnchorOptions {
  /**
   * Other places a pointer could exist for the same user (on Windows, the
   * `%APPDATA%\opencode` folder beside the config folder). They are only
   * checked, never chosen: picking the anchor is the caller's path
   * resolution (`getStoragePath`). A pointer at the caller's anchor and at an
   * alternative refuses, naming both.
   */
  alternatives?: readonly string[]
  /** When set, a forward must lead exactly here; otherwise the resolver refuses, naming both. */
  relocatedAnchor?: string
}
/**
 * Resolves the caller's anchor to the one that holds the store: follows a
 * schema-2 forward one step to the anchor it names, after checking that
 * anchor still publishes the forwarded generation. Reads only; it writes
 * nothing at either anchor.
 */
export async function resolveAccountStoreAnchor(
  legacyPath: string,
  options: AccountStoreAnchorOptions = {},
): Promise<AccountStoreAnchor> {
  resolveAccountStorePaths(legacyPath)
  const pointer = accountStorePointerPath(legacyPath)
  for (const alternative of options.alternatives ?? []) {
    if (sameFilesystemPath(alternative, legacyPath)) continue
    const other = accountStorePointerPath(alternative)
    if ((await exists(pointer)) && (await exists(other)))
      throw new AccountMigrationError(
        `account store pointers exist at both ${pointer} and ${other}; refusing to choose between them`,
      )
  }
  const record = await readPointerRecord(legacyPath)
  if (record?.schemaVersion !== 2)
    return {
      legacyPath:
        (await restoredRelocationAnchor(legacyPath, record)) ?? legacyPath,
    }
  const named = record.relocatedTo.legacyPath
  if (
    options.relocatedAnchor !== undefined &&
    !sameFilesystemPath(options.relocatedAnchor, named)
  )
    throw new AccountMigrationError(
      `the forwarding pointer ${pointer} names ${named}, but this process keeps the account store at ${options.relocatedAnchor}`,
    )
  return {
    legacyPath: await forwardTarget(legacyPath, record),
    forwardedFrom: legacyPath,
  }
}
function expectedRouting(
  journal: AccountMigrationJournal,
  rows: readonly MigrationPoolRow[],
): RoutingSettings {
  const routing = { ...journal.manifest.routing }
  const active = rows[journal.manifest.effectiveActiveIndex]
  if (active !== undefined) routing.activeRow = rowRef(active)
  const family = journal.manifest.routing.activeIndexByFamily
  const refs: NonNullable<RoutingSettings['activeRowByFamily']> = {}
  for (const name of ['claude', 'gemini'] as const) {
    const cursor = family?.[name] ?? journal.manifest.effectiveActiveIndex
    const row = rows.length ? rows[cursor % rows.length] : undefined
    if (row !== undefined) refs[name] = rowRef(row)
  }
  if (Object.keys(refs).length) routing.activeRowByFamily = refs
  return routing
}
function assertImportedRow(
  row: MigrationPoolRow,
  manifest: LegacyAccountManifest,
  id: string,
): void {
  healthyRow(row)
  if (
    row.id !== id ||
    row.identity !== undefined ||
    rowRef(row).credentialEpoch !== 1 ||
    row.credential?.type !== 'oauth' ||
    row.credential.refresh !== manifest.refreshToken ||
    row.credential.access !== undefined ||
    row.credential.expires !== undefined ||
    row.enabled !== (manifest.metadata.enabled !== false)
  )
    throw new AccountMigrationError(
      'successor credential, lineage, identity or enabled flag differs from manifest',
    )
  const metadata = decodeProviderState(row.providerState)
  if (
    !isDeepStrictEqual(
      encodeProviderState(metadata),
      encodeProviderState({ schemaVersion: 1, metadata: manifest.metadata }),
    ) ||
    !isDeepStrictEqual(
      row.quota,
      manifest.quota === undefined
        ? undefined
        : encodeQuotaState(manifest.quota),
    )
  )
    throw new AccountMigrationError(
      'successor full metadata, quota or presence differs from manifest',
    )
}
async function verifyImported(
  store: MigrationPoolStore,
  journal: AccountMigrationJournal,
): Promise<void> {
  await assertStateOwnership(
    generationPaths(journal.legacyPath, journal.id),
    journal,
    true,
  )
  const rows = await rowsOf(store)
  if (rows.length !== journal.mapping.length)
    throw new AccountMigrationError(
      'successor roster length differs from manifest',
    )
  rows.forEach((row, index) => {
    const mapped = journal.mapping[index]
    const manifest = journal.manifest.accounts[index]
    if (!mapped || !manifest)
      throw new AccountMigrationError(
        'successor manifest mapping is incomplete',
      )
    assertImportedRow(row, manifest, mapped.id)
  })
  const settings = await settingsOf(store)
  if (
    !isDeepStrictEqual(
      decodeAccountStoreGeneration(
        settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY],
      ),
      generationJson(journal),
    )
  )
    throw new AccountMigrationError('successor generation differs from journal')
  if (
    !isDeepStrictEqual(
      settings[ROUTING_SETTINGS_KEY],
      encodeRoutingSettings(expectedRouting(journal, rows)),
    )
  )
    throw new AccountMigrationError(
      'successor order or cursor presence differs from manifest',
    )
}
async function assertStateOwnership(
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
  complete: boolean,
): Promise<void> {
  if (complete) {
    const config = object(
      jsonBytes(await secureRead(paths.configPath)),
      'successor config',
    )
    const pool = object(config.commonAuthPool, 'successor pool')
    const entries = object(pool.rows, 'successor entries')
    if (
      Object.keys(entries).length !== journal.mapping.length ||
      Object.keys(entries).some(
        (id) => !journal.mapping.some((row) => row.id === id),
      )
    )
      throw new AccountMigrationError(
        'native entry presence differs from manifest',
      )
    const retired =
      pool.retiredEpochs === undefined
        ? {}
        : object(pool.retiredEpochs, 'retired epochs')
    journal.mapping.forEach((mapped, index) => {
      const entry = object(entries[mapped.id], 'successor entry')
      const quota = journal.manifest.accounts[index]?.quota
      if (
        entry.credentialEpoch !== 1 ||
        Object.hasOwn(retired, mapped.id) ||
        Object.hasOwn(entry, 'quota') !== (quota !== undefined) ||
        (quota !== undefined &&
          !isDeepStrictEqual(entry.quota, encodeQuotaState(quota)))
      )
        throw new AccountMigrationError(
          'native epoch or full quota presence differs from manifest',
        )
    })
  }
  if (!(await exists(paths.statePath))) {
    if (complete && journal.mapping.length)
      throw new AccountMigrationError('successor state is missing')
    return
  }
  const state = object(
    jsonBytes(await secureRead(paths.statePath)),
    'successor state',
  )
  const accounts =
    state.accounts === undefined
      ? {}
      : object(state.accounts, 'successor state accounts')
  const ids = Object.keys(accounts)
  if (
    ids.some((id) => !journal.mapping.some((row) => row.id === id)) ||
    (complete && ids.length !== journal.mapping.length)
  )
    throw new AccountMigrationError(
      'successor state contains unrelated or missing credentials',
    )
}
export type AccountStoreAdmission =
  | {
      status: 'active'
      receipt: AccountMigrationReceipt
      paths: AccountStorePaths
    }
  | {
      status: 'pending'
      phase?: AccountMigrationPhase
      operation?: 'migrate' | 'rollback'
    }
  | { status: 'inactive'; id: string }
  | { status: 'initialization-required' }
  | { status: 'busy'; retryable: true }
  | { status: 'error'; reason: string }

export type AccountStoreBinding =
  | Exclude<AccountStoreAdmission, { status: 'active' | 'busy' }>
  | {
      status: 'bound'
      receipt: AccountMigrationReceipt
      paths: AccountStorePaths
    }
/** A bound result establishes completed-generation ownership for repository recovery, not readiness to select or route credentials. */
export async function readAccountStoreBinding(
  legacyPath: string,
  modules: AccountStoreAdmissionModules,
  now: () => number,
  expectedGeneration?: string,
): Promise<AccountStoreBinding> {
  try {
    // A forward at this anchor leads one step to the anchor the store moved
    // to; the bound paths are then the moved generation's own.
    const record = await readPointerRecord(legacyPath)
    const restored = await restoredRelocationAnchor(legacyPath, record)
    if (restored !== undefined)
      return await bindPublishedGeneration(
        restored,
        modules,
        now,
        expectedGeneration,
      )
    if (record?.schemaVersion === 2) {
      if (await exists(legacyPath))
        throw new AccountMigrationError(
          `a pool file reappeared at ${legacyPath} after the account store moved to ${record.relocatedTo.legacyPath}`,
        )
      return await bindPublishedGeneration(
        await forwardTarget(legacyPath, record),
        modules,
        now,
        expectedGeneration,
        legacyPath,
      )
    }
    return await bindPublishedGeneration(
      legacyPath,
      modules,
      now,
      expectedGeneration,
    )
  } catch (error) {
    return {
      status: 'error',
      reason:
        error instanceof AccountMigrationError
          ? error.reason
          : 'journal, backup or generation binding validation failed',
    }
  }
}
async function bindPublishedGeneration(
  legacyPath: string,
  modules: AccountStoreAdmissionModules,
  now: () => number,
  expectedGeneration: string | undefined,
  forwardedFrom?: string,
): Promise<AccountStoreBinding> {
  const paths = await resolvePublishedAccountStorePaths(legacyPath)
  if (!paths) {
    if (forwardedFrom !== undefined)
      throw new AccountMigrationError(
        'forwarded anchor publishes no generation',
      )
    return (await exists(legacyPath))
      ? { status: 'pending' }
      : { status: 'initialization-required' }
  }
  const journal = await readJournal(paths)
  if (!journal)
    throw new AccountMigrationError('published binding journal missing')
  if (expectedGeneration !== undefined && journal.id !== expectedGeneration)
    throw new AccountMigrationError(
      'bound repository generation differs from pointer',
    )
  if (forwardedFrom !== undefined && journal.sourceKind !== 'generation')
    throw new AccountMigrationError(
      `the forwarding pointer ${accountStorePointerPath(forwardedFrom)} leads to a store that was not moved there`,
    )
  // An unfinished move is finished by the build that started it; this build
  // neither resumes it nor serves either store meanwhile.
  if (journal.sourceKind === 'generation' && journal.status === 'pending')
    throw new AccountMigrationError(
      `a move of the account store to ${journal.storeDir} is unfinished; finish it with the version that started it`,
    )
  if (journal.status === 'pending')
    return {
      status: 'pending',
      phase: journal.phase,
      operation: journal.operation,
    }
  if (journal.status === 'inactive')
    return { status: 'inactive', id: journal.id }
  if (await exists(legacyPath))
    throw new AccountMigrationError(
      'legacy source was recreated after activation',
    )
  await verifyCopies(paths, journal, true)
  if (journal.sourceKind === 'generation')
    await assertSourceForwarded(journal, forwardedFrom)
  const settings = await trustedCurrentGeneration(
    openAdmissionStore(modules, paths, now),
    paths,
    journal,
  )
  const pending = settings[MANAGEMENT_SETTINGS_KEY]
  if (pending !== undefined) {
    const record = object(pending, 'repository management')
    // Only a store move writes a migration record owned by another
    // generation: it blocks the old generation once the copy is taken.
    // Reaching it here means this anchor's pointer was set back from the
    // forward to the old generation.
    if (record.kind === 'migration' && record.id !== journal.id)
      throw new AccountMigrationError(
        `the account store at ${paths.storeDir} was moved to generation ${String(record.id)}, but ${accountStorePointerPath(legacyPath)} publishes the old store again; restore the forwarding pointer`,
      )
    if (record.kind === 'migration')
      return { status: 'pending', phase: 'activate', operation: 'migrate' }
    if (record.kind !== 'clear' && record.kind !== 'replace-pool')
      throw new AccountMigrationError(
        'unknown management owner prevents binding',
      )
    // Ownership permits opening these physical paths. The repository must then
    // validate and resume its own strict clear/replace journal; this binding
    // neither validates that operation nor grants credential-serving readiness.
  }
  return { status: 'bound', receipt: receipt(journal), paths }
}
/** Serving requires healthy current rows and no repository management work. Binding alone is insufficient. */
export async function readAccountStoreAdmission(
  legacyPath: string,
  modules: AccountStoreAdmissionModules,
  now: () => number,
  expectedGeneration?: string,
): Promise<AccountStoreAdmission> {
  const binding = await readAccountStoreBinding(
    legacyPath,
    modules,
    now,
    expectedGeneration,
  )
  if (binding.status !== 'bound') return binding
  try {
    const journal = await readJournal(binding.paths)
    if (!journal)
      throw new AccountMigrationError('active serving journal missing')
    const store = openAdmissionStore(modules, binding.paths, now)
    const settings = await currentSuccessor(store, binding.paths, journal)
    if (settings[MANAGEMENT_SETTINGS_KEY] !== undefined)
      return { status: 'pending' }
    return { status: 'active', receipt: binding.receipt, paths: binding.paths }
  } catch (error) {
    if (error instanceof AccountStoreBusyError)
      return { status: 'busy', retryable: true }
    return {
      status: 'error',
      reason:
        error instanceof AccountMigrationError
          ? error.reason
          : 'current credential serving validation failed',
    }
  }
}

/** Legacy-write guard: canonical pointer/journal errors and pending or active generation receipts refuse old-format writes under the accounts lease. */
export async function assertLegacyAccountStorageWritable(
  legacyPath: string,
): Promise<void> {
  const paths = await resolvePublishedAccountStorePaths(resolve(legacyPath))
  if (paths === undefined) return
  const journal = await readJournal(paths)
  if (
    journal === undefined &&
    ((await exists(paths.configPath)) || (await exists(paths.statePath)))
  )
    throw new AccountMigrationError(
      'unowned successor files refuse legacy writes',
    )
  if (journal !== undefined && journal.status !== 'inactive')
    throw new AccountMigrationError(
      'legacy storage is owned by the account store; use offline rollback before old-build writes',
    )
}

async function capture(
  modules: AccountMigrationModules,
  paths: AccountStorePaths,
  lease: MigrationLease,
  options: MigrationPhaseOptions,
  previous?: AccountMigrationJournal,
): Promise<AccountMigrationJournal> {
  await options.onBoundary?.('before-capture')
  const captured = await modules.fs.withLock(
    paths.legacyPath,
    { name: 'accounts', ttlMs: 10_000, timeoutMs: 2_000, renew: true },
    async (accountsLease) => {
      await accountsLease.assertOwned()
      await lease.assertOwned()
      const bytes = await secureRead(paths.legacyPath)
      const manifest = parseLegacyAccountStorage(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
        options.now(),
      )
      const sourceSha256 = digest(bytes)
      await options.onBoundary?.('capture:before-backup')
      await exclusiveBytes(
        join(paths.backupsDir, `${sourceSha256}.json`),
        bytes,
        sourceSha256,
        options.onBoundary,
        false,
        'backup',
      )
      const journal: AccountMigrationJournal = {
        schemaVersion: 1,
        id: pathGenerationId(paths),
        legacyPath: paths.legacyPath,
        storeDir: paths.storeDir,
        status: 'pending',
        operation: 'migrate',
        phase: 'capture',
        sourceKind: 'file',
        sourceSha256,
        manifest,
        mapping: manifest.accounts.map((row) => ({
          id: randomUUID(),
          ordinal: row.ordinal,
        })),
        completedRows: [],
      }
      const captureBytes = Buffer.from(
        `${JSON.stringify(captureJson(journal), null, 2)}\n`,
      )
      journal.captureSha256 = digest(captureBytes)
      await exclusiveBytes(
        join(paths.transfersDir, `${journal.id}.capture.json`),
        captureBytes,
        journal.captureSha256,
        options.onBoundary,
        false,
        'capture-record',
      )
      await accountsLease.assertOwned()
      await lease.assertOwned()
      if (previous !== undefined) {
        // Retain the previous journal UUID and full durable record before a new
        // generation captures the restored legacy file.
        const archived = Buffer.from(
          `${JSON.stringify(journalJson(previous), null, 2)}\n`,
        )
        await exclusiveBytes(
          join(paths.transfersDir, `${previous.id}.journal.json`),
          archived,
          digest(archived),
          options.onBoundary,
          false,
          'archived-journal',
        )
      }
      await saveJournal(
        modules,
        paths,
        lease,
        journal,
        true,
        options.onBoundary,
      )
      return journal
    },
  )
  return captured
}
async function build(
  store: MigrationPoolStore,
  modules: AccountMigrationModules,
  paths: AccountStorePaths,
  lease: MigrationLease,
  journal: AccountMigrationJournal,
  options: MigrationPhaseOptions,
): Promise<void> {
  await options.onBoundary?.('before-build')
  await assertStateOwnership(paths, journal, false)
  if (!journal.mapping.length && !(await exists(paths.configPath))) {
    // Public initialize leaves a missing config alone. An empty import first
    // exclusively creates the native {version:1,accounts:[]} config it requires.
    const bootstrap = Buffer.from('{"version":1,"accounts":[]}\n')
    await exclusiveBytes(
      paths.configPath,
      bootstrap,
      digest(bootstrap),
      options.onBoundary,
      false,
      'config',
    )
  }
  await store.initialize()
  const known = await rowsOf(store)
  if (
    known.some((row) => !journal.mapping.some((mapped) => mapped.id === row.id))
  )
    throw new AccountMigrationError('build found unrelated successor rows')
  for (let index = 0; index < journal.mapping.length; index++) {
    const mapped = journal.mapping[index]
    const source = journal.manifest.accounts[index]
    if (!mapped || !source)
      throw new AccountMigrationError('captured row mapping is incomplete')
    await lease.assertOwned()
    const before = (await rowsOf(store)).find((row) => row.id === mapped.id)
    if (journal.completedRows.includes(mapped.id)) {
      if (!before)
        throw new AccountMigrationError(
          'acknowledged successor row disappeared',
        )
      assertImportedRow(before, source, mapped.id)
      continue
    }
    if (before === undefined) {
      const result = await store.add(
        {
          id: mapped.id,
          credential: { type: 'oauth', refresh: source.refreshToken },
          providerState: encodeProviderState({
            schemaVersion: 1,
            metadata: source.metadata,
          }),
        },
        { extraLocks: [legacyAccountsLock(paths.legacyPath)] },
      )
      if (result.id !== mapped.id)
        throw new AccountMigrationError(
          'public add deduplicated onto an unrelated UUID',
        )
    } else {
      // Validate the recorded credential epoch/identity and let public enable/disable
      // finish an interrupted state/config transition without starting a new epoch.
      healthyRow(before, true)
      if (
        before.credential?.type !== 'oauth' ||
        before.credential.refresh !== source.refreshToken
      )
        throw new AccountMigrationError(
          'unacknowledged row differs from captured credential',
        )
    }
    const row = (await rowsOf(store)).find(
      (candidate) => candidate.id === mapped.id,
    )
    if (!row) throw new AccountMigrationError('public add has no successor row')
    const fence = rowRef(row)
    if (source.metadata.enabled === false)
      await store.disable(mapped.id, 'legacy-disabled', {
        attribution: fence,
        extraLocks: [legacyAccountsLock(paths.legacyPath)],
      })
    else if (row.torn || !row.enabled)
      await store.enable(mapped.id, {
        attribution: fence,
        extraLocks: [legacyAccountsLock(paths.legacyPath)],
      })
    if (source.quota !== undefined) {
      const fresh = (await rowsOf(store)).find(
        (candidate) => candidate.id === mapped.id,
      )
      if (!fresh)
        throw new AccountMigrationError('quota successor row disappeared')
      await store.recordQuota(
        mapped.id,
        rowRef(fresh),
        encodeQuotaState(source.quota),
      )
    }
    const actual = (await rowsOf(store)).find(
      (candidate) => candidate.id === mapped.id,
    )
    if (!actual) throw new AccountMigrationError('imported row disappeared')
    assertImportedRow(actual, source, mapped.id)
    journal.completedRows.push(mapped.id)
    await saveJournal(modules, paths, lease, journal, false, options.onBoundary)
    await management(store, journal)
  }
  await store.reorder(journal.mapping.map((row) => row.id))
  const routing = expectedRouting(journal, await rowsOf(store))
  await store.updateSettings((settings) => {
    settings[ROUTING_SETTINGS_KEY] = encodeRoutingSettings(routing)
    return settings
  })
  await store.updateSettings((settings) => {
    const prior = settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY]
    if (
      prior !== undefined &&
      !isDeepStrictEqual(
        decodeAccountStoreGeneration(prior),
        generationJson(journal),
      )
    )
      throw new AccountMigrationError(
        'build cannot overwrite another generation',
      )
    settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY] = generationJson(journal)
    return settings
  })
  await management(store, journal)
  await options.onBoundary?.('after-build')
}
async function verify(
  store: MigrationPoolStore,
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
  options: MigrationPhaseOptions,
): Promise<void> {
  await options.onBoundary?.('before-verify')
  await verifyCopies(paths, journal, false)
  await assertStateOwnership(paths, journal, true)
  await verifyImported(store, journal)
  const snapshot = await synchronizedSnapshot(paths, options.onBoundary)
  await verifyImported(store, journal)
  journal.verification = {
    manifestSha256: digest(canonical(manifestJson(journal.manifest))),
    configSha256: digest(snapshot.config),
    ...(snapshot.state === undefined
      ? {}
      : { stateSha256: digest(snapshot.state) }),
    statePresent: snapshot.state !== undefined,
    durability: accountMigrationDurability(),
  }
  await options.onBoundary?.('after-verify')
}
async function retire(
  store: MigrationPoolStore,
  modules: AccountMigrationModules,
  paths: AccountStorePaths,
  lease: MigrationLease,
  journal: AccountMigrationJournal,
  options: MigrationPhaseOptions,
): Promise<void> {
  await options.onBoundary?.('before-retire')
  // Verify imported store fields before taking the legacy accounts lock: public
  // row operations acquire row/provider/extra locks before their save locks, so
  // capture/retirement must not enclose those operations in an accounts lease.
  await verifyImported(store, journal)
  await assertStateOwnership(paths, journal, true)
  await synchronizedSnapshot(paths, options.onBoundary)
  await verifyImported(store, journal)
  await verifyCopies(paths, journal, false)
  const sourceSha256 = journal.sourceSha256
  if (journal.sourceKind !== 'file' || sourceSha256 === undefined)
    throw new AccountMigrationError(
      'file retirement requires a captured source hash',
    )
  await modules.fs.withLock(
    paths.legacyPath,
    { name: 'accounts', ttlMs: 10_000, timeoutMs: 2_000, renew: true },
    async (accountsLease) => {
      await lease.assertOwned()
      await accountsLease.assertOwned()
      const retiredPath = join(paths.retiredDir, `${journal.id}.json`)
      if (await exists(paths.legacyPath)) {
        const source = await secureRead(paths.legacyPath)
        if (digest(source) !== sourceSha256)
          throw new AccountMigrationError('legacy source changed since capture')
        await exclusiveBytes(
          retiredPath,
          source,
          sourceSha256,
          options.onBoundary,
        )
        await lease.assertOwned()
        await accountsLease.assertOwned()
        if (digest(await secureRead(paths.legacyPath)) !== journal.sourceSha256)
          throw new AccountMigrationError('legacy source changed before unlink')
        await syncDirectory(dirname(paths.legacyPath), options.onBoundary)
        await lease.assertOwned()
        await accountsLease.assertOwned()
        await unlink(paths.legacyPath)
      } else {
        // If the original legacy file is absent, require this journal UUID's retired
        // legacy copy to independently match the captured source SHA256 before resuming.
        if (
          !journal.verification ||
          digest(await secureRead(retiredPath)) !== journal.sourceSha256
        )
          throw new AccountMigrationError(
            'missing source has no verified retirement association',
          )
      }
      try {
        await syncDirectory(dirname(paths.legacyPath), options.onBoundary)
      } catch (error) {
        await lease.assertOwned()
        await accountsLease.assertOwned()
        if (!(await exists(paths.legacyPath))) {
          // A directory-sync failure after unlink cannot acknowledge retirement.
          // Restore the verified bytes only if the legacy path is still absent;
          // never overwrite a file another writer recreated at that path.
          try {
            const recovery = await secureRead(retiredPath)
            await exclusiveBytes(paths.legacyPath, recovery, sourceSha256)
          } catch {
            throw new AccountMigrationError(
              'retirement directory sync failed; verified recovery copies retained and exclusive source restoration could not be acknowledged',
            )
          }
        }
        throw error
      }
      journal.retiredSha256 = journal.sourceSha256
      await verifyCopies(paths, journal, true)
    },
  )
  await options.onBoundary?.('after-retire')
}
async function discardInactive(
  store: MigrationPoolStore,
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
): Promise<void> {
  await makeCancelledSeedReady(store, paths, journal)
  const targets = journal.rollback?.rows ?? journal.mapping.map((row) => row.id)
  const owned = {
    ...journal,
    mapping: targets.map((id, ordinal) => ({ id, ordinal })),
  }
  await assertStateOwnership(paths, owned, false)
  for (const id of targets) {
    const rows = await rowsOf(store)
    const state = (await exists(paths.statePath))
      ? object(jsonBytes(await secureRead(paths.statePath)), 'inactive state')
      : {}
    const accounts =
      state.accounts === undefined
        ? {}
        : object(state.accounts, 'inactive state accounts')
    if (rows.some((row) => row.id === id) || Object.hasOwn(accounts, id))
      await store.remove(id)
  }
  if ((await rowsOf(store)).length)
    throw new AccountMigrationError(
      'inactive successor contains unrelated rows',
    )
  await management(store, journal, true)
  await store.updateSettings((settings) => {
    const prior = settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY]
    if (
      prior !== undefined &&
      !isDeepStrictEqual(
        decodeAccountStoreGeneration(prior),
        generationJson(journal),
      )
    )
      throw new AccountMigrationError(
        'inactive generation setting belongs to another journal',
      )
    delete settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY]
    return settings
  })
}

async function makeCancelledSeedReady(
  store: MigrationPoolStore,
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
): Promise<void> {
  const read = await store.read()
  if (read.status === 'pending-migration') {
    const config = jsonBytes(await secureRead(paths.configPath))
    if (
      !journal.cancelled ||
      journal.mapping.length ||
      !isDeepStrictEqual(config, { version: 1, accounts: [] })
    )
      throw new AccountMigrationError(
        'cancellation cannot adopt an unrelated pending config',
      )
    await store.initialize()
  } else if (read.status === 'error')
    throw new AccountMigrationError('cancellation successor could not be read')
}
async function finishCancellation(
  store: MigrationPoolStore,
  modules: AccountMigrationModules,
  paths: AccountStorePaths,
  lease: MigrationLease,
  journal: AccountMigrationJournal,
  options: AccountMigrationOptions,
): Promise<AccountMigrationOutcome> {
  if (
    !journal.cancelled ||
    journal.sourceKind !== 'file' ||
    digest(await secureRead(paths.legacyPath)) !== journal.sourceSha256
  )
    throw new AccountMigrationError(
      'cancellation requires its unchanged unserved source',
    )
  await verifyCopies(paths, journal, false)
  await makeCancelledSeedReady(store, paths, journal)
  await management(store, journal, true)
  await modules.fs.withLock(
    paths.legacyPath,
    { name: 'accounts', ttlMs: 10_000, timeoutMs: 2_000, renew: true },
    async (accountsLease) => {
      await accountsLease.assertOwned()
      await lease.assertOwned()
      if (digest(await secureRead(paths.legacyPath)) !== journal.sourceSha256)
        throw new AccountMigrationError(
          'cancellation source changed before acknowledgment',
        )
      journal.status = 'inactive'
      journal.phase = 'activate'
      await saveJournal(
        modules,
        paths,
        lease,
        journal,
        false,
        options.onBoundary,
      )
    },
  )
  return { status: 'completed', receipt: receipt(journal) }
}

/** Capture/build/verify/retire/activate use the genuine public store and filesystem exports from the same checksum-verified common-auth package. */
export function createAccountMigrationFactory(
  modules: AccountMigrationModules,
) {
  return async (
    options: AccountMigrationOptions,
  ): Promise<AccountMigrationOutcome> => {
    if (options.offline?.processesStopped !== true)
      throw new AccountMigrationError(
        'stopped processes and timers must be explicitly confirmed',
      )
    resolveAccountStorePaths(options.legacyPath)
    try {
      return await withParentTopology(
        modules,
        options.legacyPath,
        async (parentLease) => {
          const prior = await readPointer(options.legacyPath)
          if (prior)
            await finishPointerPublication(
              options.legacyPath,
              prior,
              parentLease,
              options.onBoundary,
            )
          let paths = prior
            ? generationPaths(options.legacyPath, prior.id)
            : undefined
          let previous: AccountMigrationJournal | undefined
          if (paths) {
            const existing = await readJournal(paths)
            if (!existing)
              throw new AccountMigrationError(
                'published generation journal missing',
              )
            if (existing.sourceKind === 'generation')
              throw new AccountMigrationError(
                'a moved account store is finished by `antigravity-auth store relocate`, not by migrate',
              )
            if (existing.status === 'inactive') {
              previous = existing
              await modules.fs.withLock(
                paths.configPath,
                {
                  name: MANAGEMENT_LOCK_NAME,
                  ttlMs: 10_000,
                  timeoutMs: 2_000,
                  renew: true,
                },
                async (oldLease) => {
                  if (!paths)
                    throw new AccountMigrationError(
                      'inactive physical paths missing',
                    )
                  const oldStore = openMigrationStore(
                    modules,
                    paths,
                    options.now,
                    writeObserver(paths, oldLease, options.onBoundary),
                  )
                  await discardInactive(oldStore, paths, existing)
                },
              )
              paths = undefined
            }
          }
          if (paths === undefined) {
            if (!(await exists(options.legacyPath)))
              throw new AccountMigrationError(
                'absent source requires explicit fresh initialization',
              )
            paths = await allocateGeneration(options.legacyPath)
          }
          const physical = paths
          return modules.fs.withLock(
            physical.configPath,
            {
              name: MANAGEMENT_LOCK_NAME,
              ttlMs: 10_000,
              timeoutMs: 2_000,
              renew: true,
            },
            async (lease) => {
              let journal = await readJournal(physical)
              if (journal === undefined) {
                journal = await capture(
                  modules,
                  physical,
                  lease,
                  options,
                  previous,
                )
                await modules.fs.withLock(
                  physical.legacyPath,
                  {
                    name: 'accounts',
                    ttlMs: 10_000,
                    timeoutMs: 2_000,
                    renew: true,
                  },
                  async (accountsLease) => {
                    await accountsLease.assertOwned()
                    if (
                      digest(await secureRead(physical.legacyPath)) !==
                      journal?.sourceSha256
                    )
                      throw new AccountMigrationError(
                        'source changed before pointer publication',
                      )
                    if (!journal)
                      throw new AccountMigrationError('capture journal missing')
                    await publishGenerationPointer(
                      modules,
                      physical,
                      journal,
                      parentLease,
                      lease,
                      prior,
                      options.onBoundary,
                    )
                  },
                )
                await options.onBoundary?.('after-capture')
              }
              await assertPublishedAccountStoreGeneration(physical)
              const store = openMigrationStore(
                modules,
                physical,
                options.now,
                writeObserver(physical, lease, options.onBoundary),
              )
              if (journal.status === 'active') {
                if (await exists(physical.legacyPath))
                  throw new AccountMigrationError(
                    'legacy source was recreated after activation',
                  )
                await verifyCopies(physical, journal, true)
                await currentSuccessor(store, physical, journal)
                await management(store, journal, true)
                return { status: 'completed', receipt: receipt(journal) }
              }
              if (journal.operation === 'rollback')
                throw new AccountMigrationError(
                  'resume offline rollback before re-migration',
                )
              if (journal.sourceKind === 'absent')
                throw new AccountMigrationError(
                  'resume explicit fresh initialization; never adopt an appearing source',
                )
              await verifyCopies(physical, journal, false)
              if (journal.phase === 'capture' || journal.phase === 'build') {
                journal.phase = 'build'
                await saveJournal(
                  modules,
                  physical,
                  lease,
                  journal,
                  false,
                  options.onBoundary,
                )
                await build(store, modules, physical, lease, journal, options)
                journal.phase = 'verify'
                await saveJournal(
                  modules,
                  physical,
                  lease,
                  journal,
                  false,
                  options.onBoundary,
                )
              }
              if (journal.phase === 'verify') {
                await verify(store, physical, journal, options)
                journal.phase = 'retire'
                await saveJournal(
                  modules,
                  physical,
                  lease,
                  journal,
                  false,
                  options.onBoundary,
                )
                await management(store, journal)
              }
              if (journal.phase === 'retire') {
                await retire(store, modules, physical, lease, journal, options)
                journal.phase = 'activate'
                await saveJournal(
                  modules,
                  physical,
                  lease,
                  journal,
                  false,
                  options.onBoundary,
                )
              }
              await options.onBoundary?.('before-activate')
              await verifyImported(store, journal)
              await verifyCopies(physical, journal, true)
              if (await exists(physical.legacyPath))
                throw new AccountMigrationError(
                  'legacy source reappeared before activation',
                )
              journal.status = 'active'
              await saveJournal(
                modules,
                physical,
                lease,
                journal,
                false,
                options.onBoundary,
              )
              await management(store, journal, true)
              await options.onBoundary?.('after-activate')
              return { status: 'completed', receipt: receipt(journal) }
            },
          )
        },
      )
    } catch (error) {
      const pending = pendingLockFailure(modules, error)
      if (pending) return pending
      throw error
    }
  }
}

function refMatches(
  ref: RowRef | null | undefined,
  row: MigrationPoolRow,
): boolean {
  return (
    ref !== null && ref !== undefined && isDeepStrictEqual(ref, rowRef(row))
  )
}
function exportRouting(
  routing: RoutingSettings,
  rows: MigrationPoolRow[],
): RoutingSettings {
  const result = { ...routing }
  const global = rows.findIndex((row) => refMatches(routing.activeRow, row))
  const effective = rows.length
    ? Math.max(0, Math.min(routing.activeIndex ?? 0, rows.length - 1))
    : 0
  if (global >= 0 && global !== effective) result.activeIndex = global
  const fallback = rows.length
    ? Math.max(0, Math.min(result.activeIndex ?? 0, rows.length - 1))
    : 0
  for (const family of ['claude', 'gemini'] as const) {
    const index = rows.findIndex((row) =>
      refMatches(routing.activeRowByFamily?.[family], row),
    )
    const cursor = rows.length
      ? (routing.activeIndexByFamily?.[family] ?? fallback) % rows.length
      : 0
    if (index >= 0 && index !== cursor)
      result.activeIndexByFamily = {
        ...result.activeIndexByFamily,
        [family]: index,
      }
  }
  return result
}
async function exportCurrent(
  store: MigrationPoolStore,
): Promise<{ rows: string[]; exported: JsonObject }> {
  const rows = await rowsOf(store)
  const settings = await settingsOf(store)
  const routing = decodeRoutingSettings(settings[ROUTING_SETTINGS_KEY])
  const accounts = rows.map((row, ordinal): LegacyAccountManifest => {
    healthyRow(row)
    if (row.credential?.type !== 'oauth')
      throw new AccountMigrationError('rollback cannot export a non-OAuth row')
    const metadata = decodeProviderState(row.providerState).metadata
    if ((metadata.enabled !== false) !== row.enabled)
      throw new AccountMigrationError(
        'current enabled encoding differs from native row',
      )
    return {
      ordinal,
      refreshToken: row.credential.refresh,
      metadata,
      ...(row.quota === undefined
        ? {}
        : { quota: decodeQuotaState(row.quota) }),
    }
  })
  return {
    rows: rows.map((row) => row.id),
    exported: exportLegacyAccountStorage(
      accounts,
      exportRouting(routing, rows),
    ),
  }
}
interface RollbackSnapshot {
  config: string
  state?: string
  exported: JsonObject
}
async function rollbackSnapshot(
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
): Promise<RollbackSnapshot> {
  const rollback = journal.rollback
  if (!rollback)
    throw new AccountMigrationError('rollback snapshot association is absent')
  const bytes = await secureRead(
    join(paths.transfersDir, `${rollback.id}.json`),
  )
  if (digest(bytes) !== rollback.snapshotSha256)
    throw new AccountMigrationError(
      'current-credential snapshot digest differs',
    )
  const snapshot = exact(
    jsonBytes(bytes),
    ['config', 'state', 'exported'],
    'rollback snapshot',
  )
  if (
    typeof snapshot.config !== 'string' ||
    (snapshot.state !== undefined && typeof snapshot.state !== 'string')
  )
    throw new AccountMigrationError(
      'rollback snapshot file encoding is invalid',
    )
  const exported = object(snapshot.exported, 'rollback export')
  if (
    digest(`${JSON.stringify(exported, null, 2)}\n`) !== rollback.exportSha256
  )
    throw new AccountMigrationError('rollback export association differs')
  if (exported.version !== 4)
    throw new AccountMigrationError('rollback export is not v4')
  const accounts = list(exported.accounts, 'rollback export accounts').map(
    (row, ordinal) =>
      parseAccount(row, ordinal, 4, journal.manifest.normalizationClock),
  )
  // Rollback validates current exported v4 rows without repeating import-time
  // email winner selection or clock-dependent reset/quota normalization. Serialization
  // must preserve every current credential and metadata field.
  const copied = exportLegacyAccountStorage(accounts, legacyRouting(exported))
  if (!isDeepStrictEqual(copied, exported))
    throw new AccountMigrationError(
      'rollback export does not roundtrip losslessly',
    )
  return {
    config: snapshot.config,
    ...(snapshot.state === undefined ? {} : { state: snapshot.state }),
    exported: copied,
  }
}

/** Retains current credential epochs and exports current refresh tokens to legacy JSON, never reviving tokens from the original source backup. */
export function createAccountRollbackFactory(modules: AccountMigrationModules) {
  return async (
    options: AccountMigrationOptions,
  ): Promise<AccountMigrationOutcome> => {
    if (options.offline?.processesStopped !== true)
      throw new AccountMigrationError(
        'stopped processes and timers must be explicitly confirmed',
      )
    try {
      return await withParentTopology(modules, options.legacyPath, async () => {
        // A moved store is rolled back from its pool file only after it was
        // moved back to this anchor; this build never does either.
        const record = await readPointerRecord(options.legacyPath)
        if (record?.schemaVersion === 2)
          throw new AccountMigrationError(
            `the account store moved to ${record.relocatedTo.legacyPath}; move it back with \`antigravity-auth store relocate --back --offline\` before rolling it back`,
          )
        const paths = await resolvePublishedAccountStorePaths(
          options.legacyPath,
        )
        if (!paths)
          throw new AccountMigrationError(
            'rollback requires a published generation',
          )
        return modules.fs.withLock(
          paths.configPath,
          {
            name: MANAGEMENT_LOCK_NAME,
            ttlMs: 10_000,
            timeoutMs: 2_000,
            renew: true,
          },
          async (lease) => {
            const initialJournal = await readJournal(paths)
            if (!initialJournal)
              throw new AccountMigrationError(
                'rollback requires an owned migration generation',
              )
            if (initialJournal.sourceKind === 'generation')
              throw new AccountMigrationError(
                `this account store was moved here from ${initialJournal.relocation?.source.legacyPath}; move it back with \`antigravity-auth store relocate --back --offline\` before rolling it back`,
              )
            let journal = initialJournal
            const store = openMigrationStore(
              modules,
              paths,
              options.now,
              writeObserver(paths, lease, options.onBoundary),
            )
            if (journal.status === 'inactive') {
              if (journal.cancelled) {
                return finishCancellation(
                  store,
                  modules,
                  paths,
                  lease,
                  journal,
                  options,
                )
              } else {
                await rollbackSnapshot(paths, journal)
                if (
                  digest(await secureRead(paths.legacyPath)) !==
                  journal.rollback?.exportSha256
                )
                  throw new AccountMigrationError(
                    'restored legacy bytes changed after rollback',
                  )
              }
              return { status: 'completed', receipt: receipt(journal) }
            }
            if (journal.status === 'pending' && journal.cancelled)
              return finishCancellation(
                store,
                modules,
                paths,
                lease,
                journal,
                options,
              )
            if (
              journal.status === 'pending' &&
              journal.operation === 'migrate'
            ) {
              if (journal.sourceKind === 'absent')
                throw new AccountMigrationError(
                  'unserved fresh initialization resumes explicitly; no legacy file can be restored',
                )
              // Pre-retirement cancellation preserves the untouched original legacy file;
              // this pending generation has never been admitted for credential serving.
              if (
                !['capture', 'build', 'verify'].includes(journal.phase) ||
                digest(await secureRead(paths.legacyPath)) !==
                  journal.sourceSha256
              )
                throw new AccountMigrationError(
                  'pre-retirement cancellation requires unchanged, unserved legacy source',
                )
              await verifyCopies(paths, journal, false)
              journal = {
                ...journal,
                status: 'pending',
                operation: 'rollback',
                phase: 'capture',
                cancelled: true,
              }
              await saveJournal(
                modules,
                paths,
                lease,
                journal,
                false,
                options.onBoundary,
              )
              return finishCancellation(
                store,
                modules,
                paths,
                lease,
                journal,
                options,
              )
            }
            if (journal.status === 'active') {
              const active = journal
              await currentSuccessor(store, paths, journal)
              if (await exists(paths.legacyPath))
                throw new AccountMigrationError(
                  'rollback refuses an existing or recreated legacy source',
                )
              await verifyCopies(paths, journal, true)
              await options.onBoundary?.('rollback:before-capture')
              // Public config.json/state.json save leases protect the complete current
              // credentials, metadata and epoch snapshot used for rollback export.
              await modules.fs.withLock(
                paths.configPath,
                { name: 'save', ttlMs: 10_000, timeoutMs: 2_000, renew: true },
                async (configLease) => {
                  await modules.fs.withLock(
                    paths.statePath,
                    {
                      name: 'save',
                      ttlMs: 10_000,
                      timeoutMs: 2_000,
                      renew: true,
                    },
                    async (stateLease) => {
                      const current = await exportCurrent(store)
                      const files = await synchronizedSnapshot(
                        paths,
                        options.onBoundary,
                      )
                      const snapshot = Buffer.from(
                        `${JSON.stringify({ config: files.config.toString('base64'), ...(files.state === undefined ? {} : { state: files.state.toString('base64') }), exported: current.exported }, null, 2)}\n`,
                      )
                      const rollback: MigrationRollback = {
                        id: randomUUID(),
                        snapshotSha256: digest(snapshot),
                        exportSha256: digest(
                          `${JSON.stringify(current.exported, null, 2)}\n`,
                        ),
                        rows: current.rows,
                        successorInactive: false,
                      }
                      await exclusiveBytes(
                        join(paths.transfersDir, `${rollback.id}.json`),
                        snapshot,
                        rollback.snapshotSha256,
                        options.onBoundary,
                      )
                      await configLease.assertOwned()
                      await stateLease.assertOwned()
                      journal = {
                        ...active,
                        status: 'pending',
                        operation: 'rollback',
                        phase: 'capture',
                        rollback,
                      }
                      await saveJournal(
                        modules,
                        paths,
                        lease,
                        journal,
                        false,
                        options.onBoundary,
                      )
                    },
                  )
                },
              )
              await options.onBoundary?.('rollback:after-capture')
            }
            const rollback = journal.rollback
            if (!rollback)
              throw new AccountMigrationError('rollback snapshot is incomplete')
            const snapshot = await rollbackSnapshot(paths, journal)
            if (journal.phase === 'capture' || journal.phase === 'build') {
              journal.phase = 'build'
              await saveJournal(
                modules,
                paths,
                lease,
                journal,
                false,
                options.onBoundary,
              )
              await options.onBoundary?.('rollback:before-build')
              await management(store, journal)
              await options.onBoundary?.('rollback:after-build')
              journal.phase = 'verify'
              await saveJournal(
                modules,
                paths,
                lease,
                journal,
                false,
                options.onBoundary,
              )
            }
            if (journal.phase === 'verify') {
              await options.onBoundary?.('rollback:before-verify')
              await currentSuccessor(store, paths, journal)
              const current = await exportCurrent(store)
              if (
                !isDeepStrictEqual(current.rows, rollback.rows) ||
                !isDeepStrictEqual(current.exported, snapshot.exported)
              )
                throw new AccountMigrationError(
                  'current credentials or full metadata changed during rollback',
                )
              await synchronizedSnapshot(paths, options.onBoundary)
              await verifyCopies(paths, journal, true)
              await options.onBoundary?.('rollback:after-verify')
              journal.phase = 'retire'
              await saveJournal(
                modules,
                paths,
                lease,
                journal,
                false,
                options.onBoundary,
              )
            }
            if (journal.phase === 'retire') {
              await options.onBoundary?.('rollback:before-retire')
              rollback.successorInactive = true
              await saveJournal(
                modules,
                paths,
                lease,
                journal,
                false,
                options.onBoundary,
              )
              await management(store, journal)
              await options.onBoundary?.('rollback:after-retire')
              journal.phase = 'activate'
              await saveJournal(
                modules,
                paths,
                lease,
                journal,
                false,
                options.onBoundary,
              )
            }
            await options.onBoundary?.('rollback:before-activate')
            await currentSuccessor(store, paths, journal)
            const current = await exportCurrent(store)
            if (
              !isDeepStrictEqual(current.rows, rollback.rows) ||
              !isDeepStrictEqual(current.exported, snapshot.exported)
            )
              throw new AccountMigrationError(
                'current successor changed before exclusive legacy restoration',
              )
            await synchronizedSnapshot(paths, options.onBoundary)
            const exportSha256 = rollback.exportSha256
            await modules.fs.withLock(
              paths.legacyPath,
              {
                name: 'accounts',
                ttlMs: 10_000,
                timeoutMs: 2_000,
                renew: true,
              },
              async (accountsLease) => {
                await lease.assertOwned()
                await accountsLease.assertOwned()
                // Reuse the restored legacy file only when its exact bytes match this
                // generation's recorded durable current-credential rollback restore intent.
                const bytes = Buffer.from(
                  `${JSON.stringify(snapshot.exported, null, 2)}\n`,
                )
                await exclusiveBytes(
                  paths.legacyPath,
                  bytes,
                  exportSha256,
                  options.onBoundary,
                )
                await accountsLease.assertOwned()
                journal.status = 'inactive'
                await saveJournal(
                  modules,
                  paths,
                  lease,
                  journal,
                  false,
                  options.onBoundary,
                )
              },
            )
            await management(store, journal, true)
            await options.onBoundary?.('rollback:after-activate')
            return { status: 'completed', receipt: receipt(journal) }
          },
        )
      })
    } catch (error) {
      const pending = pendingLockFailure(modules, error)
      if (pending !== undefined) return pending
      throw error
    }
  }
}

export interface FreshAccountStoreOptions {
  /** initializeFreshAccountStore requires this absolute normalized legacy-file location to remain absent. */
  legacyPath: string
  now: () => number
  onBoundary?: AccountMigrationOptions['onBoundary']
}
async function expectedFreshArtifacts(
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
): Promise<void> {
  if (
    journal.sourceKind !== 'absent' ||
    journal.operation !== 'migrate' ||
    journal.mapping.length
  )
    throw new AccountMigrationError(
      'journal is not an owned fresh initialization',
    )
  await assertSourceAbsent(paths)
  await verifyCopies(paths, journal, false)
  if (await exists(paths.statePath))
    throw new AccountMigrationError(
      'fresh initialization found unrelated credential artifacts',
    )
  if (!(await exists(paths.configPath))) return
  if (journal.phase === 'capture')
    throw new AccountMigrationError(
      'fresh capture has an unexpected config artifact',
    )
  const config = exact(
    jsonBytes(await secureRead(paths.configPath)),
    [
      'version',
      'accounts',
      'commonAuthPool',
      MANAGEMENT_SETTINGS_KEY,
      ROUTING_SETTINGS_KEY,
      ACCOUNT_STORE_GENERATION_SETTINGS_KEY,
    ],
    'fresh config',
  )
  if (config.version !== 1 || list(config.accounts, 'fresh roster').length)
    throw new AccountMigrationError(
      'fresh successor is not the expected empty roster',
    )
  if (config.commonAuthPool === undefined) {
    if (
      journal.phase !== 'build' ||
      !isDeepStrictEqual(config, { version: 1, accounts: [] })
    )
      throw new AccountMigrationError('fresh seed has an unrelated association')
    return
  }
  const pool = exact(
    config.commonAuthPool,
    ['schemaVersion', 'rows', 'retiredEpochs'],
    'fresh pool',
  )
  if (
    pool.schemaVersion !== 1 ||
    Object.keys(object(pool.rows, 'fresh entries')).length ||
    (pool.retiredEpochs !== undefined &&
      Object.keys(object(pool.retiredEpochs, 'fresh retired epochs')).length)
  )
    throw new AccountMigrationError(
      'fresh pool contains credential or epoch artifacts',
    )
  const managementRecord = config[MANAGEMENT_SETTINGS_KEY]
  if (managementRecord !== undefined) {
    const m = exact(
      managementRecord,
      ['id', 'kind', 'targets', 'progress'],
      'fresh management',
    )
    const p = exact(m.progress, ['step', 'completedTargets'], 'fresh progress')
    if (
      m.id !== journal.id ||
      m.kind !== 'migration' ||
      list(m.targets, 'fresh targets').length ||
      list(p.completedTargets, 'fresh completions').length ||
      !ACCOUNT_MIGRATION_PHASES.some((phase) => phase === p.step)
    )
      throw new AccountMigrationError('fresh management ownership differs')
  }
  if (
    config[ROUTING_SETTINGS_KEY] !== undefined &&
    !isDeepStrictEqual(config[ROUTING_SETTINGS_KEY], { schemaVersion: 1 })
  )
    throw new AccountMigrationError(
      'fresh cursor encoding has an unrelated association',
    )
  if (
    config[ACCOUNT_STORE_GENERATION_SETTINGS_KEY] !== undefined &&
    !isDeepStrictEqual(
      decodeAccountStoreGeneration(
        config[ACCOUNT_STORE_GENERATION_SETTINGS_KEY],
      ),
      generationJson(journal),
    )
  )
    throw new AccountMigrationError('fresh generation setting differs')
}

/** Publishes a complete empty generation, or validates and resumes an unfinished generation already named by the pointer. */
export async function initializeFreshAccountStore(
  modules: AccountMigrationModules,
  options: FreshAccountStoreOptions,
): Promise<AccountMigrationOutcome> {
  resolveAccountStorePaths(options.legacyPath)
  try {
    return await withParentTopology(
      modules,
      options.legacyPath,
      async (parentLease) => {
        await assertSourceAbsent(resolveAccountStorePaths(options.legacyPath))
        const pointer = await readPointer(options.legacyPath)
        if (pointer)
          await finishPointerPublication(
            options.legacyPath,
            pointer,
            parentLease,
            options.onBoundary,
          )
        const physical = pointer
          ? generationPaths(options.legacyPath, pointer.id)
          : await allocateGeneration(options.legacyPath)
        return modules.fs.withLock(
          physical.configPath,
          {
            name: MANAGEMENT_LOCK_NAME,
            ttlMs: 10_000,
            timeoutMs: 2_000,
            renew: true,
          },
          async (lease) => {
            const journal = await readJournal(physical)
            if (pointer === undefined)
              return initializePrivateEmptyGeneration(
                modules,
                physical,
                parentLease,
                lease,
                options,
              )
            if (
              journal?.sourceKind !== 'absent' ||
              journal.operation !== 'migrate' ||
              journal.status === 'inactive'
            )
              throw new AccountMigrationError(
                'fresh resume has no compatible pointed generation',
              )
            await assertPublishedAccountStoreGeneration(physical)
            const guardBoundary = async (name: string) => {
              await assertSourceAbsent(physical)
              await options.onBoundary?.(name)
              await assertSourceAbsent(physical)
              await lease.assertOwned()
            }
            const store = openMigrationStore(
              modules,
              physical,
              options.now,
              writeObserver(physical, lease, guardBoundary),
            )
            if (journal.status === 'active') {
              await verifyCopies(physical, journal, false)
              await currentSuccessor(store, physical, journal)
              await management(store, journal, true)
              return { status: 'completed', receipt: receipt(journal) }
            }
            await expectedFreshArtifacts(physical, journal)
            if (journal.phase === 'capture') {
              await guardBoundary('after-capture')
              journal.phase = 'build'
              await saveJournal(
                modules,
                physical,
                lease,
                journal,
                false,
                options.onBoundary,
              )
            }
            const phaseOptions: MigrationPhaseOptions = {
              now: options.now,
              onBoundary: guardBoundary,
            }
            if (journal.phase === 'build') {
              await build(
                store,
                modules,
                physical,
                lease,
                journal,
                phaseOptions,
              )
              await expectedFreshArtifacts(physical, journal)
              journal.phase = 'verify'
              await saveJournal(
                modules,
                physical,
                lease,
                journal,
                false,
                options.onBoundary,
              )
            }
            if (journal.phase === 'verify') {
              await verify(store, physical, journal, phaseOptions)
              journal.phase = 'retire'
              await saveJournal(
                modules,
                physical,
                lease,
                journal,
                false,
                options.onBoundary,
              )
              await management(store, journal)
            }
            if (journal.phase === 'retire') {
              await guardBoundary('before-retire')
              await expectedFreshArtifacts(physical, journal)
              await verifyImported(store, journal)
              const retiring = journal
              await modules.fs.withLock(
                physical.legacyPath,
                {
                  name: 'accounts',
                  ttlMs: 10_000,
                  timeoutMs: 2_000,
                  renew: true,
                },
                async (accountsLease) => {
                  await assertSourceAbsent(physical)
                  await accountsLease.assertOwned()
                  retiring.sourceAbsenceVerified = true
                  await saveJournal(
                    modules,
                    physical,
                    lease,
                    retiring,
                    false,
                    options.onBoundary,
                  )
                },
              )
              await guardBoundary('after-retire')
              journal.phase = 'activate'
              await saveJournal(
                modules,
                physical,
                lease,
                journal,
                false,
                options.onBoundary,
              )
            }
            await guardBoundary('before-activate')
            await expectedFreshArtifacts(physical, journal)
            await verifyImported(store, journal)
            journal.status = 'active'
            await saveJournal(
              modules,
              physical,
              lease,
              journal,
              false,
              options.onBoundary,
            )
            await management(store, journal, true)
            await guardBoundary('after-activate')
            return { status: 'completed', receipt: receipt(journal) }
          },
        )
      },
    )
  } catch (error) {
    const pending = pendingLockFailure(modules, error)
    if (pending) return pending
    throw error
  }
}

// These files are not reachable through a pointer yet. Their final barriers are
// grouped immediately before publication, rather than at each construction step.
async function exclusiveUnpublishedBytes(
  path: string,
  bytes: Buffer,
): Promise<void> {
  const handle = await open(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  )
  try {
    await handle.writeFile(bytes)
  } finally {
    await handle.close()
  }
  if (!(await secureRead(path)).equals(bytes))
    throw new AccountMigrationError('private stage readback differs')
}

async function initializePrivateEmptyGeneration(
  modules: AccountMigrationModules,
  paths: AccountStorePaths,
  parentLease: MigrationLease,
  managementLease: MigrationLease,
  options: FreshAccountStoreOptions,
): Promise<AccountMigrationOutcome> {
  return modules.fs.withLock(
    paths.legacyPath,
    { name: 'accounts', ttlMs: 10_000, timeoutMs: 2_000, renew: true },
    async (accountsLease) => {
      const directory = await lstat(paths.storeDir)
      const assertOwned = async () => {
        await parentLease.assertOwned()
        await managementLease.assertOwned()
        await accountsLease.assertOwned()
        const current = await lstat(paths.storeDir)
        if (
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          current.dev !== directory.dev ||
          current.ino !== directory.ino ||
          !sameFilesystemPath(await realpath(paths.storeDir), paths.storeDir)
        )
          throw new AccountMigrationError(
            'private generation directory changed',
          )
        privateMode(current.mode, 0o700)
      }
      const boundary = options.onBoundary
      await assertOwned()
      await assertSourceAbsent(paths)
      if (await readPointer(paths.legacyPath))
        throw new AccountMigrationError(
          'private initialization found a competing pointer',
        )
      if (
        (await readJournal(paths)) ||
        (await exists(paths.configPath)) ||
        (await exists(paths.statePath))
      )
        throw new AccountMigrationError('fresh stage has unrelated artifacts')
      const journal: AccountMigrationJournal = {
        schemaVersion: 1,
        id: pathGenerationId(paths),
        legacyPath: paths.legacyPath,
        storeDir: paths.storeDir,
        sourceKind: 'absent',
        status: 'pending',
        operation: 'migrate',
        phase: 'build',
        manifest: {
          sourceVersion: null,
          normalizationClock: options.now(),
          accounts: [],
          routing: { schemaVersion: 1 },
          effectiveActiveIndex: 0,
        },
        mapping: [],
        completedRows: [],
      }
      await assertOwned()
      await exclusiveUnpublishedBytes(
        paths.configPath,
        Buffer.from('{"version":1,"accounts":[]}\n'),
      )
      await boundary?.('empty-stage:after-seed')
      const store = openMigrationStore(
        modules,
        paths,
        options.now,
        async (step, info) => {
          await assertOwned()
          if (!step.includes('config') || (await exists(paths.statePath)))
            throw new AccountMigrationError(
              'private empty stage attempted a credential write',
            )
          await secureRead(paths.configPath)
          await boundary?.(`public:${info.operation}:${step}`)
          await assertOwned()
        },
      )
      await assertOwned()
      await store.initialize()
      await boundary?.('empty-stage:after-initialize')
      await assertOwned()
      await store.updateSettings((settings) => {
        settings[ROUTING_SETTINGS_KEY] = encodeRoutingSettings(
          journal.manifest.routing,
        )
        settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY] =
          generationJson(journal)
        settings[MANAGEMENT_SETTINGS_KEY] = {
          id: journal.id,
          kind: 'migration',
          targets: [],
          progress: { step: 'build', completedTargets: [] },
        }
        return settings
      })
      await boundary?.('empty-stage:after-build-settings')
      await expectedFreshArtifacts(paths, journal)
      await assertStateOwnership(paths, journal, true)
      await verifyImported(store, journal)
      // Preserve the historical verification input: the real, reopened build
      // config includes management, unlike the final management-free config.
      const snapshot = await secureRead(paths.configPath)
      await verifyImported(store, journal)
      journal.verification = {
        manifestSha256: digest(canonical(manifestJson(journal.manifest))),
        configSha256: digest(snapshot),
        statePresent: false,
        durability: accountMigrationDurability(),
      }
      await assertOwned()
      await assertSourceAbsent(paths)
      journal.sourceAbsenceVerified = true
      await management(store, journal, true)
      await boundary?.('empty-stage:after-clear-settings')
      await expectedFreshArtifacts(paths, journal)
      await currentSuccessor(store, paths, journal)
      if ((await settingsOf(store))[MANAGEMENT_SETTINGS_KEY] !== undefined)
        throw new AccountMigrationError(
          'private stage still has management work',
        )
      journal.phase = 'activate'
      journal.status = 'active'
      decodeAccountMigrationJournal(journalJson(journal))
      await assertOwned()
      await exclusiveUnpublishedBytes(
        paths.migrationPath,
        Buffer.from(`${JSON.stringify(journalJson(journal), null, 2)}\n`),
      )
      await boundary?.('empty-stage:after-journal')
      await syncFile(paths.configPath, boundary, 'config')
      await boundary?.('empty-stage:after-config-sync')
      await syncFile(paths.migrationPath, boundary, 'journal')
      await boundary?.('empty-stage:after-journal-sync')
      for (const [name, path] of [
        ['backups', paths.backupsDir],
        ['retired', paths.retiredDir],
        ['transfers', paths.transfersDir],
      ] as const) {
        await syncDirectory(path)
        await boundary?.(`empty-stage:after-${name}-sync`)
      }
      await syncDirectory(paths.storeDir)
      await boundary?.('empty-stage:after-generation-sync')
      await boundary?.('pointer:before-publication')
      const reopened = await readJournal(paths)
      if (!isDeepStrictEqual(reopened, journal))
        throw new AccountMigrationError(
          'publication requires its complete synced canonical journal',
        )
      const pointer: AccountStorePointer = {
        schemaVersion: 1,
        id: journal.id,
        directoryBasename: basename(paths.storeDir),
      }
      const path = accountStorePointerPath(paths.legacyPath)
      const stage = `${path}.${journal.id}.tmp`
      const bytes = Buffer.from(`${JSON.stringify(pointer, null, 2)}\n`)
      await assertOwned()
      let stageHandle: Awaited<ReturnType<typeof open>> | undefined
      try {
        stageHandle = await open(stage, 'wx', 0o600)
      } catch (error) {
        if (errno(error) !== 'EEXIST') throw error
      }
      if (stageHandle) {
        try {
          await stageHandle.writeFile(bytes)
          if (boundary) await boundary('before-file-sync:pointer-stage')
          await stageHandle.sync()
          if (boundary) await boundary('after-file-sync:pointer-stage')
        } finally {
          await stageHandle.close()
        }
      }
      if (!(await secureRead(stage)).equals(bytes))
        throw new AccountMigrationError('exclusive pointer stage differs')
      if (!stageHandle) await syncFile(stage, boundary, 'pointer-stage')
      await boundary?.('empty-stage:after-pointer-stage')
      await syncDirectory(dirname(path))
      await boundary?.('empty-stage:after-parent-prelink-sync')
      await boundary?.('pointer:before-link')
      await assertOwned()
      await assertSourceAbsent(paths)
      if (await exists(path))
        throw new AccountMigrationError(
          'foreign or competing pointer publication refuses overwrite',
        )
      if (await exists(resolveAccountStorePaths(paths.legacyPath).storeDir))
        throw new AccountMigrationError(
          'foreign logical store directory appeared before publication',
        )
      try {
        await link(stage, path)
      } catch (error) {
        if (errno(error) === 'EEXIST')
          throw new AccountMigrationError(
            'foreign or competing pointer publication refuses overwrite',
          )
        throw new AccountMigrationError(
          'exclusive pointer hard-link publication failed',
        )
      }
      await boundary?.('pointer:after-link-before-parent-sync')
      await syncDirectory(dirname(path))
      if (
        !isDeepStrictEqual(await readPointer(paths.legacyPath), pointer) ||
        !isDeepStrictEqual(await readJournal(paths), journal)
      )
        throw new AccountMigrationError('pointer publication readback differs')
      await expectedFreshArtifacts(paths, journal)
      await currentSuccessor(store, paths, journal)
      const admission = await readAccountStoreAdmission(
        paths.legacyPath,
        modules,
        options.now,
        journal.id,
      )
      if (admission.status === 'busy') throw new AccountStoreBusyError()
      if (
        admission.status !== 'active' ||
        !isDeepStrictEqual(admission.receipt, receipt(journal))
      )
        throw new AccountMigrationError(
          'published empty generation is not admitted',
        )
      await boundary?.('pointer:after-sync-before-stage-cleanup')
      await cleanupPointerStage(paths.legacyPath, pointer, parentLease)
      await assertOwned()
      return { status: 'completed', receipt: receipt(journal) }
    },
  )
}
