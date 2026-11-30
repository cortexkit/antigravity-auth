import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  AccountCodecError,
  decodeProviderMetadata,
  decodeProviderState,
  decodeQuotaState,
  decodeRoutingSettings,
  encodeProviderMetadata,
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
  MANAGEMENT_LOCK_NAME,
  MANAGEMENT_SETTINGS_KEY,
  ROUTING_SETTINGS_KEY,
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
export function generationPaths(
  legacyPath: string,
  id: string,
): AccountStorePaths {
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
export function pathGenerationId(paths: AccountStorePaths): string {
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
export async function readPointerRecord(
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
export async function readPointer(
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
export async function forwardTarget(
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

export function object(value: unknown, path: string): Record<string, unknown> {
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

export function parseAccount(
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

export function legacyRouting(
  source: Record<string, unknown>,
): RoutingSettings {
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
export function generationJson(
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

export function exact(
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
export function list(value: unknown, path: string): unknown[] {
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
export function digest(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
export function canonical(value: unknown): string {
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
export function manifestJson(manifest: LegacyMigrationManifest) {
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
export function journalJson(journal: AccountMigrationJournal) {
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
export type MigrationPhaseOptions = Pick<
  AccountMigrationOptions,
  'now' | 'onBoundary'
>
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

export function pendingLockFailure(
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

export function errno(error: unknown): string | undefined {
  return error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined
}
export function sameFilesystemPath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}
export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (errno(error) === 'ENOENT') return false
    throw error
  }
}
export function privateMode(mode: number, expected: number): void {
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
export async function secureRead(path: string): Promise<Buffer> {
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
export function jsonBytes(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new AccountMigrationError('malformed or non-UTF8 durable JSON')
  }
}
export async function syncFile(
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
export async function syncDirectory(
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
export async function exclusiveBytes(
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
export async function readJournal(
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
export async function saveJournal(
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
export function openMigrationStore(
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
export async function rowsOf(
  store: Pick<MigrationPoolStore, 'read'>,
): Promise<MigrationPoolRow[]> {
  const read = await store.read()
  if (read.status === 'error' && read.kind === 'snapshot-contended')
    throw new AccountStoreBusyError()
  if (read.status !== 'ready')
    throw new AccountMigrationError('successor is not a ready public store')
  return read.rows
}
export async function settingsOf(
  store: Pick<MigrationPoolStore, 'readSettings'>,
): Promise<Record<string, unknown>> {
  const read = await store.readSettings()
  if (read.status !== 'ready')
    throw new AccountMigrationError('successor settings are not ready')
  return read.settings
}
export function rowRef(row: MigrationPoolRow): RowRef {
  const epoch = row.credentialEpoch ?? 1
  if (!Number.isSafeInteger(epoch) || epoch < 1)
    throw new AccountMigrationError('invalid credential epoch')
  return {
    id: row.id,
    credentialEpoch: epoch,
    ...(row.identity === undefined ? {} : { identity: row.identity }),
  }
}
export function healthyRow(row: MigrationPoolRow, allowTorn = false): void {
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
export async function verifyCopies(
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
export function captureJson(journal: AccountMigrationJournal) {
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
export async function synchronizedSnapshot(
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

export async function management(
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
export function receipt(
  journal: AccountMigrationJournal,
): AccountMigrationReceipt {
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

export async function currentSuccessor(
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

export function openAdmissionStore(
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
export async function trustedCurrentGeneration(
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
/**
 * A moved generation binds only while the old anchor still forwards to
 * exactly it. A pointer set back to schema 1 there, a missing forward, or a
 * forward to another generation refuses: either store could then be the
 * one a build writes to, and neither is chosen by age.
 */
export async function assertSourceForwarded(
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
export function relocationOf(
  journal: AccountMigrationJournal,
): MigrationRelocation {
  if (!journal.relocation)
    throw new AccountMigrationError('relocation evidence missing')
  return journal.relocation
}

export async function reverseEvidence(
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

export async function assertSourceAbsent(
  paths: AccountStorePaths,
): Promise<void> {
  if (await exists(paths.legacyPath))
    throw new AccountMigrationError(
      'fresh initialization refuses an existing or appearing legacy source',
    )
}
export async function allocateGeneration(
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
export async function publishGenerationPointer(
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
export function withParentTopology<T>(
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

export function writeObserver(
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

export async function finishPointerPublication(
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

export async function cleanupPointerStage(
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
