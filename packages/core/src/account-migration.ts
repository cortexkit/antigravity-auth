import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  AccountCodecError,
  decodeProviderMetadata,
  decodeProviderState,
  decodeQuotaState,
  decodeRoutingSettings,
  encodeProviderMetadata,
  encodeProviderState,
  encodeQuotaState,
  encodeRoutingSettings,
  isValidProviderState,
  providerStateCredentialBound,
  QUOTA_CODEC,
} from './account-repository-codecs.ts'
import type {
  AccountCredentialStamp,
  AccountLockSpec,
  AccountStorePaths,
  ConfiguredProviderStateCodec,
  JsonObject,
  ProviderMetadata,
  QuotaState,
  RoutingSettings,
  RowRef,
} from './account-repository-types.ts'
import {
  ACCOUNT_STORE_PROVIDER,
  legacyAccountsLock,
  MANAGEMENT_LOCK_NAME,
  MANAGEMENT_SETTINGS_KEY,
  ROUTING_SETTINGS_KEY,
  refreshProviderLock,
} from './account-repository-types.ts'
import {
  createPrivateBytes,
  createPrivateDirectoryExclusive,
  verifySafeDirectory,
  windowsPrivateFiles,
} from './common-auth-embedded/fs/private-files.js'

/** Derives store paths from the caller's absolute legacy file path, not HOME or host preferences. */
export function resolveAccountStorePaths(
  legacyPath: string,
  generationId?: string,
): AccountStorePaths {
  if (generationId !== undefined)
    return generationPaths(legacyPath, generationId)
  if (!isAbsolute(legacyPath) || legacyPath !== resolve(legacyPath)) {
    throw new AccountMigrationError(
      'legacy path must be absolute and normalized',
    )
  }
  const storeDir = join(dirname(legacyPath), `${basename(legacyPath)}.store`)
  return {
    legacyPath,
    storeDir,
    configPath: join(storeDir, 'config.json'),
    statePath: join(storeDir, 'state.json'),
    migrationPath: join(storeDir, 'migration.json'),
    backupsDir: join(storeDir, 'backups'),
    retiredDir: join(storeDir, 'retired'),
    transfersDir: join(storeDir, 'transfers'),
  }
}
export interface AccountStorePointer {
  schemaVersion: 1
  id: string
  directoryBasename: string
}
export function accountStorePointerPath(legacyPath: string): string {
  return `${resolveAccountStorePaths(legacyPath).storeDir}.pointer.json`
}
function generationPaths(legacyPath: string, id: string): AccountStorePaths {
  const logical = resolveAccountStorePaths(legacyPath)
  text(id, UUID, 'generation id')
  const storeDir = join(
    dirname(legacyPath),
    `${basename(legacyPath)}.store.${id}.generation`,
  )
  return {
    ...logical,
    storeDir,
    configPath: join(storeDir, 'config.json'),
    statePath: join(storeDir, 'state.json'),
    migrationPath: join(storeDir, 'migration.json'),
    backupsDir: join(storeDir, 'backups'),
    retiredDir: join(storeDir, 'retired'),
    transfersDir: join(storeDir, 'transfers'),
  }
}
function pathGenerationId(paths: AccountStorePaths): string {
  const id = basename(paths.storeDir).slice(
    `${basename(paths.legacyPath)}.store.`.length,
    -'.generation'.length,
  )
  text(id, UUID, 'physical generation')
  if (!isDeepStrictEqual(generationPaths(paths.legacyPath, id), paths))
    throw new AccountMigrationError(
      'physical paths differ from derived generation',
    )
  return id
}
export function decodeAccountStorePointer(
  value: unknown,
  legacyPath: string,
): AccountStorePointer {
  const raw = exact(
    value,
    ['schemaVersion', 'id', 'directoryBasename'],
    'pointer',
  )
  if (raw.schemaVersion !== 1)
    throw new AccountMigrationError('unsupported pointer schema')
  const id = text(raw.id, UUID, 'pointer generation')
  const paths = generationPaths(legacyPath, id)
  if (raw.directoryBasename !== basename(paths.storeDir))
    throw new AccountMigrationError(
      'pointer directory basename differs from its derived generation',
    )
  return { schemaVersion: 1, id, directoryBasename: basename(paths.storeDir) }
}
/**
 * Schema 2 of the pointer: the store that this anchor published as
 * generation `id` was moved to another anchor, and `relocatedTo` names the
 * new anchor's pool-file path and the generation that holds the accounts
 * now. It keeps the old generation's id and directory so that the old
 * generation stays identified. Releases up to 3.0.15 decode the pointer
 * strictly and refuse this one (`pointer has unknown fields`), so an older
 * build never treats a moved store as "no accounts".
 */
export interface AccountStoreForward {
  schemaVersion: 2
  id: string
  directoryBasename: string
  relocatedTo: { legacyPath: string; id: string }
}
/** Decodes either pointer schema; schema 1 keeps `decodeAccountStorePointer`'s exact rules. */
export function decodeAccountStorePointerRecord(
  value: unknown,
  legacyPath: string,
): AccountStorePointer | AccountStoreForward {
  if (object(value, 'pointer').schemaVersion !== 2)
    return decodeAccountStorePointer(value, legacyPath)
  const raw = exact(
    value,
    ['schemaVersion', 'id', 'directoryBasename', 'relocatedTo'],
    'forward',
  )
  const id = text(raw.id, UUID, 'forward source generation')
  const paths = generationPaths(legacyPath, id)
  if (raw.directoryBasename !== basename(paths.storeDir))
    throw new AccountMigrationError(
      'forward directory basename differs from its derived generation',
    )
  const target = exact(raw.relocatedTo, ['legacyPath', 'id'], 'forward target')
  if (typeof target.legacyPath !== 'string')
    throw new AccountMigrationError('forward target path is invalid')
  const targetId = text(target.id, UUID, 'forward target generation')
  const targetPaths = generationPaths(target.legacyPath, targetId)
  if (sameFilesystemPath(targetPaths.legacyPath, legacyPath))
    throw new AccountMigrationError('forward names its own anchor')
  return {
    schemaVersion: 2,
    id,
    directoryBasename: basename(paths.storeDir),
    relocatedTo: {
      legacyPath: targetPaths.legacyPath,
      id: targetId,
    },
  }
}
async function readPointerRecord(
  legacyPath: string,
): Promise<AccountStorePointer | AccountStoreForward | undefined> {
  const logical = resolveAccountStorePaths(legacyPath)
  if (await exists(logical.storeDir))
    throw new AccountMigrationError(
      'foreign logical store directory is not pointer authority',
    )
  const path = accountStorePointerPath(legacyPath)
  if (!(await exists(path))) return undefined
  return decodeAccountStorePointerRecord(
    jsonBytes(await secureRead(path)),
    legacyPath,
  )
}
/**
 * The schema-1 pointer for operations that work on the generation published
 * at this anchor. A forward refuses them: this build only reads a moved
 * store (through `readAccountStoreBinding`) and never migrates, initializes,
 * publishes over or writes beside one.
 */
async function readPointer(
  legacyPath: string,
): Promise<AccountStorePointer | undefined> {
  const record = await readPointerRecord(legacyPath)
  if (record?.schemaVersion === 2)
    throw new AccountMigrationError(
      `the account store moved to ${record.relocatedTo.legacyPath}; this operation does not follow a moved store`,
    )
  return record
}
/**
 * The anchor a forward leads to. The new anchor's pointer must publish
 * exactly the generation the forward names; anything else (no pointer, a
 * different generation, a second forward) refuses, because binding there
 * would either serve the wrong store or report "no accounts" and let a login
 * create a second store.
 */
async function forwardTarget(
  legacyPath: string,
  forward: AccountStoreForward,
): Promise<string> {
  const target = forward.relocatedTo.legacyPath
  const published = await readPointerRecord(target)
  if (published?.schemaVersion !== 1 || published.id !== forward.relocatedTo.id)
    throw new AccountMigrationError(
      `the forwarding pointer ${accountStorePointerPath(legacyPath)} names generation ${forward.relocatedTo.id}, which ${accountStorePointerPath(target)} does not publish`,
    )
  return target
}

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
export async function resolvePublishedAccountStorePaths(
  legacyPath: string,
): Promise<AccountStorePaths | undefined> {
  const pointer = await readPointer(legacyPath)
  if (!pointer) return undefined
  const paths = generationPaths(legacyPath, pointer.id)
  const journal = await readJournal(paths)
  if (!journal || journal.id !== pointer.id)
    throw new AccountMigrationError(
      'published generation has no matching complete journal',
    )
  return paths
}
export async function assertPublishedAccountStoreGeneration(
  paths: AccountStorePaths,
): Promise<void> {
  const current = await resolvePublishedAccountStorePaths(paths.legacyPath)
  if (!current || !isDeepStrictEqual(current, paths))
    throw new AccountMigrationError(
      'bound store generation is no longer published',
    )
}

/** Errors contain field paths and ordinals, never account values or secrets. */
export class AccountMigrationError extends Error {
  constructor(readonly reason: string) {
    super(`Account-store migration refused: ${reason}`)
    this.name = 'AccountMigrationError'
  }
}

export interface LegacyAccountManifest {
  /** Original source-account array index, retained so the surviving email winner keeps its original position. */
  ordinal: number
  refreshToken: string
  metadata: ProviderMetadata
  quota?: QuotaState
}

/** Stores the time used to discard expired legacy resets; restarts reuse that captured time. */
export interface LegacyMigrationManifest {
  /** sourceVersion is null only when no legacy JSON file existed, not when that file was version 4. */
  sourceVersion: 1 | 2 | 3 | 4 | null
  normalizationClock: number
  accounts: LegacyAccountManifest[]
  routing: RoutingSettings
  effectiveActiveIndex: number
}

const QUOTA_FIELDS = [
  'cachedQuotaAccountId',
  'cachedQuota',
  'cachedPerModelQuota',
  'cachedQuotaUpdatedAt',
] as const

function object(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AccountMigrationError(`${path} must be an object`)
  }
  if (
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  )
    throw new AccountMigrationError(`${path} is not a plain JSON object`)
  if (
    Object.getOwnPropertySymbols(value).length ||
    Object.getOwnPropertyNames(value).some((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      return (
        key === '__proto__' ||
        !descriptor?.enumerable ||
        !('value' in descriptor)
      )
    })
  )
    throw new AccountMigrationError(`${path} has unsafe JSON properties`)
  return value as Record<string, unknown>
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
function assertSerializableNumbers(value: unknown, depth = 0): void {
  if (depth > 128)
    throw new AccountMigrationError('source JSON exceeds safe nesting depth')
  if (
    typeof value === 'number' &&
    (!Number.isFinite(value) || Object.is(value, -0))
  )
    throw new AccountMigrationError(
      'source contains a numeric value the public JSON writer cannot retain losslessly',
    )
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value))
      assertSerializableNumbers(item, depth + 1)
  }
}

function legacyOptional(
  row: Record<string, unknown>,
  key: string,
  predicate: (value: unknown) => boolean,
  path: string,
): void {
  if (Object.hasOwn(row, key) && row[key] !== null && !predicate(row[key])) {
    throw new AccountMigrationError(`${path}.${key} has an invalid type`)
  }
}

function parseAccount(
  value: unknown,
  ordinal: number,
  version: number,
  clock: number,
): LegacyAccountManifest {
  const path = `accounts[${ordinal}]`
  const source = object(value, path)
  if (
    typeof source.refreshToken !== 'string' ||
    !source.refreshToken.trim().length
  ) {
    throw new AccountMigrationError(`${path}.refreshToken must be nonempty`)
  }
  const metadataRaw = { ...source }
  delete metadataRaw.refreshToken
  const quotaRaw: Record<string, unknown> = { schemaVersion: 1 }
  let hasQuota = false
  for (const key of QUOTA_FIELDS) {
    if (!Object.hasOwn(source, key)) continue
    hasQuota = true
    quotaRaw[key] = source[key]
    delete metadataRaw[key]
  }

  if (version === 1) {
    legacyOptional(source, 'isRateLimited', (v) => typeof v === 'boolean', path)
    legacyOptional(source, 'rateLimitResetTime', finite, path)
    delete metadataRaw.isRateLimited
    delete metadataRaw.rateLimitResetTime
  }
  // Validate the complete shape before normalization can discard old fields.
  const originalMetadata = decodeProviderMetadata(metadataRaw)
  const quota = hasQuota ? decodeQuotaState(quotaRaw) : undefined
  const normalized = encodeProviderMetadata(originalMetadata)
  if (version === 1) {
    if (
      source.isRateLimited &&
      finite(source.rateLimitResetTime) &&
      source.rateLimitResetTime > clock
    ) {
      if (originalMetadata.rateLimitResetTimes === null)
        throw new AccountMigrationError(
          `${path} has conflicting rate-limit encodings`,
        )
      const resets: JsonObject = { ...originalMetadata.rateLimitResetTimes }
      for (const key of ['claude', 'gemini-antigravity']) {
        if (
          Object.hasOwn(resets, key) &&
          resets[key] !== source.rateLimitResetTime
        )
          throw new AccountMigrationError(
            `${path} has conflicting rate-limit encodings`,
          )
        resets[key] = source.rateLimitResetTime
      }
      normalized.rateLimitResetTimes = resets
    }
  } else if (
    version === 2 &&
    originalMetadata.rateLimitResetTimes !== null &&
    originalMetadata.rateLimitResetTimes !== undefined
  ) {
    const resets: JsonObject = { ...originalMetadata.rateLimitResetTimes }
    const claude = resets.claude
    const gemini = resets.gemini
    delete resets.claude
    delete resets.gemini
    if (claude === null || (finite(claude) && claude > clock))
      resets.claude = claude
    if (gemini === null || (finite(gemini) && gemini > clock)) {
      if (
        Object.hasOwn(resets, 'gemini-antigravity') &&
        resets['gemini-antigravity'] !== gemini
      )
        throw new AccountMigrationError(
          `${path} has conflicting rate-limit encodings`,
        )
      resets['gemini-antigravity'] = gemini
    }
    normalized.rateLimitResetTimes = resets
  }
  if (version < 4) {
    delete normalized.fingerprint
    delete normalized.fingerprintHistory
  }
  const metadata = decodeProviderMetadata(normalized)
  return {
    ordinal,
    refreshToken: source.refreshToken,
    metadata,
    ...(quota === undefined ? {} : { quota }),
  }
}

function legacyRouting(source: Record<string, unknown>): RoutingSettings {
  const raw: Record<string, unknown> = { schemaVersion: 1 }
  const unknown: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (key === 'version' || key === 'accounts') continue
    if (key === 'activeIndex' || key === 'activeIndexByFamily') raw[key] = value
    else {
      if (
        [
          'refreshToken',
          'accessToken',
          'access',
          'refresh',
          'expires',
          'apiKey',
        ].includes(key)
      )
        throw new AccountMigrationError(
          'source-level credential field has no legacy account owner',
        )
      unknown[key] = value
    }
  }
  // legacySourceFields preserves unknown keys in legacy account JSON without
  // interpreting them as the migration's schemaVersion or selected-row references.
  if (Object.keys(unknown).length) raw.legacySourceFields = unknown
  return decodeRoutingSettings(raw)
}

/** Imports source JSON directly: a normal legacy save would normalize email/cursors and lose per-model quota, unknown fields and null/absent distinctions. */
export function parseLegacyAccountStorage(
  bytes: string,
  normalizationClock: number,
): LegacyMigrationManifest {
  if (!finite(normalizationClock) || Object.is(normalizationClock, -0)) {
    throw new AccountMigrationError(
      'normalization clock must be finite and JSON-roundtrippable',
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes)
  } catch {
    throw new AccountMigrationError('malformed source JSON')
  }
  assertSerializableNumbers(parsed)
  const source = object(parsed, 'source')
  const version = source.version
  if (version !== 1 && version !== 2 && version !== 3 && version !== 4) {
    throw new AccountMigrationError('unsupported source version')
  }
  if (!Array.isArray(source.accounts)) {
    throw new AccountMigrationError('source.accounts must be an array')
  }
  const parsedAccounts = source.accounts.map((row, index) => {
    try {
      return parseAccount(row, index, version, normalizationClock)
    } catch (error) {
      if (error instanceof AccountCodecError) {
        throw new AccountMigrationError(`accounts[${index}]: ${error.message}`)
      }
      throw error
    }
  })
  const winners = new Map<string, LegacyAccountManifest>()
  for (const row of parsedAccounts) {
    const email = row.metadata.email
    if (!email) continue
    const prior = winners.get(email)
    if (
      !prior ||
      row.metadata.lastUsed > prior.metadata.lastUsed ||
      (row.metadata.lastUsed === prior.metadata.lastUsed &&
        row.metadata.addedAt > prior.metadata.addedAt)
    ) {
      winners.set(email, row)
    }
  }
  const accounts = parsedAccounts.filter(
    (row) => !row.metadata.email || winners.get(row.metadata.email) === row,
  )
  const secrets = new Map<string, number>()
  for (const row of accounts) {
    const prior = secrets.get(row.refreshToken)
    if (prior !== undefined) {
      throw new AccountMigrationError(
        `duplicate refresh secret at ordinals ${prior}, ${row.ordinal}`,
      )
    }
    secrets.set(row.refreshToken, row.ordinal)
  }
  const routing = legacyRouting(source)
  const active = routing.activeIndex ?? 0
  const effectiveActiveIndex = accounts.length
    ? Math.max(0, Math.min(active, accounts.length - 1))
    : 0
  return {
    sourceVersion: version,
    normalizationClock,
    accounts,
    routing,
    effectiveActiveIndex,
  }
}

/** Builds v4 JSON from stored account fields, preserving unknown fields and distinguishing null from absence. */
export function exportLegacyAccountStorage(
  accounts: readonly LegacyAccountManifest[],
  routing: RoutingSettings,
): JsonObject {
  const out = encodeRoutingSettings(routing)
  delete out.schemaVersion
  delete out.activeRow
  delete out.activeRowByFamily
  const unknown = out.legacySourceFields
  delete out.legacySourceFields
  if (unknown !== undefined) {
    if (
      unknown === null ||
      typeof unknown !== 'object' ||
      Array.isArray(unknown)
    )
      throw new AccountMigrationError(
        'legacy source extension namespace is malformed',
      )
    for (const [key, value] of Object.entries(unknown)) out[key] = value
  }
  out.version = 4
  out.accounts = accounts.map((row) => {
    const result = encodeProviderMetadata(row.metadata)
    result.refreshToken = row.refreshToken
    if (row.quota !== undefined) {
      const quota = encodeQuotaState(row.quota)
      delete quota.schemaVersion
      for (const [key, value] of Object.entries(quota)) result[key] = value
    }
    return result
  })
  return out
}

/** Public @cortexkit/common-auth/store row fields used here; this interface implements no storage. */
export interface MigrationPoolRow {
  id: string
  type: 'oauth' | 'api'
  enabled: boolean
  identity?: string
  credentialEpoch?: number
  credential?:
    | {
        type: 'oauth'
        refresh: string
        access?: string
        expires?: number
        lastRefreshedAt?: number
      }
    | { type: 'api'; apiKey: string; baseURL: string }
  providerState?: unknown
  providerStateDropped?: 'uncovered' | 'invalid'
  quota?: unknown
  stamp?: AccountCredentialStamp
  candidate: boolean
  /** Public store rows must report hasEntry=true. Optional typing accepts the repository's smaller row interface, not missing runtime entries. */
  hasEntry?: boolean
  torn?: true
  unbound?: true
  invalid?: 'roster' | 'entry'
}

export interface MigrationPoolStore {
  read(): Promise<
    | { status: 'ready'; rows: MigrationPoolRow[] }
    | { status: 'pending-migration' }
    | {
        status: 'error'
        file: 'config' | 'state'
        reason: string
        kind?: string
      }
  >
  readSettings(): Promise<
    | {
        status: 'ready' | 'pending-migration'
        settings: Record<string, unknown>
      }
    | { status: 'error'; file: 'config' | 'state'; reason: string }
  >
  initialize(): Promise<{ status: 'initialized' | 'already-ready' }>
  add(
    input: {
      id: string
      credential: { type: 'oauth'; refresh: string }
      providerState: unknown
    },
    options?: { extraLocks?: readonly AccountLockSpec[] },
  ): Promise<{
    id: string
    outcome: 'added' | 'added-disabled' | 'completed' | 'rotated' | 'exists'
  }>
  disable(
    id: string,
    reason: string,
    options?: {
      attribution?: { credentialEpoch: number; identity?: string }
      extraLocks?: readonly AccountLockSpec[]
    },
  ): Promise<{ id: string }>
  enable(
    id: string,
    options?: {
      attribution?: { credentialEpoch: number; identity?: string }
      extraLocks?: readonly AccountLockSpec[]
    },
  ): Promise<{ id: string }>
  recordQuota(
    id: string,
    fence: { credentialEpoch: number; identity?: string },
    observation: unknown,
  ): Promise<void>
  reorder(ids: readonly string[]): Promise<{ ids: string[] }>
  remove(id: string): Promise<{ id: string; outcome: 'removed' | 'completed' }>
  updateSettings(
    mutator: (
      settings: Record<string, unknown>,
    ) => Record<string, unknown> | undefined,
  ): Promise<{ settings: Record<string, unknown> }>
}

export type MigrationPublicWriteStep =
  | 'before-config-write'
  | 'after-config-write'
  | 'before-state-write'
  | 'after-state-write'
export interface MigrationLease {
  assertOwned(): Promise<void>
}

export interface AccountMigrationModules {
  store: {
    readonly PoolOperationError: abstract new (
      ...args: never[]
    ) => Error & { readonly kind: string; readonly retryable: boolean }
    openPoolStore(options: {
      provider: string
      configPath: string
      statePath: string
      requireCredentialStamps: true
      now: () => number
      lockOptions?: { timeoutMs?: number }
      quota: typeof QUOTA_CODEC
      providerState: ConfiguredProviderStateCodec
      onStep?: (
        step: MigrationPublicWriteStep,
        info: { operation: string; rowId: string | undefined },
      ) => void | Promise<void>
    }): MigrationPoolStore
  }
  fs: {
    withLock<T>(
      target: string,
      options: {
        name: string
        ttlMs: number
        timeoutMs: number
        renew?: boolean
      },
      fn: (lease: MigrationLease) => Promise<T>,
    ): Promise<T>
    lockPathFor(target: string, name: string): string
    writeJsonAtomic(
      path: string,
      value: unknown,
      options?: {
        beforeRename?: () => Promise<void>
        stageName?: () => string
      },
    ): Promise<void>
    LockContentionError: abstract new (...args: never[]) => Error
    LockOwnershipError: abstract new (...args: never[]) => Error
  }
}
/** Generation binding and credential-serving admission use only public read/readSettings, accepting the repository's smaller module interface. */
export interface AccountStoreAdmissionModules {
  store: {
    openPoolStore(
      options: Omit<
        Parameters<AccountMigrationModules['store']['openPoolStore']>[0],
        'onStep'
      >,
    ): Pick<MigrationPoolStore, 'read' | 'readSettings'>
  }
}

export const ACCOUNT_MIGRATION_PHASES = [
  'capture',
  'build',
  'verify',
  'retire',
  'activate',
] as const
export type AccountMigrationPhase = (typeof ACCOUNT_MIGRATION_PHASES)[number]
/** ACCOUNT_MIGRATION_PHASES also supplies the allowed antigravityManagement.progress.step names for migration work. */
export const ACCOUNT_MIGRATION_MANAGEMENT_STEPS = ACCOUNT_MIGRATION_PHASES
export const ACCOUNT_STORE_GENERATION_SETTINGS_KEY = 'antigravityGeneration'
/**
 * Where a generation's accounts came from: a pool file (`file`), nothing
 * (`absent`, a fresh installation), or another store generation
 * (`generation`, a store moved to another anchor by copying its files).
 */
export type AccountMigrationSourceKind = 'file' | 'absent' | 'generation'
export interface AccountStoreGeneration {
  schemaVersion: 1
  id: string
  legacyPath: string
  storeDir: string
  sourceKind: AccountMigrationSourceKind
  initialManifestSha256: string
}
/** Identifies the published journal UUID in pool settings; account refresh/add/remove/reorder must preserve this generation identity. */
export function decodeAccountStoreGeneration(
  value: unknown,
): AccountStoreGeneration {
  const raw = exact(
    value,
    [
      'schemaVersion',
      'id',
      'legacyPath',
      'storeDir',
      'sourceKind',
      'initialManifestSha256',
    ],
    'generation',
  )
  if (
    raw.schemaVersion !== 1 ||
    typeof raw.legacyPath !== 'string' ||
    (raw.sourceKind !== 'file' &&
      raw.sourceKind !== 'absent' &&
      raw.sourceKind !== 'generation')
  )
    throw new AccountMigrationError('generation schema is invalid')
  const id = text(raw.id, UUID, 'generation id')
  const paths = generationPaths(raw.legacyPath, id)
  if (raw.storeDir !== paths.storeDir)
    throw new AccountMigrationError('generation successor association differs')
  return {
    schemaVersion: 1,
    id,
    legacyPath: paths.legacyPath,
    storeDir: paths.storeDir,
    sourceKind: raw.sourceKind,
    initialManifestSha256: text(
      raw.initialManifestSha256,
      SHA256,
      'generation manifest hash',
    ),
  }
}
function generationJson(
  journal: AccountMigrationJournal,
): AccountStoreGeneration {
  return {
    schemaVersion: 1,
    id: journal.id,
    legacyPath: journal.legacyPath,
    storeDir: journal.storeDir,
    sourceKind: journal.sourceKind,
    initialManifestSha256: digest(canonical(manifestJson(journal.manifest))),
  }
}

export interface MigrationVerification {
  manifestSha256: string
  configSha256: string
  stateSha256?: string
  statePresent: boolean
  durability:
    | 'posix-directory-synced'
    | 'windows-reopened-no-directory-power-loss-guarantee'
}

/** The active generation a moved store was copied from, as captured. */
export interface MigrationRelocationSource {
  /** The old anchor (pool-file path) whose pointer becomes the forward. */
  legacyPath: string
  /** The old generation's folder, derived from `legacyPath` and `journalId`. */
  storeDir: string
  /** The old generation's journal id, which is also its generation id. */
  journalId: string
  configSha256: string
  stateSha256?: string
  statePresent: boolean
}
/**
 * Evidence of a store move (`sourceKind: 'generation'`): what was copied,
 * the rows it held, and whether the old generation was already blocked by
 * a management record (`sourceTombstoned`) and its pointer replaced by a
 * forward to this generation (`sourceForwarded`).
 */
export interface MigrationRelocation {
  source: MigrationRelocationSource
  rows: string[]
  sourceTombstoned: boolean
  sourceForwarded: boolean
  /** A downgrade restored the original generation; its journal stays in the released format. */
  reversed?: true
  reverseSha256?: string
}

export interface MigrationRollback {
  id: string
  snapshotSha256: string
  exportSha256: string
  rows: string[]
  successorInactive: boolean
}

export interface AccountMigrationJournal {
  schemaVersion: 1
  id: string
  legacyPath: string
  storeDir: string
  status: 'pending' | 'active' | 'inactive'
  operation: 'migrate' | 'rollback'
  phase: AccountMigrationPhase
  sourceKind: AccountMigrationSourceKind
  sourceSha256?: string
  captureSha256?: string
  sourceAbsenceVerified?: true
  manifest: LegacyMigrationManifest
  /** Row IDs are saved before calling store.add and are never derived from an email address. */
  mapping: { id: string; ordinal: number }[]
  completedRows: string[]
  verification?: MigrationVerification
  retiredSha256?: string
  rollback?: MigrationRollback
  cancelled?: true
  relocation?: MigrationRelocation
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SHA256 = /^[0-9a-f]{64}$/

function exact(
  value: unknown,
  keys: readonly string[],
  path: string,
): Record<string, unknown> {
  const record = object(value, path)
  if (Object.keys(record).some((key) => !keys.includes(key))) {
    throw new AccountMigrationError(`${path} has unknown fields`)
  }
  return record
}
function text(value: unknown, pattern: RegExp, path: string): string {
  if (typeof value !== 'string' || !pattern.test(value))
    throw new AccountMigrationError(`${path} is invalid`)
  return value
}
function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value))
    throw new AccountMigrationError(`${path} must be an array`)
  if (
    Object.getOwnPropertySymbols(value).length ||
    Object.getOwnPropertyNames(value).length !== value.length + 1 ||
    Array.from({ length: value.length }, (_, index) =>
      Object.getOwnPropertyDescriptor(value, String(index)),
    ).some((descriptor) => !descriptor?.enumerable || !('value' in descriptor))
  )
    throw new AccountMigrationError(`${path} must be a dense plain JSON array`)
  return value
}
function integer(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || typeof value !== 'number' || value < 0)
    throw new AccountMigrationError(
      `${path} must be a nonnegative safe integer`,
    )
  return value
}
function digest(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`
  }
  const encoded = JSON.stringify(value)
  if (encoded === undefined)
    throw new AccountMigrationError('non-JSON journal value')
  return encoded
}
function manifestJson(manifest: LegacyMigrationManifest) {
  return {
    ...manifest,
    accounts: manifest.accounts.map((row) => ({
      ordinal: row.ordinal,
      refreshToken: row.refreshToken,
      metadata: encodeProviderMetadata(row.metadata),
      ...(row.quota === undefined
        ? {}
        : { quota: encodeQuotaState(row.quota) }),
    })),
    routing: encodeRoutingSettings(manifest.routing),
  }
}
function journalJson(journal: AccountMigrationJournal) {
  return { ...journal, manifest: manifestJson(journal.manifest) }
}

/** Validates saved journal fields as-is; it never reselects email winners or expires resets using a new time. */
export function decodeAccountMigrationJournal(
  value: unknown,
): AccountMigrationJournal {
  const raw = exact(
    value,
    [
      'schemaVersion',
      'id',
      'legacyPath',
      'storeDir',
      'status',
      'operation',
      'phase',
      'sourceKind',
      'sourceSha256',
      'captureSha256',
      'sourceAbsenceVerified',
      'manifest',
      'mapping',
      'completedRows',
      'verification',
      'retiredSha256',
      'rollback',
      'cancelled',
      'relocation',
    ],
    'journal',
  )
  if (raw.schemaVersion !== 1)
    throw new AccountMigrationError('unsupported journal schema')
  const id = text(raw.id, UUID, 'journal.id')
  if (typeof raw.legacyPath !== 'string')
    throw new AccountMigrationError('journal legacy path is invalid')
  const paths = generationPaths(raw.legacyPath, id)
  if (raw.storeDir !== paths.storeDir)
    throw new AccountMigrationError('journal successor association differs')
  const status = raw.status
  if (status !== 'pending' && status !== 'active' && status !== 'inactive')
    throw new AccountMigrationError('journal status is invalid')
  const operation = raw.operation
  if (operation !== 'migrate' && operation !== 'rollback')
    throw new AccountMigrationError('journal operation is invalid')
  const phase = ACCOUNT_MIGRATION_PHASES.find(
    (candidate) => candidate === raw.phase,
  )
  if (phase === undefined)
    throw new AccountMigrationError('journal phase is invalid')
  const sourceKind = raw.sourceKind
  if (
    sourceKind !== 'file' &&
    sourceKind !== 'absent' &&
    sourceKind !== 'generation'
  )
    throw new AccountMigrationError('journal source kind is invalid')
  // A moved store keeps the same two hashes as a pool-file source: its
  // snapshot of the old generation's files and its capture file.
  const sourceSha256 =
    sourceKind !== 'absent'
      ? text(raw.sourceSha256, SHA256, 'journal.sourceSha256')
      : undefined
  const captureSha256 =
    sourceKind !== 'absent'
      ? text(raw.captureSha256, SHA256, 'journal.captureSha256')
      : undefined
  if (sourceKind === 'absent' && Object.hasOwn(raw, 'captureSha256'))
    throw new AccountMigrationError(
      'absent source cannot claim a captured file snapshot',
    )
  if (sourceKind === 'absent' && Object.hasOwn(raw, 'sourceSha256'))
    throw new AccountMigrationError('absent source cannot claim a backup hash')
  if (
    Object.hasOwn(raw, 'sourceAbsenceVerified') &&
    (sourceKind !== 'absent' || raw.sourceAbsenceVerified !== true)
  )
    throw new AccountMigrationError('source absence association is invalid')
  const m = exact(
    raw.manifest,
    [
      'sourceVersion',
      'normalizationClock',
      'accounts',
      'routing',
      'effectiveActiveIndex',
    ],
    'manifest',
  )
  const sourceVersion = m.sourceVersion
  if (
    sourceVersion !== null &&
    sourceVersion !== 1 &&
    sourceVersion !== 2 &&
    sourceVersion !== 3 &&
    sourceVersion !== 4
  )
    throw new AccountMigrationError('manifest source version is invalid')
  if (
    (sourceKind === 'file' && sourceVersion === null) ||
    (sourceKind !== 'file' && sourceVersion !== null)
  )
    throw new AccountMigrationError('manifest version differs from source kind')
  if (!finite(m.normalizationClock) || !finite(m.effectiveActiveIndex))
    throw new AccountMigrationError('manifest clock or cursor is invalid')
  const accounts = list(m.accounts, 'manifest.accounts').map(
    (entry): LegacyAccountManifest => {
      const row = exact(
        entry,
        ['ordinal', 'refreshToken', 'metadata', 'quota'],
        'manifest row',
      )
      if (
        typeof row.refreshToken !== 'string' ||
        !row.refreshToken.trim().length
      )
        throw new AccountMigrationError('manifest refresh secret is empty')
      return {
        ordinal: integer(row.ordinal, 'manifest ordinal'),
        refreshToken: row.refreshToken,
        metadata: decodeProviderMetadata(row.metadata),
        ...(Object.hasOwn(row, 'quota')
          ? { quota: decodeQuotaState(row.quota) }
          : {}),
      }
    },
  )
  const ordinals = accounts.map((row) => row.ordinal)
  if (
    new Set(ordinals).size !== accounts.length ||
    ordinals.some(
      (ordinal, i) => i > 0 && ordinal <= (ordinals[i - 1] ?? -1),
    ) ||
    new Set(accounts.map((row) => row.refreshToken)).size !== accounts.length
  )
    throw new AccountMigrationError('manifest order or secrets are duplicated')
  const manifest: LegacyMigrationManifest = {
    sourceVersion,
    normalizationClock: m.normalizationClock,
    accounts,
    routing: decodeRoutingSettings(m.routing),
    effectiveActiveIndex: m.effectiveActiveIndex,
  }
  assertSerializableNumbers(manifestJson(manifest))
  if (
    sourceKind === 'absent' &&
    (accounts.length ||
      !isDeepStrictEqual(encodeRoutingSettings(manifest.routing), {
        schemaVersion: 1,
      }) ||
      manifest.effectiveActiveIndex !== 0)
  )
    throw new AccountMigrationError(
      'absent-source manifest must be explicitly empty with no invented cursors',
    )
  // A move copies the store's own files; its journal carries no rows and so
  // no refresh token. The moved rows are listed in `relocation.rows`.
  if (
    sourceKind === 'generation' &&
    (accounts.length ||
      !isDeepStrictEqual(encodeRoutingSettings(manifest.routing), {
        schemaVersion: 1,
      }) ||
      manifest.effectiveActiveIndex !== 0)
  )
    throw new AccountMigrationError(
      'moved-store manifest must be explicitly empty',
    )
  const effective = accounts.length
    ? Math.max(
        0,
        Math.min(manifest.routing.activeIndex ?? 0, accounts.length - 1),
      )
    : 0
  if (effective !== manifest.effectiveActiveIndex)
    throw new AccountMigrationError('manifest effective cursor differs')
  const mapping = list(raw.mapping, 'mapping').map((entry) => {
    const row = exact(entry, ['id', 'ordinal'], 'mapping row')
    return {
      id: text(row.id, UUID, 'mapping id'),
      ordinal: integer(row.ordinal, 'mapping ordinal'),
    }
  })
  if (
    mapping.length !== accounts.length ||
    new Set(mapping.map((row) => row.id)).size !== mapping.length ||
    mapping.some((row, i) => row.ordinal !== accounts[i]?.ordinal)
  )
    throw new AccountMigrationError('mapping differs from full manifest order')
  const completedRows = list(raw.completedRows, 'completedRows').map((entry) =>
    text(entry, UUID, 'completed row'),
  )
  if (
    new Set(completedRows).size !== completedRows.length ||
    completedRows.some((row) => !mapping.some((mapped) => mapped.id === row))
  )
    throw new AccountMigrationError(
      'completed rows do not belong to this journal',
    )
  if (completedRows.some((id, index) => id !== mapping[index]?.id))
    throw new AccountMigrationError(
      'completed rows are not the captured prefix order',
    )
  let verification: MigrationVerification | undefined
  if (Object.hasOwn(raw, 'verification')) {
    const v = exact(
      raw.verification,
      [
        'manifestSha256',
        'configSha256',
        'stateSha256',
        'statePresent',
        'durability',
      ],
      'verification',
    )
    if (typeof v.statePresent !== 'boolean')
      throw new AccountMigrationError('state presence encoding is invalid')
    if (!v.statePresent && Object.hasOwn(v, 'stateSha256'))
      throw new AccountMigrationError(
        'absent successor state cannot claim a file hash',
      )
    if (
      v.durability !== 'posix-directory-synced' &&
      v.durability !== 'windows-reopened-no-directory-power-loss-guarantee'
    )
      throw new AccountMigrationError('verification durability is invalid')
    verification = {
      manifestSha256: text(v.manifestSha256, SHA256, 'manifest hash'),
      configSha256: text(v.configSha256, SHA256, 'config hash'),
      ...(v.statePresent
        ? { stateSha256: text(v.stateSha256, SHA256, 'state hash') }
        : {}),
      statePresent: v.statePresent,
      durability: v.durability,
    }
    if (
      verification.manifestSha256 !== digest(canonical(manifestJson(manifest)))
    )
      throw new AccountMigrationError(
        'verification is not associated with the complete manifest',
      )
  }
  const retiredSha256 = Object.hasOwn(raw, 'retiredSha256')
    ? text(raw.retiredSha256, SHA256, 'retired hash')
    : undefined
  if (sourceKind === 'absent' && retiredSha256 !== undefined)
    throw new AccountMigrationError('absent source cannot claim retired bytes')
  if (retiredSha256 !== undefined && retiredSha256 !== sourceSha256)
    throw new AccountMigrationError(
      'retired bytes are not associated with source',
    )
  const relocation = decodeRelocation(raw, sourceKind, paths.legacyPath)
  if (sourceKind === 'generation') {
    // The moved store's retirement is the forward at the old anchor, not a
    // retired pool-file copy or a checked absence.
    if (retiredSha256 !== undefined)
      throw new AccountMigrationError(
        'moved source cannot claim retired pool-file bytes',
      )
    if (relocation === undefined)
      throw new AccountMigrationError(
        'moved source lacks its relocation evidence',
      )
    if (operation === 'rollback')
      throw new AccountMigrationError(
        'a moved account store is not rolled back; move it back first with `antigravity-auth store relocate --back --offline`',
      )
    if (relocation.sourceForwarded && !relocation.sourceTombstoned)
      throw new AccountMigrationError(
        'source forward precedes its management tombstone',
      )
    if (
      (relocation.sourceTombstoned || relocation.sourceForwarded) &&
      (!verification || (phase !== 'retire' && phase !== 'activate'))
    )
      throw new AccountMigrationError(
        'source tombstone or forward precedes durable verification',
      )
    if (status === 'active' && !relocation.sourceForwarded)
      throw new AccountMigrationError(
        'active moved store lacks its source forward',
      )
    if (phase === 'activate' && !relocation.sourceForwarded)
      throw new AccountMigrationError(
        'moved-store activation lacks its source forward',
      )
  }
  // What retired the source: the retired pool-file copy, the checked
  // absence of a pool file, or the forward that replaced the old pointer.
  const retirementRecorded =
    sourceKind === 'file'
      ? retiredSha256 !== undefined
      : sourceKind === 'absent'
        ? raw.sourceAbsenceVerified === true
        : relocation?.sourceForwarded === true
  let rollback: MigrationRollback | undefined
  if (Object.hasOwn(raw, 'rollback')) {
    const r = exact(
      raw.rollback,
      ['id', 'snapshotSha256', 'exportSha256', 'rows', 'successorInactive'],
      'rollback',
    )
    const rows = list(r.rows, 'rollback rows').map((id) =>
      text(id, UUID, 'rollback row id'),
    )
    if (
      new Set(rows).size !== rows.length ||
      typeof r.successorInactive !== 'boolean'
    )
      throw new AccountMigrationError(
        'rollback rows or inactive flag is invalid',
      )
    rollback = {
      id: text(r.id, UUID, 'rollback id'),
      snapshotSha256: text(r.snapshotSha256, SHA256, 'snapshot hash'),
      exportSha256: text(r.exportSha256, SHA256, 'export hash'),
      rows,
      successorInactive: r.successorInactive,
    }
  }
  if (Object.hasOwn(raw, 'cancelled') && raw.cancelled !== true)
    throw new AccountMigrationError('cancellation flag is invalid')
  const cancelled = raw.cancelled === true
  if (
    cancelled &&
    (status === 'active' ||
      (sourceKind === 'generation'
        ? operation !== 'migrate' ||
          relocation?.sourceForwarded === true ||
          phase === 'activate'
        : operation !== 'rollback' ||
          (status === 'inactive' && phase !== 'activate')) ||
      rollback !== undefined ||
      retiredSha256 !== undefined)
  )
    throw new AccountMigrationError('invalid pre-retirement cancellation')
  if (
    (phase === 'retire' || phase === 'activate' || status === 'active') &&
    !cancelled &&
    verification === undefined
  )
    throw new AccountMigrationError(
      'retirement lacks durable full-row verification',
    )
  if (
    operation === 'migrate' &&
    verification !== undefined &&
    completedRows.length !== mapping.length
  )
    throw new AccountMigrationError(
      'verification acknowledged an incomplete import',
    )
  if (
    operation === 'migrate' &&
    (retiredSha256 !== undefined || raw.sourceAbsenceVerified === true) &&
    (!verification || (phase !== 'retire' && phase !== 'activate'))
  )
    throw new AccountMigrationError(
      'retirement association precedes durable verification',
    )
  if (operation === 'migrate' && phase === 'activate' && !retirementRecorded)
    throw new AccountMigrationError(
      'activation lacks its actual source retirement association',
    )
  if (
    status === 'active' &&
    (operation !== 'migrate' ||
      phase !== 'activate' ||
      !retirementRecorded ||
      rollback !== undefined ||
      cancelled)
  )
    throw new AccountMigrationError('active receipt is incomplete')
  if (operation === 'rollback' && rollback === undefined && !cancelled)
    throw new AccountMigrationError(
      'rollback lacks its current-credential snapshot',
    )
  if (
    operation === 'rollback' &&
    !cancelled &&
    (verification === undefined || !retirementRecorded)
  )
    throw new AccountMigrationError(
      'rollback lacks the original verified retirement',
    )
  if (
    status === 'inactive' &&
    !cancelled &&
    (operation !== 'rollback' || phase !== 'activate' || rollback === undefined)
  )
    throw new AccountMigrationError(
      'inactive receipt lacks a completed rollback',
    )
  if (
    operation === 'rollback' &&
    (phase === 'activate' || status === 'inactive') &&
    !cancelled &&
    !rollback?.successorInactive
  )
    throw new AccountMigrationError(
      'rollback restoration preceded successor inactivity',
    )
  return {
    schemaVersion: 1,
    id,
    legacyPath: paths.legacyPath,
    storeDir: paths.storeDir,
    status,
    operation,
    phase,
    sourceKind,
    ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
    ...(captureSha256 === undefined ? {} : { captureSha256 }),
    ...(raw.sourceAbsenceVerified === true
      ? { sourceAbsenceVerified: true }
      : {}),
    manifest,
    mapping,
    completedRows,
    ...(verification === undefined ? {} : { verification }),
    ...(retiredSha256 === undefined ? {} : { retiredSha256 }),
    ...(rollback === undefined ? {} : { rollback }),
    ...(cancelled ? { cancelled: true } : {}),
    ...(relocation === undefined ? {} : { relocation }),
  }
}

/** Decodes `relocation`, which only a moved store's journal may carry. */
function decodeRelocation(
  raw: Record<string, unknown>,
  sourceKind: AccountMigrationSourceKind,
  legacyPath: string,
): MigrationRelocation | undefined {
  if (!Object.hasOwn(raw, 'relocation')) return undefined
  if (sourceKind !== 'generation')
    throw new AccountMigrationError(
      'only a moved store records relocation evidence',
    )
  const r = exact(
    raw.relocation,
    [
      'source',
      'rows',
      'sourceTombstoned',
      'sourceForwarded',
      'reversed',
      'reverseSha256',
    ],
    'relocation',
  )
  const s = exact(
    r.source,
    [
      'legacyPath',
      'storeDir',
      'journalId',
      'configSha256',
      'stateSha256',
      'statePresent',
    ],
    'relocation source',
  )
  if (typeof s.legacyPath !== 'string')
    throw new AccountMigrationError('relocation source path is invalid')
  const journalId = text(s.journalId, UUID, 'relocation source journal')
  const source = generationPaths(s.legacyPath, journalId)
  if (s.storeDir !== source.storeDir)
    throw new AccountMigrationError('relocation source association differs')
  if (sameFilesystemPath(source.legacyPath, legacyPath))
    throw new AccountMigrationError(
      'relocation source and target share one anchor',
    )
  if (typeof s.statePresent !== 'boolean')
    throw new AccountMigrationError('relocation state presence is invalid')
  if (!s.statePresent && Object.hasOwn(s, 'stateSha256'))
    throw new AccountMigrationError(
      'absent source state cannot claim a file hash',
    )
  const rows = list(r.rows, 'relocation rows').map((id) =>
    text(id, UUID, 'relocation row id'),
  )
  if (new Set(rows).size !== rows.length)
    throw new AccountMigrationError('relocation rows are duplicated')
  if (
    typeof r.sourceTombstoned !== 'boolean' ||
    typeof r.sourceForwarded !== 'boolean'
  )
    throw new AccountMigrationError('relocation progress flags are invalid')
  if (
    Object.hasOwn(r, 'reversed') &&
    (r.reversed !== true || raw.status !== 'active' || !r.sourceForwarded)
  )
    throw new AccountMigrationError(
      'reverse lacks an active forwarded generation',
    )
  if (Object.hasOwn(r, 'reverseSha256') !== (r.reversed === true))
    throw new AccountMigrationError(
      'reverse snapshot association is incomplete',
    )
  return {
    source: {
      legacyPath: source.legacyPath,
      storeDir: source.storeDir,
      journalId,
      configSha256: text(s.configSha256, SHA256, 'relocation config hash'),
      ...(s.statePresent
        ? { stateSha256: text(s.stateSha256, SHA256, 'relocation state hash') }
        : {}),
      statePresent: s.statePresent,
    },
    rows,
    sourceTombstoned: r.sourceTombstoned,
    sourceForwarded: r.sourceForwarded,
    ...(r.reversed === true
      ? {
          reversed: true,
          reverseSha256: text(r.reverseSha256, SHA256, 'reverse snapshot hash'),
        }
      : {}),
  }
}

export interface AccountMigrationOptions {
  legacyPath: string
  /** Caller acknowledgment that concurrent Antigravity writers and timers were stopped before migration/rollback; it is not a process-liveness probe. */
  offline: { processesStopped: true }
  now: () => number
  /** Awaited observation of actual durable phase/public-write boundaries for crash tests, never a replacement store or filesystem implementation. */
  onBoundary?: (boundary: string) => void | Promise<void>
}
type MigrationPhaseOptions = Pick<AccountMigrationOptions, 'now' | 'onBoundary'>
export interface AccountMigrationReceipt {
  id: string
  status: 'active' | 'inactive'
  legacyPath: string
  storeDir: string
  sourceKind: AccountMigrationSourceKind
  durability: MigrationVerification['durability']
  restartRequired: boolean
}
export type AccountMigrationOutcome =
  | { status: 'completed'; receipt: AccountMigrationReceipt }
  | { status: 'pending'; reason: 'lock-contention' | 'ownership-lost' }

function pendingLockFailure(
  modules: AccountMigrationModules,
  error: unknown,
): Extract<AccountMigrationOutcome, { status: 'pending' }> | undefined {
  if (error instanceof modules.fs.LockContentionError)
    return { status: 'pending', reason: 'lock-contention' }
  if (error instanceof modules.fs.LockOwnershipError)
    return { status: 'pending', reason: 'ownership-lost' }
  if (error instanceof modules.store.PoolOperationError && error.retryable) {
    if (error.kind === 'lock-contention')
      return { status: 'pending', reason: 'lock-contention' }
    if (error.kind === 'lock-ownership')
      return { status: 'pending', reason: 'ownership-lost' }
  }
  return undefined
}

function errno(error: unknown): string | undefined {
  return error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined
}
function sameFilesystemPath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (errno(error) === 'ENOENT') return false
    throw error
  }
}
function privateMode(mode: number, expected: number): void {
  // Windows may ignore mode bits. They are attempted on creation but do not
  // prove DACL privacy; operators must secure their custom directory's ACLs.
  if (process.platform !== 'win32' && (mode & 0o777) !== expected)
    throw new AccountMigrationError(
      'insecure POSIX file or directory permissions',
    )
}
async function privateDirectory(path: string): Promise<void> {
  try {
    if (windowsPrivateFiles) await createPrivateDirectoryExclusive(path)
    else await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if (errno(error) !== 'EEXIST') throw error
  }
  const stat = await lstat(path)
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new AccountMigrationError(
      'successor directory is not a regular directory',
    )
  privateMode(stat.mode, 0o700)
  if (windowsPrivateFiles) await verifySafeDirectory(path)
  if (!sameFilesystemPath(await realpath(path), path))
    throw new AccountMigrationError(
      'successor directory traverses a symbolic link',
    )
}
async function prepareDirectories(paths: AccountStorePaths): Promise<void> {
  if (
    !sameFilesystemPath(
      await realpath(dirname(paths.legacyPath)),
      dirname(paths.legacyPath),
    )
  )
    throw new AccountMigrationError('legacy parent traverses a symbolic link')
  for (const path of [
    paths.storeDir,
    paths.backupsDir,
    paths.retiredDir,
    paths.transfersDir,
  ])
    await privateDirectory(path)
}
async function secureRead(path: string): Promise<Buffer> {
  if (!sameFilesystemPath(await realpath(dirname(path)), dirname(path)))
    throw new AccountMigrationError('file path traverses a symbolic link')
  const before = await lstat(path)
  if (!before.isFile() || before.isSymbolicLink())
    throw new AccountMigrationError(
      'credential-bearing path is not a regular file',
    )
  privateMode(before.mode, 0o600)
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const opened = await handle.stat()
    if (
      !opened.isFile() ||
      before.dev !== opened.dev ||
      before.ino !== opened.ino
    )
      throw new AccountMigrationError('file identity changed while opening')
    const bytes = await handle.readFile()
    const after = await lstat(path)
    if (
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.isSymbolicLink()
    )
      throw new AccountMigrationError('file identity changed while reading')
    return bytes
  } finally {
    await handle.close()
  }
}
function jsonBytes(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new AccountMigrationError('malformed or non-UTF8 durable JSON')
  }
}
async function syncFile(
  path: string,
  boundary?: AccountMigrationOptions['onBoundary'],
  role = 'recovery-copy',
): Promise<void> {
  if (boundary) await boundary(`before-file-sync:${role}`)
  await secureRead(path)
  // Windows FlushFileBuffers requires write access even when no bytes change.
  const access =
    process.platform === 'win32' ? constants.O_RDWR : constants.O_RDONLY
  const handle = await open(path, access | constants.O_NOFOLLOW)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
  await secureRead(path)
  if (boundary) await boundary(`after-file-sync:${role}`)
}
export function accountMigrationDurability(
  platform: NodeJS.Platform = process.platform,
): MigrationVerification['durability'] {
  return platform === 'win32'
    ? 'windows-reopened-no-directory-power-loss-guarantee'
    : 'posix-directory-synced'
}
async function syncDirectory(
  path: string,
  boundary?: AccountMigrationOptions['onBoundary'],
): Promise<void> {
  if (process.platform === 'win32') return
  await boundary?.('before-directory-sync')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
  await boundary?.('after-directory-sync')
}
async function exclusiveBytes(
  path: string,
  bytes: Buffer,
  expectedHash: string,
  boundary?: AccountMigrationOptions['onBoundary'],
  pointerStage = false,
  role = 'recovery-copy',
): Promise<void> {
  if (boundary) await boundary(`before-exclusive-write:${role}`)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    if (windowsPrivateFiles) {
      // The backend accepts Uint8Array, although the embedded declaration only
      // lists strings. Preserve native JSON bytes without a UTF-8 round trip.
      const createBytes = createPrivateBytes as (
        path: string,
        bytes: string | Uint8Array,
      ) => Promise<void>
      await createBytes(path, bytes)
    } else handle = await open(path, 'wx', 0o600)
  } catch (error) {
    if (errno(error) !== 'EEXIST') throw error
  }
  if (handle !== undefined) {
    try {
      await handle.writeFile(bytes)
      if (boundary) await boundary(`before-file-sync:${role}`)
      await handle.sync()
      if (boundary) await boundary(`after-file-sync:${role}`)
    } finally {
      await handle.close()
    }
  }
  // Reuse a backup, retired copy or export stage only after comparing reopened
  // bytes, expected SHA256 and restrictive mode; a matching filename is insufficient.
  const reopened = await secureRead(path)
  if (digest(reopened) !== expectedHash || !reopened.equals(bytes))
    throw new AccountMigrationError('exclusive backup or recovery copy differs')
  // A new POSIX pointer stage was synced through its write handle. A stage the
  // Windows private writer created has no handle here, so it is synced like
  // reused stages and every backup, bootstrap, retired and export copy.
  if (handle === undefined || !pointerStage)
    await syncFile(path, boundary, role)
  await syncDirectory(dirname(path), boundary)
  if (boundary) await boundary(`after-exclusive-write:${role}`)
}
async function readJournal(
  paths: AccountStorePaths,
): Promise<AccountMigrationJournal | undefined> {
  if (!(await exists(paths.storeDir))) return undefined
  const directory = await lstat(paths.storeDir)
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    !sameFilesystemPath(await realpath(paths.storeDir), paths.storeDir)
  )
    throw new AccountMigrationError(
      'journal directory is an alias or non-directory',
    )
  privateMode(directory.mode, 0o700)
  if (!(await exists(paths.migrationPath))) return undefined
  const journal = decodeAccountMigrationJournal(
    jsonBytes(await secureRead(paths.migrationPath)),
  )
  if (
    journal.legacyPath !== paths.legacyPath ||
    journal.storeDir !== paths.storeDir
  )
    throw new AccountMigrationError('journal belongs to another source')
  return journal
}
async function saveJournal(
  modules: AccountMigrationModules,
  paths: AccountStorePaths,
  lease: MigrationLease,
  journal: AccountMigrationJournal,
  initial: boolean | string = false,
  boundary?: AccountMigrationOptions['onBoundary'],
): Promise<void> {
  if (boundary) await boundary('before-journal-write')
  decodeAccountMigrationJournal(journalJson(journal))
  const stage = journal.id
  const journalTemp = `${paths.migrationPath}.${stage}.tmp`
  if (await exists(journalTemp)) {
    const current = await readJournal(paths)
    if (current?.id !== journal.id)
      throw new AccountMigrationError(
        'journal staging file has no durable generation owner',
      )
    await secureRead(journalTemp)
    await lease.assertOwned()
    await unlink(journalTemp)
  }
  await lease.assertOwned()
  await modules.fs.writeJsonAtomic(paths.migrationPath, journalJson(journal), {
    stageName: () => stage,
    beforeRename: async () => {
      await lease.assertOwned()
      const current = await readJournal(paths)
      const owned =
        typeof initial === 'string'
          ? current?.id === initial && current.status === 'inactive'
          : initial
            ? current === undefined
            : current?.id === journal.id
      if (!owned)
        throw new AccountMigrationError(
          'journal ownership changed before write',
        )
      await syncFile(
        `${paths.migrationPath}.${stage}.tmp`,
        boundary,
        'journal-stage',
      )
      await lease.assertOwned()
    },
  })
  await syncFile(paths.migrationPath, boundary, 'journal')
  await syncDirectory(paths.storeDir, boundary)
  const reopened = await readJournal(paths)
  if (
    !reopened ||
    !isDeepStrictEqual(journalJson(reopened), journalJson(journal))
  )
    throw new AccountMigrationError('journal readback differs')
  await lease.assertOwned()
  if (boundary) await boundary('after-journal-write')
}
function openMigrationStore(
  modules: AccountMigrationModules,
  paths: AccountStorePaths,
  now: () => number,
  onStep?: (
    step: MigrationPublicWriteStep,
    info: { operation: string; rowId: string | undefined },
  ) => void | Promise<void>,
): MigrationPoolStore {
  return modules.store.openPoolStore({
    provider: ACCOUNT_STORE_PROVIDER,
    configPath: paths.configPath,
    statePath: paths.statePath,
    quota: QUOTA_CODEC,
    providerState: {
      validate: isValidProviderState,
      credentialBound: providerStateCredentialBound,
      merge(previous, incoming) {
        // A retry may finish a credential written before its roster row. Recorded
        // and incoming provider state must be identical; differences do not authorize
        // combining metadata or overwriting another credential context.
        if (!isDeepStrictEqual(previous, incoming))
          throw new AccountMigrationError(
            'retry provider state differs from captured manifest',
          )
        return incoming
      },
      onReplace() {
        throw new AccountMigrationError(
          'offline migration never replaces a credential',
        )
      },
    },
    requireCredentialStamps: true,
    now,
    lockOptions: { timeoutMs: 2_000 },
    ...(onStep === undefined ? {} : { onStep }),
  })
}
async function rowsOf(
  store: Pick<MigrationPoolStore, 'read'>,
): Promise<MigrationPoolRow[]> {
  const read = await store.read()
  if (read.status === 'error' && read.kind === 'snapshot-contended')
    throw new AccountStoreBusyError()
  if (read.status !== 'ready')
    throw new AccountMigrationError('successor is not a ready public store')
  return read.rows
}
async function settingsOf(
  store: Pick<MigrationPoolStore, 'readSettings'>,
): Promise<Record<string, unknown>> {
  const read = await store.readSettings()
  if (read.status !== 'ready')
    throw new AccountMigrationError('successor settings are not ready')
  return read.settings
}
function rowRef(row: MigrationPoolRow): RowRef {
  const epoch = row.credentialEpoch ?? 1
  if (!Number.isSafeInteger(epoch) || epoch < 1)
    throw new AccountMigrationError('invalid credential epoch')
  return {
    id: row.id,
    credentialEpoch: epoch,
    ...(row.identity === undefined ? {} : { identity: row.identity }),
  }
}
function healthyRow(row: MigrationPoolRow, allowTorn = false): void {
  if (
    row.type !== 'oauth' ||
    row.credential?.type !== 'oauth' ||
    !row.credential.refresh.length ||
    row.hasEntry !== true ||
    row.stamp !== 'bound' ||
    (row.torn && !allowTorn) ||
    row.unbound ||
    row.invalid ||
    row.providerStateDropped ||
    row.providerState === undefined ||
    (row.enabled && !row.candidate && !(allowTorn && row.torn))
  )
    throw new AccountMigrationError(
      'successor row is missing, unbound, invalid, torn or dropped',
    )
  rowRef(row)
  decodeProviderState(row.providerState)
  if (row.quota !== undefined) decodeQuotaState(row.quota)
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
async function verifyCopies(
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
  retired: boolean,
): Promise<void> {
  if (journal.sourceKind === 'absent') return
  const backup = await secureRead(
    join(paths.backupsDir, `${journal.sourceSha256}.json`),
  )
  if (digest(backup) !== journal.sourceSha256)
    throw new AccountMigrationError('backup independent digest differs')
  const capture = await secureRead(
    join(paths.transfersDir, `${journal.id}.capture.json`),
  )
  if (
    digest(capture) !== journal.captureSha256 ||
    !isDeepStrictEqual(jsonBytes(capture), captureJson(journal))
  )
    throw new AccountMigrationError(
      'journal differs from its exclusive capture snapshot',
    )
  if (journal.sourceKind === 'generation')
    return verifyRelocationSnapshot(backup, journal)
  // Original backup JSON and the captured time reproduce the expected import.
  // Compare that value with the journal without changing its selected rows, clock,
  // source positions or UUID mapping.
  const expected = parseLegacyAccountStorage(
    new TextDecoder('utf-8', { fatal: true }).decode(backup),
    journal.manifest.normalizationClock,
  )
  if (
    !isDeepStrictEqual(manifestJson(expected), manifestJson(journal.manifest))
  )
    throw new AccountMigrationError(
      'captured manifest differs from its verified original source',
    )
  if (retired) {
    const bytes = await secureRead(join(paths.retiredDir, `${journal.id}.json`))
    if (!bytes.equals(backup) || digest(bytes) !== journal.retiredSha256)
      throw new AccountMigrationError(
        'retired copy and backup association differs',
      )
  }
}
function captureJson(journal: AccountMigrationJournal) {
  return {
    schemaVersion: 1,
    id: journal.id,
    legacyPath: journal.legacyPath,
    storeDir: journal.storeDir,
    sourceKind: journal.sourceKind,
    sourceSha256: journal.sourceSha256,
    manifest: manifestJson(journal.manifest),
    mapping: journal.mapping,
    ...(journal.relocation === undefined
      ? {}
      : { relocation: { source: journal.relocation.source } }),
  }
}
/**
 * The bytes a store move copied: the old generation's `config.json`,
 * `state.json` (when it existed) and `migration.json`, base64-encoded. Its
 * SHA-256 is the moved journal's `sourceSha256` and it is kept as
 * `backups/<sourceSha256>.json` in the new generation.
 */
export interface RelocationSnapshot {
  config: Buffer
  state?: Buffer
  journal: Buffer
}
function base64Bytes(value: unknown, path: string): Buffer {
  if (typeof value !== 'string')
    throw new AccountMigrationError(`${path} is invalid`)
  const bytes = Buffer.from(value, 'base64')
  // Only canonical base64 round-trips; anything else could hide extra bytes.
  if (bytes.toString('base64') !== value)
    throw new AccountMigrationError(`${path} is not canonical base64`)
  return bytes
}
export function decodeRelocationSnapshot(value: unknown): RelocationSnapshot {
  const raw = exact(value, ['config', 'state', 'journal'], 'moved snapshot')
  return {
    config: base64Bytes(raw.config, 'moved snapshot config'),
    ...(Object.hasOwn(raw, 'state')
      ? { state: base64Bytes(raw.state, 'moved snapshot state') }
      : {}),
    journal: base64Bytes(raw.journal, 'moved snapshot journal'),
  }
}
/**
 * Ties a moved store's source snapshot to its journal: the copied files hash
 * to `relocation.source`, the copied journal is the active source generation
 * it names, and the copied config carries that generation's own settings
 * key. The live old generation is not compared: it gains a management
 * tombstone after the copy, and it is no longer served.
 *
 * Binding a copy at another anchor is sound because the store's files hold
 * no location. The common-auth "Store portability" contract (common-auth
 * `docs/adoption-inventory.md` at 672f6265, pinned by its
 * `test/store/store-portability.test.ts`) states that `config.json` and
 * `state.json` record no path, folder or file identity, or host identity,
 * and that a byte copy of both taken under the store's save locks opens
 * elsewhere as the same pool. Lock and sidecar files are not part of that
 * contract, and neither is any in-memory state kept by the process that
 * opened the old files; nothing here relies on either.
 */
function verifyRelocationSnapshot(
  backup: Buffer,
  journal: AccountMigrationJournal,
): void {
  const source = journal.relocation?.source
  if (source === undefined)
    throw new AccountMigrationError(
      'moved source lacks its relocation evidence',
    )
  const snapshot = decodeRelocationSnapshot(jsonBytes(backup))
  if (
    digest(snapshot.config) !== source.configSha256 ||
    (snapshot.state !== undefined) !== source.statePresent ||
    (snapshot.state !== undefined &&
      digest(snapshot.state) !== source.stateSha256)
  )
    throw new AccountMigrationError(
      'moved source snapshot differs from its recorded hashes',
    )
  const copied = decodeAccountMigrationJournal(jsonBytes(snapshot.journal))
  if (
    copied.id !== source.journalId ||
    copied.legacyPath !== source.legacyPath ||
    copied.storeDir !== source.storeDir ||
    copied.status !== 'active'
  )
    throw new AccountMigrationError(
      'moved source snapshot is not the active source generation',
    )
  const config = object(jsonBytes(snapshot.config), 'moved source config')
  if (
    !isDeepStrictEqual(
      decodeAccountStoreGeneration(
        config[ACCOUNT_STORE_GENERATION_SETTINGS_KEY],
      ),
      generationJson(copied),
    )
  )
    throw new AccountMigrationError(
      'moved source snapshot belongs to another generation',
    )
}
async function synchronizedSnapshot(
  paths: AccountStorePaths,
  boundary?: AccountMigrationOptions['onBoundary'],
): Promise<{ config: Buffer; state?: Buffer }> {
  await syncFile(paths.configPath, boundary, 'config')
  const statePresent = await exists(paths.statePath)
  if (statePresent) await syncFile(paths.statePath, boundary, 'state')
  await syncDirectory(paths.storeDir, boundary)
  return {
    config: await secureRead(paths.configPath),
    ...(statePresent ? { state: await secureRead(paths.statePath) } : {}),
  }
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
async function management(
  store: MigrationPoolStore,
  journal: AccountMigrationJournal,
  clear = false,
): Promise<void> {
  const targets =
    journal.relocation?.rows ??
    journal.rollback?.rows ??
    journal.mapping.map((row) => row.id)
  await store.updateSettings((settings) => {
    const prior = settings[MANAGEMENT_SETTINGS_KEY]
    if (prior !== undefined) {
      const p = object(prior, 'management')
      if (
        p.id !== journal.id ||
        p.kind !== 'migration' ||
        !isDeepStrictEqual(p.targets, targets)
      )
        throw new AccountMigrationError(
          'management settings belong to another operation',
        )
    }
    if (clear) delete settings[MANAGEMENT_SETTINGS_KEY]
    else
      settings[MANAGEMENT_SETTINGS_KEY] = {
        id: journal.id,
        kind: 'migration',
        targets,
        progress: {
          step: journal.phase,
          completedTargets:
            journal.operation === 'rollback' ? [] : journal.completedRows,
        },
      }
    return settings
  })
}
function receipt(journal: AccountMigrationJournal): AccountMigrationReceipt {
  if (journal.status === 'pending')
    throw new AccountMigrationError('pending journal has no serving receipt')
  return {
    id: journal.id,
    status: journal.status,
    legacyPath: journal.legacyPath,
    storeDir: journal.storeDir,
    sourceKind: journal.sourceKind,
    durability:
      journal.verification?.durability ?? accountMigrationDurability(),
    restartRequired:
      journal.sourceKind !== 'absent' || journal.operation === 'rollback',
  }
}
// Quota saves are coalesced, so a few immediate snapshots normally converge.
// Bound the work instead of taking exclusive save locks on a request path.
const ADMISSION_SNAPSHOT_ATTEMPTS = 3

export class AccountStoreBusyError extends Error {
  readonly retryable = true
  constructor() {
    super('The Antigravity account store is busy. Try again in a moment.')
    this.name = 'AccountStoreBusyError'
  }
}

async function readAdmissionState(path: string) {
  try {
    const bytes = await secureRead(path)
    return { bytes, stamp: digest(bytes) }
  } catch (error) {
    if (errno(error) === 'ENOENT') return { bytes: undefined, stamp: undefined }
    throw error
  }
}

async function currentSuccessor(
  store: Pick<MigrationPoolStore, 'read' | 'readSettings'>,
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < ADMISSION_SNAPSHOT_ATTEMPTS; attempt++) {
    // The config's version is a schema version, not a write counter. Hash the exact
    // config bytes so quota-only saves also invalidate a mixed snapshot.
    const configBytes = await secureRead(paths.configPath)
    let state: Awaited<ReturnType<typeof readAdmissionState>> | undefined
    let snapshot:
      | {
          stateBytes: Uint8Array | undefined
          rows: MigrationPoolRow[]
          settings: Record<string, unknown>
        }
      | undefined
    let failure: { error: unknown } | undefined
    try {
      state = await readAdmissionState(paths.statePath)
      snapshot = {
        stateBytes: state.bytes,
        rows: await rowsOf(store),
        settings: await settingsOf(store),
      }
    } catch (error) {
      failure = { error }
    }
    // Defer even read failures until the stamp agrees: a writer can
    // make individually valid reads disagree without damaging the store.
    const checkedConfigBytes = await secureRead(paths.configPath)
    // Credential refresh can change state without publishing a new config.
    const checkedState = await readAdmissionState(paths.statePath)
    if (
      digest(configBytes) !== digest(checkedConfigBytes) ||
      (state !== undefined && state.stamp !== checkedState.stamp)
    )
      continue
    if (failure) throw failure.error
    if (!snapshot) throw new AccountMigrationError('active snapshot missing')
    return validateCurrentSuccessor(
      journal,
      configBytes,
      snapshot.stateBytes,
      snapshot.rows,
      snapshot.settings,
    )
  }
  throw new AccountStoreBusyError()
}

function validateCurrentSuccessor(
  journal: AccountMigrationJournal,
  configBytes: Uint8Array,
  stateBytes: Uint8Array | undefined,
  rows: MigrationPoolRow[],
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const config = object(jsonBytes(configBytes), 'active config')
  if (config.version !== 1 || !Array.isArray(config.accounts))
    throw new AccountMigrationError('active config lacks its native roster')
  const pool = object(config.commonAuthPool, 'active native pool')
  if (pool.schemaVersion !== 1)
    throw new AccountMigrationError('active native pool schema differs')
  const entries = object(pool.rows, 'active entries')
  if (pool.retiredEpochs !== undefined) {
    for (const [id, epoch] of Object.entries(
      object(pool.retiredEpochs, 'retained epochs'),
    )) {
      if (
        !UUID.test(id) ||
        !Number.isSafeInteger(epoch) ||
        typeof epoch !== 'number' ||
        epoch < 1
      )
        throw new AccountMigrationError('retained epoch record is invalid')
    }
  }
  const nativeIds = config.accounts.map((item) =>
    text(object(item, 'active roster row').id, UUID, 'active row id'),
  )
  if (
    new Set(nativeIds).size !== nativeIds.length ||
    Object.keys(entries).length !== nativeIds.length ||
    Object.keys(entries).some((id) => !nativeIds.includes(id))
  )
    throw new AccountMigrationError(
      'active native entry/roster presence differs',
    )
  let stateAccounts: Record<string, unknown> = {}
  if (stateBytes !== undefined) {
    const state = object(jsonBytes(stateBytes), 'active state')
    if (state.version !== 1)
      throw new AccountMigrationError('active native state schema differs')
    stateAccounts = object(state.accounts, 'active state accounts')
  }
  if (
    Object.keys(stateAccounts).length !== nativeIds.length ||
    Object.keys(stateAccounts).some((id) => !nativeIds.includes(id))
  )
    throw new AccountMigrationError(
      'active state contains orphan or missing credentials',
    )
  if (
    !isDeepStrictEqual(
      rows.map((row) => row.id),
      nativeIds,
    )
  )
    throw new AccountMigrationError(
      'public and native active roster order differs',
    )
  rows.forEach((row) => {
    healthyRow(row)
    const entry = object(entries[row.id], 'active native entry')
    if (
      entry.credentialEpoch !== rowRef(row).credentialEpoch ||
      Object.hasOwn(entry, 'quota') !== (row.quota !== undefined) ||
      (row.quota !== undefined && !isDeepStrictEqual(entry.quota, row.quota))
    )
      throw new AccountMigrationError(
        'active native epoch or quota presence differs from public row',
      )
  })
  if (
    !isDeepStrictEqual(
      decodeAccountStoreGeneration(
        settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY],
      ),
      generationJson(journal),
    )
  )
    throw new AccountMigrationError(
      'active generation setting differs from journal',
    )
  decodeRoutingSettings(settings[ROUTING_SETTINGS_KEY])
  return settings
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
function openAdmissionStore(
  modules: AccountStoreAdmissionModules,
  paths: AccountStorePaths,
  now: () => number,
) {
  return modules.store.openPoolStore({
    provider: ACCOUNT_STORE_PROVIDER,
    configPath: paths.configPath,
    statePath: paths.statePath,
    quota: QUOTA_CODEC,
    providerState: {
      validate: isValidProviderState,
      credentialBound: providerStateCredentialBound,
      merge() {
        throw new AccountMigrationError(
          'binding/admission performs no provider-state writes',
        )
      },
      onReplace() {
        throw new AccountMigrationError(
          'binding/admission performs no credential replacements',
        )
      },
    },
    requireCredentialStamps: true,
    now,
  })
}
async function trustedCurrentGeneration(
  store: Pick<MigrationPoolStore, 'read' | 'readSettings'>,
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
): Promise<Record<string, unknown>> {
  const config = object(
    jsonBytes(await secureRead(paths.configPath)),
    'bound config',
  )
  if (config.version !== 1 || !Array.isArray(config.accounts))
    throw new AccountMigrationError('bound config lacks its native roster')
  const pool = object(config.commonAuthPool, 'bound native pool')
  if (pool.schemaVersion !== 1)
    throw new AccountMigrationError('bound native pool schema differs')
  object(pool.rows, 'bound native entries')
  if (await exists(paths.statePath)) {
    const state = object(
      jsonBytes(await secureRead(paths.statePath)),
      'bound native state',
    )
    if (state.version !== 1)
      throw new AccountMigrationError('bound native state schema differs')
    object(state.accounts, 'bound state accounts')
  }
  const settings = await settingsOf(store)
  if (
    !isDeepStrictEqual(
      decodeAccountStoreGeneration(
        settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY],
      ),
      generationJson(journal),
    )
  )
    throw new AccountMigrationError(
      'bound generation setting differs from completed journal',
    )
  return settings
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
/**
 * A moved generation binds only while the old anchor still forwards to
 * exactly it. A pointer set back to schema 1 there, a missing forward, or a
 * forward to another generation refuses: either store could then be the
 * one a build writes to, and neither is chosen by age.
 */
async function assertSourceForwarded(
  journal: AccountMigrationJournal,
  forwardedFrom: string | undefined,
): Promise<void> {
  const source = journal.relocation?.source
  if (source === undefined)
    throw new AccountMigrationError(
      'moved source lacks its relocation evidence',
    )
  const pointer = accountStorePointerPath(source.legacyPath)
  if (forwardedFrom !== undefined && forwardedFrom !== source.legacyPath)
    throw new AccountMigrationError(
      `the forwarding pointer ${accountStorePointerPath(forwardedFrom)} leads to a store moved from ${source.legacyPath}`,
    )
  if (await exists(source.legacyPath))
    throw new AccountMigrationError(
      `a pool file reappeared at ${source.legacyPath} after the account store moved to ${journal.legacyPath}`,
    )
  const record = await readPointerRecord(source.legacyPath)
  if (record === undefined)
    throw new AccountMigrationError(
      `the forwarding pointer ${pointer} to the moved account store at ${journal.storeDir} is missing; restore it`,
    )
  if (record.schemaVersion === 1)
    throw new AccountMigrationError(
      `the account store in ${dirname(source.legacyPath)} was reactivated: ${pointer} publishes generation ${record.id} while the moved store at ${journal.storeDir} is active; restore the forwarding pointer`,
    )
  if (
    record.id !== source.journalId ||
    record.relocatedTo.legacyPath !== journal.legacyPath ||
    record.relocatedTo.id !== journal.id
  )
    throw new AccountMigrationError(
      `the forwarding pointer ${pointer} names another store than the moved account store at ${journal.storeDir}`,
    )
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

export interface AccountRelocationOptions extends AccountMigrationOptions {
  /** Destination anchor. The caller serializes store moves using the runtime-layout lock. */
  targetPath: string
  /** Restore the original generation for a downgrade, rather than moving forward. */
  back?: boolean
  /** Only an unforwarded capture can be cancelled. */
  cancel?: boolean
  /** Only finish activation of an already-published forward. */
  resumePublishedForward?: boolean
}
export type AccountRelocationOutcome =
  | AccountMigrationOutcome
  | { status: 'cancelled'; id: string }

function relocationOf(journal: AccountMigrationJournal): MigrationRelocation {
  if (!journal.relocation)
    throw new AccountMigrationError('relocation evidence missing')
  return journal.relocation
}

function withGenerationLease<T>(
  modules: AccountMigrationModules,
  path: string,
  name: string,
  body: (lease: MigrationLease) => Promise<T>,
): Promise<T> {
  return modules.fs.withLock(
    path,
    { name, ttlMs: 10_000, timeoutMs: 2_000, renew: true },
    body,
  )
}

function withSaveLocks<T>(
  modules: AccountMigrationModules,
  paths: AccountStorePaths,
  body: (leases: MigrationLease[]) => Promise<T>,
): Promise<T> {
  return withGenerationLease(
    modules,
    paths.configPath,
    'save',
    async (configLease) =>
      withGenerationLease(
        modules,
        paths.statePath,
        'save',
        async (stateLease) => {
          const result = await body([configLease, stateLease])
          await configLease.assertOwned()
          await stateLease.assertOwned()
          return result
        },
      ),
  )
}

async function relocationSnapshot(
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
): Promise<RelocationSnapshot> {
  await verifyCopies(paths, journal, false)
  return decodeRelocationSnapshot(
    jsonBytes(
      await secureRead(join(paths.backupsDir, `${journal.sourceSha256}.json`)),
    ),
  )
}

function withoutManagement(value: Buffer): Record<string, unknown> {
  const config = object(jsonBytes(value), 'source config')
  delete config[MANAGEMENT_SETTINGS_KEY]
  return config
}

async function sourceMatches(
  modules: AccountMigrationModules,
  source: AccountStorePaths,
  snapshot: RelocationSnapshot,
  journal: AccountMigrationJournal,
): Promise<boolean> {
  return withSaveLocks(modules, source, async () => {
    const current = await synchronizedSnapshot(source)
    const config = object(jsonBytes(current.config), 'source config')
    const pending = config[MANAGEMENT_SETTINGS_KEY]
    if (
      pending !== undefined &&
      !isDeepStrictEqual(pending, sourceTombstone(journal))
    )
      throw new AccountMigrationError(
        'source management record belongs to another operation',
      )
    return (
      isDeepStrictEqual(
        withoutManagement(current.config),
        withoutManagement(snapshot.config),
      ) &&
      (current.state === undefined
        ? snapshot.state === undefined
        : snapshot.state !== undefined && current.state.equals(snapshot.state))
    )
  })
}

function sourceTombstone(journal: AccountMigrationJournal) {
  return {
    id: journal.id,
    kind: 'migration',
    targets: relocationOf(journal).rows,
    progress: { step: 'activate', completedTargets: [] },
  }
}

class PublishedForwardRefusal extends Error {}

function refusePublishedForward(state: string): never {
  throw new PublishedForwardRefusal(
    `${state} Leave both stores untouched and contact support before retrying.`,
  )
}

/** Check a visible forward before prompting; relocation checks again under its locks. */
export async function assertPublishedForwardResumable(
  modules: AccountStoreAdmissionModules,
  options: Pick<AccountRelocationOptions, 'legacyPath' | 'targetPath' | 'now'>,
): Promise<void> {
  const { legacyPath, targetPath, now } = options
  try {
    const forward = await readPointerRecord(legacyPath)
    if (forward?.schemaVersion !== 2)
      refusePublishedForward('No published forwarding pointer was found.')
    if (forward.relocatedTo.legacyPath !== targetPath)
      refusePublishedForward(
        'The forwarding pointer names an unexpected destination.',
      )
    const target = await readPointerRecord(targetPath)
    if (!target)
      refusePublishedForward('The state-folder generation pointer is missing.')
    if (target.schemaVersion !== 1 || target.id !== forward.relocatedTo.id)
      refusePublishedForward(
        'The forwarding pointer names an unexpected generation.',
      )
    const destination = generationPaths(targetPath, target.id)
    const journal = await readJournal(destination)
    if (journal?.status === 'active' && !journal.relocation?.reversed)
      throw new PublishedForwardRefusal(
        'The account store is already in the state folder. Nothing was moved. Run `antigravity-auth store relocate --back --offline` only if you want to return it to the config folder.',
      )
    const relocation = journal?.relocation
    if (
      journal?.status !== 'pending' ||
      !relocation ||
      journal.cancelled ||
      relocation.reversed ||
      relocation.source.legacyPath !== legacyPath ||
      relocation.source.journalId !== forward.id ||
      !relocation.sourceTombstoned ||
      !(
        (journal.phase === 'retire' && !relocation.sourceForwarded) ||
        (journal.phase === 'activate' && relocation.sourceForwarded)
      ) ||
      (await exists(legacyPath)) ||
      (await exists(targetPath))
    )
      refusePublishedForward(
        'The published forward does not have matching activation evidence.',
      )
    const pointerName = basename(accountStorePointerPath(legacyPath))
    if (
      (await readdir(dirname(legacyPath))).some(
        (name) => name.startsWith(`${pointerName}.`) && name.endsWith('.tmp'),
      )
    )
      refusePublishedForward(
        'An unfinished forwarding pointer stage remains in the config folder.',
      )
    const source = generationPaths(legacyPath, forward.id)
    const sourceJournal = await readJournal(source)
    if (
      !sourceJournal ||
      !isDeepStrictEqual(
        (await settingsOf(openAdmissionStore(modules, source, now)))[
          MANAGEMENT_SETTINGS_KEY
        ],
        sourceTombstone(journal),
      )
    )
      refusePublishedForward(
        'The published forward is missing its source retirement evidence.',
      )
  } catch (error) {
    if (error instanceof PublishedForwardRefusal) throw error
    refusePublishedForward(
      'The published forward has unreadable or ambiguous relocation evidence.',
    )
  }
}

async function captureRelocation(
  modules: AccountMigrationModules,
  source: AccountStorePaths,
  paths: AccountStorePaths,
  lease: MigrationLease,
  options: AccountRelocationOptions,
): Promise<AccountMigrationJournal> {
  const captured = await withSaveLocks(modules, source, async () => {
    const files = await synchronizedSnapshot(source, options.onBoundary)
    return { ...files, journal: await secureRead(source.migrationPath) }
  })
  const sourceJournal = decodeAccountMigrationJournal(
    jsonBytes(captured.journal),
  )
  if (sourceJournal.status !== 'active')
    throw new AccountMigrationError('relocation requires an active source')
  const config = object(jsonBytes(captured.config), 'source config')
  if (config[MANAGEMENT_SETTINGS_KEY] !== undefined)
    throw new AccountMigrationError('source management is pending')
  const sourceStore = openAdmissionStore(modules, source, options.now)
  const rows = await rowsOf(sourceStore)
  const bytes = Buffer.from(
    JSON.stringify({
      config: captured.config.toString('base64'),
      ...(captured.state === undefined
        ? {}
        : { state: captured.state.toString('base64') }),
      journal: captured.journal.toString('base64'),
    }),
  )
  const journal: AccountMigrationJournal = {
    schemaVersion: 1,
    id: pathGenerationId(paths),
    legacyPath: paths.legacyPath,
    storeDir: paths.storeDir,
    status: 'pending',
    operation: 'migrate',
    phase: 'capture',
    sourceKind: 'generation',
    sourceSha256: digest(bytes),
    manifest: {
      sourceVersion: null,
      normalizationClock: options.now(),
      accounts: [],
      routing: { schemaVersion: 1 },
      effectiveActiveIndex: 0,
    },
    mapping: [],
    completedRows: [],
    relocation: {
      source: {
        legacyPath: source.legacyPath,
        storeDir: source.storeDir,
        journalId: sourceJournal.id,
        configSha256: digest(captured.config),
        statePresent: captured.state !== undefined,
        ...(captured.state === undefined
          ? {}
          : { stateSha256: digest(captured.state) }),
      },
      rows: rows.map((row) => row.id),
      sourceTombstoned: false,
      sourceForwarded: false,
    },
  }
  await exclusiveBytes(
    join(paths.backupsDir, `${journal.sourceSha256}.json`),
    bytes,
    digest(bytes),
    options.onBoundary,
  )
  await options.onBoundary?.('relocate:capture:after-backup')
  const capture = Buffer.from(
    `${JSON.stringify(captureJson(journal), null, 2)}\n`,
  )
  journal.captureSha256 = digest(capture)
  await exclusiveBytes(
    join(paths.transfersDir, `${journal.id}.capture.json`),
    capture,
    digest(capture),
    options.onBoundary,
  )
  await saveJournal(modules, paths, lease, journal, true, options.onBoundary)
  return journal
}

async function buildRelocation(
  store: MigrationPoolStore,
  paths: AccountStorePaths,
  snapshot: RelocationSnapshot,
  journal: AccountMigrationJournal,
  options: AccountRelocationOptions,
): Promise<void> {
  const target = generationJson(journal)
  const buildManagement = {
    id: journal.id,
    kind: 'migration',
    targets: relocationOf(journal).rows,
    progress: { step: 'build' },
  }
  const source = object(jsonBytes(snapshot.config), 'snapshot config')[
    ACCOUNT_STORE_GENERATION_SETTINGS_KEY
  ]
  // A crash after updateSettings leaves a rewritten config, not the original clone.
  // Accept it only after proving its entire native config differs solely in our two keys.
  let rewritten = false
  if (await exists(paths.configPath)) {
    const current = object(
      jsonBytes(await secureRead(paths.configPath)),
      'build config',
    )
    rewritten = isDeepStrictEqual(
      current[ACCOUNT_STORE_GENERATION_SETTINGS_KEY],
      target,
    )
    if (rewritten) {
      const expected = object(jsonBytes(snapshot.config), 'snapshot config')
      expected[ACCOUNT_STORE_GENERATION_SETTINGS_KEY] = target
      expected[MANAGEMENT_SETTINGS_KEY] = buildManagement
      if (!isDeepStrictEqual(current, expected))
        throw new AccountMigrationError(
          'partial clone config differs from snapshot',
        )
    }
  }
  if (snapshot.state !== undefined)
    await exclusiveBytes(
      paths.statePath,
      snapshot.state,
      digest(snapshot.state),
      options.onBoundary,
    )
  await options.onBoundary?.('relocate:build:after-state')
  if (!rewritten)
    await exclusiveBytes(
      paths.configPath,
      snapshot.config,
      digest(snapshot.config),
      options.onBoundary,
    )
  await options.onBoundary?.('relocate:build:after-config')
  await store.updateSettings((settings) => {
    const prior = settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY]
    if (!isDeepStrictEqual(prior, source) && !isDeepStrictEqual(prior, target))
      throw new AccountMigrationError(
        'clone generation differs from source and target',
      )
    const management = settings[MANAGEMENT_SETTINGS_KEY]
    if (
      management !== undefined &&
      !isDeepStrictEqual(management, buildManagement)
    )
      throw new AccountMigrationError(
        'clone management belongs to another operation',
      )
    settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY] = target
    settings[MANAGEMENT_SETTINGS_KEY] = buildManagement
    return settings
  })
}

async function cancelRelocation(
  modules: AccountMigrationModules,
  sourceStore: MigrationPoolStore,
  paths: AccountStorePaths,
  lease: MigrationLease,
  journal: AccountMigrationJournal,
  options: AccountRelocationOptions,
): Promise<AccountRelocationOutcome> {
  const relocation = relocationOf(journal)
  const pointer = await readPointerRecord(relocation.source.legacyPath)
  if (
    relocation.sourceForwarded ||
    pointer?.schemaVersion !== 1 ||
    pointer.id !== relocation.source.journalId
  )
    throw new AccountMigrationError('nothing cancels after the source forward')
  await sourceStore.updateSettings((settings) => {
    const prior = settings[MANAGEMENT_SETTINGS_KEY]
    if (prior !== undefined) {
      if (!isDeepStrictEqual(prior, sourceTombstone(journal)))
        throw new AccountMigrationError(
          "cancellation cannot remove another operation's tombstone",
        )
      delete settings[MANAGEMENT_SETTINGS_KEY]
    }
    return settings
  })
  relocation.sourceTombstoned = false
  journal.status = 'inactive'
  journal.cancelled = true
  await saveJournal(modules, paths, lease, journal, false, options.onBoundary)
  return { status: 'cancelled', id: journal.id }
}

async function replaceRelocationPointer(
  modules: AccountMigrationModules,
  anchor: string,
  prior: AccountStorePointer | AccountStoreForward,
  next: AccountStorePointer | AccountStoreForward,
  id: string,
  leases: MigrationLease[],
  boundary?: AccountMigrationOptions['onBoundary'],
  prefix = 'relocate:forward',
  refuseStage = false,
): Promise<void> {
  const path = accountStorePointerPath(anchor)
  const stage = `${path}.${id}.tmp`
  const assertOwned = async () => {
    for (const lease of leases) await lease.assertOwned()
  }
  if (await exists(stage)) {
    if (refuseStage)
      refusePublishedForward(
        'An unfinished forwarding pointer stage remains in the config folder.',
      )
    if (!isDeepStrictEqual(jsonBytes(await secureRead(stage)), next))
      throw new AccountMigrationError('foreign relocation pointer stage')
    await assertOwned()
    await unlink(stage)
  }
  const current = await readPointerRecord(anchor)
  if (!isDeepStrictEqual(current, next)) {
    if (!isDeepStrictEqual(current, prior))
      throw new AccountMigrationError(
        'source pointer changed before relocation',
      )
    await modules.fs.writeJsonAtomic(path, next, {
      stageName: () => id,
      beforeRename: async () => {
        await assertOwned()
        if (!isDeepStrictEqual(await readPointerRecord(anchor), prior))
          throw new AccountMigrationError(
            'source pointer changed before rename',
          )
        await syncFile(stage, boundary, 'pointer-stage')
        await boundary?.(`${prefix}:before-rename`)
      },
    })
    await boundary?.(`${prefix}:after-rename-before-sync`)
  }
  // Also finish these barriers when recovering a rename that preceded a crash.
  await syncFile(path, boundary, 'pointer')
  await syncDirectory(dirname(anchor))
  if (!isDeepStrictEqual(await readPointerRecord(anchor), next))
    throw new AccountMigrationError('relocation pointer readback differs')
  await assertOwned()
}

/** Offline relocation only. The host must prevent forward and reverse relocations from running concurrently. */
export function createAccountRelocationFactory(
  modules: AccountMigrationModules,
) {
  return async (
    options: AccountRelocationOptions,
  ): Promise<AccountRelocationOutcome> => {
    if (options.offline?.processesStopped !== true)
      throw new AccountMigrationError(
        'stopped processes and timers must be explicitly confirmed',
      )
    resolveAccountStorePaths(options.legacyPath)
    resolveAccountStorePaths(options.targetPath)
    if (sameFilesystemPath(options.legacyPath, options.targetPath))
      throw new AccountMigrationError('relocation requires distinct anchors')
    if (options.resumePublishedForward && (options.back || options.cancel))
      throw new AccountMigrationError(
        'forward activation cannot reverse or cancel a move',
      )
    try {
      return await withParentTopology(
        modules,
        options.legacyPath,
        (sourceParent) =>
          withParentTopology(
            modules,
            options.targetPath,
            async (targetParent) => {
              if (options.back)
                return reverseRelocation(
                  modules,
                  options,
                  sourceParent,
                  targetParent,
                )
              if (options.resumePublishedForward)
                await assertPublishedForwardResumable(modules, options)
              const sourceRecord = await readPointerRecord(options.legacyPath)
              if (!sourceRecord)
                throw new AccountMigrationError(
                  'relocation source pointer missing',
                )
              if (sourceRecord.schemaVersion === 1) {
                if (options.resumePublishedForward)
                  refusePublishedForward(
                    'The forwarding pointer changed before activation.',
                  )
                await finishPointerPublication(
                  options.legacyPath,
                  sourceRecord,
                  sourceParent,
                  options.onBoundary,
                )
              }
              const source = generationPaths(
                options.legacyPath,
                sourceRecord.id,
              )
              if (
                (await exists(source.legacyPath)) ||
                (await exists(options.targetPath))
              )
                throw new AccountMigrationError(
                  'relocation refuses a reappeared pool file',
                )
              return withGenerationLease(
                modules,
                source.configPath,
                MANAGEMENT_LOCK_NAME,
                async (sourceLease) =>
                  withGenerationLease(
                    modules,
                    await realpath(source.configPath),
                    'antigravity-topology',
                    async (topologyLease) => {
                      const sourceJournal = await readJournal(source)
                      if (!sourceJournal)
                        throw new AccountMigrationError(
                          'relocation source journal missing',
                        )
                      const prior = await readPointer(options.targetPath)
                      if (prior)
                        await finishPointerPublication(
                          options.targetPath,
                          prior,
                          targetParent,
                          options.onBoundary,
                        )
                      let paths = prior
                        ? generationPaths(options.targetPath, prior.id)
                        : undefined
                      let existing = paths
                        ? await readJournal(paths)
                        : undefined
                      if (
                        prior &&
                        (existing?.sourceKind !== 'generation' ||
                          relocationOf(existing).source.legacyPath !==
                            source.legacyPath ||
                          relocationOf(existing).source.journalId !==
                            sourceJournal.id)
                      )
                        throw new AccountMigrationError(
                          'destination belongs to another source',
                        )
                      if (
                        sourceJournal.status !== 'active' &&
                        !(
                          existing &&
                          sourceJournal.operation === 'rollback' &&
                          isDeepStrictEqual(
                            (
                              await settingsOf(
                                openAdmissionStore(
                                  modules,
                                  source,
                                  options.now,
                                ),
                              )
                            )[MANAGEMENT_SETTINGS_KEY],
                            sourceTombstone(existing),
                          )
                        )
                      )
                        throw new AccountMigrationError(
                          'relocation requires an active source journal or its own tombstone',
                        )
                      if (
                        existing?.relocation?.reversed &&
                        (await restoredRelocationAnchor(
                          options.targetPath,
                          prior,
                        )) !== source.legacyPath
                      )
                        throw new AccountMigrationError(
                          'finish the reverse relocation before moving forward again',
                        )
                      if (
                        existing?.status === 'active' &&
                        !existing.relocation?.reversed
                      )
                        await assertSourceForwarded(existing, undefined)
                      if (
                        (existing?.cancelled &&
                          existing.status === 'inactive') ||
                        existing?.relocation?.reversed
                      ) {
                        paths = undefined
                        existing = undefined
                      }
                      if (!paths) {
                        if (sourceRecord.schemaVersion !== 1)
                          throw new AccountMigrationError(
                            'forwarded source has no resumable destination',
                          )
                        await currentSuccessor(
                          openAdmissionStore(modules, source, options.now),
                          source,
                          sourceJournal,
                        )
                        await verifyCopies(source, sourceJournal, true)
                        if (sourceJournal.sourceKind === 'generation')
                          await assertSourceForwarded(sourceJournal, undefined)
                        await options.onBoundary?.('relocate:before-capture')
                        paths = await allocateGeneration(options.targetPath)
                      }
                      const physical = paths
                      return withGenerationLease(
                        modules,
                        physical.configPath,
                        MANAGEMENT_LOCK_NAME,
                        async (lease) => {
                          let journal = existing
                          if (!journal) {
                            journal = await captureRelocation(
                              modules,
                              source,
                              physical,
                              lease,
                              options,
                            )
                            await publishGenerationPointer(
                              modules,
                              physical,
                              journal,
                              targetParent,
                              lease,
                              prior,
                              options.onBoundary,
                            )
                            await options.onBoundary?.('relocate:after-capture')
                          }
                          const relocation = relocationOf(journal)
                          const sourceStore = openMigrationStore(
                            modules,
                            source,
                            options.now,
                            writeObserver(source, sourceLease, (point) =>
                              options.onBoundary?.(
                                point.startsWith('public:')
                                  ? `relocate:source:${point}`
                                  : point,
                              ),
                            ),
                          )
                          const store = openMigrationStore(
                            modules,
                            physical,
                            options.now,
                            writeObserver(physical, lease, options.onBoundary),
                          )
                          const save = async () => {
                            await sourceParent.assertOwned()
                            await targetParent.assertOwned()
                            await topologyLease.assertOwned()
                            await saveJournal(
                              modules,
                              physical,
                              lease,
                              journal,
                              false,
                              options.onBoundary,
                            )
                          }
                          const forward: AccountStoreForward = {
                            schemaVersion: 2,
                            id: sourceJournal.id,
                            directoryBasename: basename(source.storeDir),
                            relocatedTo: {
                              legacyPath: physical.legacyPath,
                              id: journal.id,
                            },
                          }
                          const current = await readPointerRecord(
                            source.legacyPath,
                          )
                          if (isDeepStrictEqual(current, forward)) {
                            // The rename may have completed without its journal acknowledgment.
                            // Finish its barriers before recording the point of no return.
                            await replaceRelocationPointer(
                              modules,
                              source.legacyPath,
                              forward,
                              forward,
                              journal.id,
                              [sourceParent, sourceLease, topologyLease],
                              options.onBoundary,
                              undefined,
                              options.resumePublishedForward,
                            )
                            if (
                              !options.resumePublishedForward ||
                              journal.phase !== 'activate'
                            ) {
                              relocation.sourceForwarded = true
                              relocation.sourceTombstoned = true
                              journal.phase = 'activate'
                              await save()
                            }
                          } else if (
                            options.resumePublishedForward ||
                            current?.schemaVersion !== 1 ||
                            current.id !== sourceJournal.id ||
                            relocation.sourceForwarded
                          ) {
                            throw new AccountMigrationError(
                              'source forward differs from relocation evidence',
                            )
                          }
                          if (options.cancel)
                            return cancelRelocation(
                              modules,
                              sourceStore,
                              physical,
                              lease,
                              journal,
                              options,
                            )
                          if (journal.status === 'active') {
                            await assertSourceForwarded(journal, undefined)
                            await verifyCopies(physical, journal, true)
                            await currentSuccessor(store, physical, journal)
                            await management(store, journal, true)
                            await cleanupPointerStage(
                              physical.legacyPath,
                              {
                                schemaVersion: 1,
                                id: journal.id,
                                directoryBasename: basename(physical.storeDir),
                              },
                              targetParent,
                            )
                            return {
                              status: 'completed',
                              receipt: receipt(journal),
                            }
                          }
                          const snapshot = await relocationSnapshot(
                            physical,
                            journal,
                          )
                          if (
                            !relocation.sourceForwarded &&
                            !(await sourceMatches(
                              modules,
                              source,
                              snapshot,
                              journal,
                            ))
                          )
                            return cancelRelocation(
                              modules,
                              sourceStore,
                              physical,
                              lease,
                              journal,
                              options,
                            )
                          if (
                            journal.phase === 'capture' ||
                            journal.phase === 'build'
                          ) {
                            journal.phase = 'build'
                            await save()
                            await buildRelocation(
                              store,
                              physical,
                              snapshot,
                              journal,
                              options,
                            )
                            journal.phase = 'verify'
                            await save()
                            await options.onBoundary?.('relocate:after-build')
                          }
                          if (journal.phase === 'verify') {
                            await options.onBoundary?.('relocate:before-verify')
                            await currentSuccessor(store, physical, journal)
                            const sourceRows = await rowsOf(
                              openAdmissionStore(modules, source, options.now),
                            )
                            if (
                              !isDeepStrictEqual(
                                sourceRows,
                                await rowsOf(store),
                              ) ||
                              !isDeepStrictEqual(
                                sourceRows.map((row) => row.id),
                                relocation.rows,
                              )
                            )
                              return cancelRelocation(
                                modules,
                                sourceStore,
                                physical,
                                lease,
                                journal,
                                options,
                              )
                            const strip = (
                              settings: Record<string, unknown>,
                            ) => {
                              const copy = { ...settings }
                              delete copy[ACCOUNT_STORE_GENERATION_SETTINGS_KEY]
                              delete copy[MANAGEMENT_SETTINGS_KEY]
                              return copy
                            }
                            if (
                              !isDeepStrictEqual(
                                strip(await settingsOf(store)),
                                strip(await settingsOf(sourceStore)),
                              )
                            )
                              throw new AccountMigrationError(
                                'cloned settings differ from source',
                              )
                            const verified = await synchronizedSnapshot(
                              physical,
                              options.onBoundary,
                            )
                            journal.verification = {
                              manifestSha256: digest(
                                canonical(manifestJson(journal.manifest)),
                              ),
                              configSha256: digest(verified.config),
                              statePresent: verified.state !== undefined,
                              ...(verified.state === undefined
                                ? {}
                                : { stateSha256: digest(verified.state) }),
                              durability: accountMigrationDurability(),
                            }
                            if (
                              !(await sourceMatches(
                                modules,
                                source,
                                snapshot,
                                journal,
                              ))
                            )
                              return cancelRelocation(
                                modules,
                                sourceStore,
                                physical,
                                lease,
                                journal,
                                options,
                              )
                            journal.phase = 'retire'
                            await save()
                            await options.onBoundary?.('relocate:after-verify')
                          }
                          if (journal.phase === 'retire') {
                            await sourceStore.updateSettings((settings) => {
                              if (
                                !isDeepStrictEqual(
                                  settings[
                                    ACCOUNT_STORE_GENERATION_SETTINGS_KEY
                                  ],
                                  generationJson(sourceJournal),
                                )
                              )
                                throw new AccountMigrationError(
                                  'source generation changed before tombstone',
                                )
                              const prior = settings[MANAGEMENT_SETTINGS_KEY]
                              if (
                                prior !== undefined &&
                                !isDeepStrictEqual(
                                  prior,
                                  sourceTombstone(journal),
                                )
                              )
                                throw new AccountMigrationError(
                                  'source management belongs to another operation',
                                )
                              settings[MANAGEMENT_SETTINGS_KEY] =
                                sourceTombstone(journal)
                              return settings
                            })
                            relocation.sourceTombstoned = true
                            await save()
                            await options.onBoundary?.(
                              'relocate:retire:after-tombstone',
                            )
                            const keys = [
                              ...new Set(
                                (await rowsOf(sourceStore)).map(
                                  (row) =>
                                    refreshProviderLock(source.statePath, row)
                                      .name,
                                ),
                              ),
                            ].sort()
                            const drain = async (
                              index: number,
                            ): Promise<boolean> => {
                              const name = keys[index]
                              if (name === undefined)
                                return sourceMatches(
                                  modules,
                                  source,
                                  snapshot,
                                  journal,
                                )
                              return modules.fs.withLock(
                                source.statePath,
                                {
                                  name,
                                  ttlMs: 10_000,
                                  timeoutMs: 15_000,
                                  renew: true,
                                },
                                async (refreshLease) => {
                                  const matched = await drain(index + 1)
                                  await refreshLease.assertOwned()
                                  return matched
                                },
                              )
                            }
                            if (!(await drain(0)))
                              return cancelRelocation(
                                modules,
                                sourceStore,
                                physical,
                                lease,
                                journal,
                                options,
                              )
                            await options.onBoundary?.(
                              'relocate:retire:after-drain',
                            )
                            await withGenerationLease(
                              modules,
                              source.legacyPath,
                              'accounts',
                              (accountsLease) =>
                                replaceRelocationPointer(
                                  modules,
                                  source.legacyPath,
                                  {
                                    schemaVersion: 1,
                                    id: sourceJournal.id,
                                    directoryBasename: basename(
                                      source.storeDir,
                                    ),
                                  },
                                  forward,
                                  journal.id,
                                  [
                                    sourceParent,
                                    targetParent,
                                    sourceLease,
                                    topologyLease,
                                    lease,
                                    accountsLease,
                                  ],
                                  options.onBoundary,
                                ),
                            )
                            relocation.sourceForwarded = true
                            journal.phase = 'activate'
                            await save()
                            await options.onBoundary?.('relocate:after-retire')
                          }
                          await options.onBoundary?.('relocate:before-activate')
                          await assertSourceForwarded(journal, undefined)
                          await verifyCopies(physical, journal, true)
                          await currentSuccessor(store, physical, journal)
                          journal.status = 'active'
                          await save()
                          await management(store, journal, true)
                          await cleanupPointerStage(
                            physical.legacyPath,
                            {
                              schemaVersion: 1,
                              id: journal.id,
                              directoryBasename: basename(physical.storeDir),
                            },
                            targetParent,
                          )
                          await options.onBoundary?.('relocate:after-activate')
                          return {
                            status: 'completed',
                            receipt: receipt(journal),
                          }
                        },
                      )
                    },
                  ),
              )
            },
          ),
      )
    } catch (error) {
      const pending = pendingLockFailure(modules, error)
      if (pending) return pending
      if (
        options.resumePublishedForward &&
        !(error instanceof PublishedForwardRefusal)
      )
        refusePublishedForward(
          'The published forward could not be verified or activated.',
        )
      throw error
    }
  }
}

async function restoredRelocationAnchor(
  anchor: string,
  pointer: AccountStorePointer | AccountStoreForward | undefined,
): Promise<string | undefined> {
  if (pointer?.schemaVersion !== 1) return undefined
  const paths = generationPaths(anchor, pointer.id)
  const journal = await readJournal(paths)
  if (!journal?.relocation?.reversed) return undefined
  const source = journal.relocation.source
  const restored = await readPointerRecord(source.legacyPath)
  if (restored?.schemaVersion !== 1) return undefined
  if (restored.id !== source.journalId)
    throw new AccountMigrationError(
      `the reversed store at ${paths.storeDir} expects generation ${source.journalId} at ${source.legacyPath}, but that anchor publishes ${restored.id}`,
    )
  await verifyCopies(paths, journal, true)
  await reverseEvidence(paths, journal)
  return source.legacyPath
}

async function reverseEvidence(
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
): Promise<RelocationSnapshot> {
  const relocation = relocationOf(journal)
  const hash = relocation.reverseSha256
  const bytes = await secureRead(
    join(paths.transfersDir, `${hash}.reverse-snapshot.json`),
  )
  if (!hash || digest(bytes) !== hash)
    throw new AccountMigrationError('reverse snapshot digest differs')
  const evidence = exact(
    jsonBytes(bytes),
    ['config', 'state', 'journal', 'sourceId', 'targetId'],
    'reverse snapshot',
  )
  if (
    evidence.sourceId !== journal.id ||
    evidence.targetId !== relocation.source.journalId
  )
    throw new AccountMigrationError(
      'reverse snapshot belongs to another generation',
    )
  return decodeRelocationSnapshot({
    config: evidence.config,
    ...(evidence.state === undefined ? {} : { state: evidence.state }),
    journal: evidence.journal,
  })
}

async function reverseRelocation(
  modules: AccountMigrationModules,
  options: AccountRelocationOptions,
  sourceParent: MigrationLease,
  targetParent: MigrationLease,
): Promise<AccountRelocationOutcome> {
  if (options.cancel)
    throw new AccountMigrationError('reverse relocation cannot be cancelled')
  const pointer = await readPointer(options.legacyPath)
  if (!pointer)
    throw new AccountMigrationError('reverse source pointer missing')
  const paths = generationPaths(options.legacyPath, pointer.id)
  return withGenerationLease(
    modules,
    paths.configPath,
    MANAGEMENT_LOCK_NAME,
    (lease) =>
      withGenerationLease(
        modules,
        paths.configPath,
        'antigravity-topology',
        async (topologyLease) => {
          const journal = await readJournal(paths)
          if (
            journal?.status !== 'active' ||
            journal.sourceKind !== 'generation'
          )
            throw new AccountMigrationError(
              'reverse requires an active relocated store',
            )
          const relocation = relocationOf(journal)
          if (options.targetPath !== relocation.source.legacyPath)
            throw new AccountMigrationError(
              'reverse target is not the original anchor',
            )
          const original = generationPaths(
            options.targetPath,
            relocation.source.journalId,
          )
          if (
            (await exists(paths.legacyPath)) ||
            (await exists(original.legacyPath))
          )
            throw new AccountMigrationError(
              'reverse relocation refuses a reappeared pool file',
            )
          return withGenerationLease(
            modules,
            original.configPath,
            MANAGEMENT_LOCK_NAME,
            (originalLease) =>
              withGenerationLease(
                modules,
                original.configPath,
                'antigravity-topology',
                async (originalTopology) => {
                  const oldBytes = await secureRead(original.migrationPath)
                  const oldJournal = await readJournal(original)
                  if (
                    oldJournal?.status !== 'active' ||
                    oldJournal.sourceKind === 'generation'
                  )
                    throw new AccountMigrationError(
                      'reverse original journal is not released-compatible',
                    )
                  await verifyCopies(original, oldJournal, true)
                  const forward: AccountStoreForward = {
                    schemaVersion: 2,
                    id: oldJournal.id,
                    directoryBasename: basename(original.storeDir),
                    relocatedTo: {
                      legacyPath: paths.legacyPath,
                      id: journal.id,
                    },
                  }
                  const restored: AccountStorePointer = {
                    schemaVersion: 1,
                    id: oldJournal.id,
                    directoryBasename: basename(original.storeDir),
                  }
                  const current = await readPointerRecord(original.legacyPath)
                  if (
                    !isDeepStrictEqual(current, forward) &&
                    !(
                      relocation.reversed &&
                      isDeepStrictEqual(current, restored)
                    )
                  )
                    throw new AccountMigrationError(
                      'reverse target forward changed',
                    )
                  const store = openMigrationStore(modules, paths, options.now)
                  const progressPath = join(
                    paths.transfersDir,
                    `${journal.id}.reverse.json`,
                  )
                  const progress = async (
                    phase: string,
                    snapshotSha256: string,
                  ) => {
                    const record = {
                      schemaVersion: 1,
                      id: journal.id,
                      sourcePath: paths.legacyPath,
                      targetPath: original.legacyPath,
                      targetId: oldJournal.id,
                      snapshotSha256,
                      phase,
                    }
                    const stage = `${progressPath}.${journal.id}.tmp`
                    if (await exists(stage)) {
                      await secureRead(stage)
                      await lease.assertOwned()
                      await unlink(stage)
                    }
                    await modules.fs.writeJsonAtomic(progressPath, record, {
                      stageName: () => journal.id,
                      beforeRename: async () => {
                        await lease.assertOwned()
                        await syncFile(
                          stage,
                          options.onBoundary,
                          'reverse-progress-stage',
                        )
                      },
                    })
                    await syncFile(
                      progressPath,
                      options.onBoundary,
                      'reverse-progress',
                    )
                    await syncDirectory(paths.transfersDir)
                    if (
                      !isDeepStrictEqual(
                        jsonBytes(await secureRead(progressPath)),
                        record,
                      )
                    )
                      throw new AccountMigrationError(
                        'reverse progress readback differs',
                      )
                  }
                  await verifyCopies(paths, journal, true)
                  await currentSuccessor(store, paths, journal)
                  if (!relocation.reversed) {
                    const settings = await settingsOf(store)
                    if (settings[MANAGEMENT_SETTINGS_KEY] !== undefined)
                      throw new AccountMigrationError(
                        'reverse source management is pending',
                      )
                    await options.onBoundary?.('relocate:back:before-clone')
                    await withSaveLocks(
                      modules,
                      paths,
                      async (sourceLeases) => {
                        const snapshot = await synchronizedSnapshot(
                          paths,
                          options.onBoundary,
                        )
                        const evidence = Buffer.from(
                          JSON.stringify({
                            sourceId: journal.id,
                            targetId: oldJournal.id,
                            config: snapshot.config.toString('base64'),
                            ...(snapshot.state === undefined
                              ? {}
                              : { state: snapshot.state.toString('base64') }),
                            journal: oldBytes.toString('base64'),
                          }),
                        )
                        const evidencePath = join(
                          paths.transfersDir,
                          `${digest(evidence)}.reverse-snapshot.json`,
                        )
                        await exclusiveBytes(
                          evidencePath,
                          evidence,
                          digest(evidence),
                          options.onBoundary,
                        )
                        await progress('clone', digest(evidence))
                        await withSaveLocks(
                          modules,
                          original,
                          async (targetLeases) => {
                            const assertOwned = async () => {
                              for (const held of [
                                lease,
                                originalLease,
                                ...sourceLeases,
                                ...targetLeases,
                              ])
                                await held.assertOwned()
                            }
                            const copy = async (
                              path: string,
                              bytes: Buffer,
                            ) => {
                              const stage = `${path}.${journal.id}.tmp`
                              await exclusiveBytes(
                                stage,
                                bytes,
                                digest(bytes),
                                options.onBoundary,
                              )
                              await assertOwned()
                              await rename(stage, path)
                              await syncFile(
                                path,
                                options.onBoundary,
                                'restored-copy',
                              )
                              await syncDirectory(original.storeDir)
                            }
                            // Native files are copied, never exported through the lossy V4 representation.
                            if (snapshot.state !== undefined)
                              await copy(original.statePath, snapshot.state)
                            else if (await exists(original.statePath)) {
                              await assertOwned()
                              await unlink(original.statePath)
                              await syncDirectory(original.storeDir)
                            }
                            await options.onBoundary?.(
                              'relocate:back:after-state',
                            )
                            await copy(original.configPath, snapshot.config)
                            await progress(
                              'restore-generation',
                              digest(evidence),
                            )
                            await options.onBoundary?.(
                              'relocate:back:after-clone',
                            )
                          },
                        )
                        relocation.reverseSha256 = digest(evidence)
                      },
                    )
                    // The original journal is never rewritten. Only its generation key
                    // is restored in the current native pool.
                    const originalStore = openMigrationStore(
                      modules,
                      original,
                      options.now,
                      async (step, info) => {
                        await originalLease.assertOwned()
                        if (step.startsWith('after-')) {
                          await syncFile(
                            step.includes('config')
                              ? original.configPath
                              : original.statePath,
                            options.onBoundary,
                            step.includes('config') ? 'config' : 'state',
                          )
                          await syncDirectory(original.storeDir)
                        }
                        await options.onBoundary?.(
                          `back:public:${info.operation}:${step}`,
                        )
                      },
                    )
                    await originalStore.updateSettings((settings) => {
                      if (
                        !isDeepStrictEqual(
                          settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY],
                          generationJson(journal),
                        )
                      )
                        throw new AccountMigrationError(
                          'reverse clone generation changed',
                        )
                      if (settings[MANAGEMENT_SETTINGS_KEY] !== undefined)
                        throw new AccountMigrationError(
                          'reverse clone retained management',
                        )
                      settings[ACCOUNT_STORE_GENERATION_SETTINGS_KEY] =
                        generationJson(oldJournal)
                      return settings
                    })
                    await currentSuccessor(originalStore, original, oldJournal)
                    if (
                      !isDeepStrictEqual(
                        await rowsOf(originalStore),
                        await rowsOf(store),
                      )
                    )
                      throw new AccountMigrationError(
                        'reverse clone rows differ',
                      )
                    await options.onBoundary?.(
                      'relocate:back:after-management-clear',
                    )
                    if (!relocation.reverseSha256)
                      throw new AccountMigrationError(
                        'reverse snapshot missing',
                      )
                    await progress('publish', relocation.reverseSha256)
                    relocation.reversed = true
                    await saveJournal(
                      modules,
                      paths,
                      lease,
                      journal,
                      false,
                      options.onBoundary,
                    )
                    await options.onBoundary?.('relocate:back:after-record')
                  }
                  const evidence = await reverseEvidence(paths, journal)
                  if (!evidence.journal.equals(oldBytes))
                    throw new AccountMigrationError(
                      'reverse original journal differs from snapshot',
                    )
                  if (current?.schemaVersion === 2) {
                    const native = object(
                      jsonBytes(evidence.config),
                      'reverse config',
                    )
                    native[ACCOUNT_STORE_GENERATION_SETTINGS_KEY] =
                      generationJson(oldJournal)
                    const actual = await withSaveLocks(modules, original, () =>
                      synchronizedSnapshot(original, options.onBoundary),
                    )
                    if (
                      !isDeepStrictEqual(jsonBytes(actual.config), native) ||
                      !isDeepStrictEqual(actual.state, evidence.state)
                    )
                      throw new AccountMigrationError(
                        'reverse clone differs before pointer publication',
                      )
                  }
                  if (
                    !(await secureRead(original.migrationPath)).equals(oldBytes)
                  )
                    throw new AccountMigrationError(
                      'reverse changed original journal',
                    )
                  await withGenerationLease(
                    modules,
                    original.legacyPath,
                    'accounts',
                    (accountsLease) =>
                      replaceRelocationPointer(
                        modules,
                        original.legacyPath,
                        forward,
                        restored,
                        journal.id,
                        [
                          sourceParent,
                          targetParent,
                          lease,
                          topologyLease,
                          originalLease,
                          originalTopology,
                          accountsLease,
                        ],
                        options.onBoundary,
                        'relocate:back:pointer',
                      ),
                  )
                  await progress('complete', relocation.reverseSha256 ?? '')
                  await options.onBoundary?.('relocate:back:after-pointer')
                  return { status: 'completed', receipt: receipt(oldJournal) }
                },
              ),
          )
        },
      ),
  )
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
async function assertSourceAbsent(paths: AccountStorePaths): Promise<void> {
  if (await exists(paths.legacyPath))
    throw new AccountMigrationError(
      'fresh initialization refuses an existing or appearing legacy source',
    )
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

async function allocateGeneration(
  legacyPath: string,
): Promise<AccountStorePaths> {
  if (await exists(resolveAccountStorePaths(legacyPath).storeDir))
    throw new AccountMigrationError(
      'foreign logical directory refuses generation allocation',
    )
  const paths = generationPaths(legacyPath, randomUUID())
  if (windowsPrivateFiles) await createPrivateDirectoryExclusive(paths.storeDir)
  else await mkdir(paths.storeDir, { mode: 0o700 })
  await prepareDirectories(paths)
  return paths
}
async function publishGenerationPointer(
  modules: AccountMigrationModules,
  paths: AccountStorePaths,
  journal: AccountMigrationJournal,
  parentLease: MigrationLease,
  managementLease: MigrationLease,
  prior?: AccountStorePointer,
  boundary?: AccountMigrationOptions['onBoundary'],
  journalSavedBy?: MigrationLease,
): Promise<void> {
  await parentLease.assertOwned()
  await managementLease.assertOwned()
  const currentJournal = await readJournal(paths)
  if (
    !currentJournal ||
    currentJournal.id !== journal.id ||
    !isDeepStrictEqual(journalJson(currentJournal), journalJson(journal))
  )
    throw new AccountMigrationError(
      'publication requires its complete synced canonical journal',
    )
  // Callers without a still-held save-owner opt-in retain both barriers rather
  // than infer that the canonical journal was persisted by an earlier operation.
  if (journalSavedBy !== managementLease) {
    await syncFile(paths.migrationPath, boundary, 'journal')
    await syncDirectory(paths.storeDir)
  }
  const pointer: AccountStorePointer = {
    schemaVersion: 1,
    id: journal.id,
    directoryBasename: basename(paths.storeDir),
  }
  const path = accountStorePointerPath(paths.legacyPath)
  if (prior === undefined) {
    const stage = `${path}.${journal.id}.tmp`
    const bytes = Buffer.from(`${JSON.stringify(pointer, null, 2)}\n`)
    await exclusiveBytes(
      stage,
      bytes,
      digest(bytes),
      boundary,
      true,
      'pointer-stage',
    )
    await parentLease.assertOwned()
    await managementLease.assertOwned()
    await boundary?.('pointer:before-link')
    if (await exists(resolveAccountStorePaths(paths.legacyPath).storeDir))
      throw new AccountMigrationError(
        'foreign logical store directory appeared before publication',
      )
    if (journal.sourceKind === 'absent') await assertSourceAbsent(paths)
    else if (journal.sourceKind === 'generation') {
      await assertSourceAbsent(paths)
    } else if (
      digest(await secureRead(paths.legacyPath)) !== journal.sourceSha256
    )
      throw new AccountMigrationError(
        'captured source changed immediately before pointer link',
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
    if (!isDeepStrictEqual(await readPointer(paths.legacyPath), pointer))
      throw new AccountMigrationError('pointer publication readback differs')
    await boundary?.('pointer:after-sync-before-stage-cleanup')
    await unlink(stage)
  } else {
    const oldPaths = generationPaths(paths.legacyPath, prior.id)
    const oldJournal = await readJournal(oldPaths)
    if (!oldJournal)
      throw new AccountMigrationError('prior generation journal missing')
    const reversed =
      oldJournal?.relocation?.reversed === true &&
      journal.sourceKind === 'generation' &&
      isDeepStrictEqual(
        oldJournal.relocation.source.legacyPath,
        journal.relocation?.source.legacyPath,
      ) &&
      oldJournal.relocation.source.journalId ===
        journal.relocation?.source.journalId
    if (oldJournal?.status !== 'inactive' && !reversed)
      throw new AccountMigrationError(
        'pointer transition requires an owned inactive prior generation',
      )
    await verifyCopies(oldPaths, oldJournal, !oldJournal.cancelled)
    if (reversed) await reverseEvidence(oldPaths, oldJournal)
    const stageName = journal.id
    await modules.fs.writeJsonAtomic(path, pointer, {
      stageName: () => stageName,
      beforeRename: async () => {
        await parentLease.assertOwned()
        await managementLease.assertOwned()
        if (
          !isDeepStrictEqual(await readPointer(paths.legacyPath), prior) ||
          (reversed
            ? !isDeepStrictEqual(await readJournal(oldPaths), oldJournal)
            : (await readJournal(oldPaths))?.status !== 'inactive')
        )
          throw new AccountMigrationError(
            'inactive pointer changed before transition',
          )
        await syncFile(`${path}.${stageName}.tmp`, boundary, 'pointer-stage')
      },
    })
    await syncFile(path, boundary, 'pointer')
    await syncDirectory(dirname(path))
  }
  await parentLease.assertOwned()
  await managementLease.assertOwned()
}
function withParentTopology<T>(
  modules: AccountMigrationModules,
  legacyPath: string,
  body: (lease: MigrationLease) => Promise<T>,
): Promise<T> {
  return modules.fs.withLock(
    legacyPath,
    {
      name: MANAGEMENT_LOCK_NAME,
      ttlMs: 10_000,
      timeoutMs: 2_000,
      renew: true,
    },
    body,
  )
}

function writeObserver(
  paths: AccountStorePaths,
  lease: MigrationLease,
  boundary?: AccountMigrationOptions['onBoundary'],
) {
  return async (
    step: MigrationPublicWriteStep,
    info: { operation: string; rowId: string | undefined },
  ) => {
    await lease.assertOwned()
    await assertPublishedAccountStoreGeneration(paths)
    if (step.startsWith('after-')) {
      // The public observer runs under the native write locks. Persist the renamed
      // target and its directory before the next write or migration acknowledgment.
      // Random native staging files are private residue, not recovery evidence.
      await syncFile(
        step.includes('config') ? paths.configPath : paths.statePath,
        boundary,
        step.includes('config') ? 'config' : 'state',
      )
      await syncDirectory(paths.storeDir, boundary)
    }
    await boundary?.(`public:${info.operation}:${step}`)
    await lease.assertOwned()
    await assertPublishedAccountStoreGeneration(paths)
  }
}

async function finishPointerPublication(
  legacyPath: string,
  pointer: AccountStorePointer,
  lease: MigrationLease,
  boundary?: AccountMigrationOptions['onBoundary'],
): Promise<void> {
  const path = accountStorePointerPath(legacyPath)
  await syncFile(path, boundary, 'pointer')
  await syncDirectory(dirname(path))
  if (await cleanupPointerStage(legacyPath, pointer, lease))
    await syncDirectory(dirname(path))
}

async function cleanupPointerStage(
  legacyPath: string,
  pointer: AccountStorePointer,
  lease: MigrationLease,
): Promise<boolean> {
  const path = accountStorePointerPath(legacyPath)
  const stage = `${path}.${pointer.id}.tmp`
  if (!(await exists(stage))) return false
  const bytes = await secureRead(stage)
  if (
    !isDeepStrictEqual(
      decodeAccountStorePointer(jsonBytes(bytes), legacyPath),
      pointer,
    )
  )
    throw new AccountMigrationError(
      'pointer stage differs from publication authority',
    )
  const [published, temporary] = await Promise.all([lstat(path), lstat(stage)])
  if (published.dev !== temporary.dev || published.ino !== temporary.ino)
    throw new AccountMigrationError(
      'pointer stage is not the published hard link',
    )
  await lease.assertOwned()
  await unlink(stage)
  return true
}
