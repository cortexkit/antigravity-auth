/**
 * Vault-held accounts for the shared request engine, used by OpenCode 1 and
 * OpenCode 2 alike: selection rows built from the vault's selectable routes,
 * the engine's `vault` credential domain over a vault account source, and
 * the rows' durable selection state in the vault's credential-free
 * provider-state file.
 *
 * A row carries the route and selection bookkeeping only; no token, refresh
 * token, project or local repository reference. Every physical send asks
 * the source for a fresh receipt for the selected row's route and uses that
 * receipt's token and project for that send only; a 401 is reported against
 * the exact receipt that served it. Nothing is refreshed locally, cached or
 * written to a row.
 *
 * The module imports no host SDK and no composition root: the source is the
 * core vault account source (or anything with the same operations).
 */

import { stat } from 'node:fs/promises'
import {
  type AccessVerdict,
  AccountSelector,
  type AccountSelectorOptions,
  type AntigravityQuotaCheckReport,
  type AntigravityVaultAccountSource,
  AntigravityVaultSourceError,
  applyAccessVerdict,
  applyCooldownObservation,
  applyRateLimitObservation,
  applyRateLimitReadingUpdate,
  clearAccountLimits,
  type EmptyVaultRosterCause,
  mergeRateLimitRemovalStamps,
  type QuotaState,
  type QuotaSummary,
  rateLimitReadingUpdateOf,
  reconcileManualLimitClear,
  reconcileRemovedRateLimits,
  type SelectableAccount,
  type SelectionSink,
  stampRateLimitWrites,
  type VaultAccountState,
  type VaultAccountStateValue,
  type VaultProviderMetadata,
  type VaultProviderStateBatchResult,
  type VaultProviderStateCommitResult,
  VaultProviderStateError,
  type VaultProviderStateFile,
  type VaultRouteRef,
  type VaultStateAttribution,
} from '@cortexkit/antigravity-auth-core'
import type {
  RequestSendAdmission,
  VaultRequestCredentials,
} from '@cortexkit/antigravity-auth-core/engine'
import type { VaultQuotaReason } from '../vault-quota-outcome'

/**
 * The vault account source operations a vault request path uses. A source
 * without `emptyRosterCause` never names why the vault serves no account.
 */
export type VaultRequestSource = Pick<
  AntigravityVaultAccountSource,
  'refresh' | 'routes' | 'admit' | 'reportServedStatus'
> &
  Partial<
    Pick<
      AntigravityVaultAccountSource,
      | 'emptyRosterCause'
      | 'retryAfter401'
      | 'reportCondition'
      | 'clearCondition'
    >
  >

type VaultSendSource = Pick<
  VaultRequestSource,
  | 'admit'
  | 'reportServedStatus'
  | 'retryAfter401'
  | 'reportCondition'
  | 'clearCondition'
>

/**
 * The vault account source operations durable selection state uses. A source
 * without `commitStates` records each quota reading in its own commit.
 */
export type VaultStateSource = Pick<
  AntigravityVaultAccountSource,
  'attribution' | 'commitState'
> &
  Partial<Pick<AntigravityVaultAccountSource, 'commitStates'>>

/**
 * A vault-backed pool row: selection metadata plus the vault route it was
 * listed under.
 */
export type VaultAccountRow = SelectableAccount & {
  route: VaultRouteRef
}

/**
 * Selection rows for the vault's selectable routes, in roster order, with
 * no selection history.
 */
export function vaultAccountRows(
  routes: readonly VaultRouteRef[],
): VaultAccountRow[] {
  return routes.map((route, index) => ({
    index,
    enabled: true,
    lastUsed: 0,
    rateLimitResetTimes: {},
    touchedForQuota: {},
    route,
    ...(route.email !== undefined ? { email: route.email } : {}),
  }))
}

/**
 * A vault row's identity for `AccountSelector.replaceAccounts`: its route,
 * credential and asserted account. A route that now names another
 * credential or account is a different row.
 */
export function vaultAccountRowKey(row: VaultAccountRow): string {
  return JSON.stringify([
    row.route.routeId,
    row.route.credentialId,
    row.route.accountIdentity,
  ])
}

/**
 * Keeps a vault row's in-memory selection state across a roster re-read and
 * takes only the route's display fields from the fresh roster. The pool
 * reconciles newer shared quota readings, limit marks and clears separately.
 */
export function refreshVaultAccountRow(
  prior: VaultAccountRow,
  fresh: VaultAccountRow,
): void {
  prior.route = fresh.route
  if (fresh.email === undefined) delete prior.email
  else prior.email = fresh.email
}

/**
 * One physical send's grant from one vault receipt. The access token is a
 * non-enumerable property, as the source served it, so spreading or
 * serializing a grant never copies it.
 */
class VaultSendGrant implements RequestSendAdmission {
  declare readonly accessToken: string
  readonly fromKeptReceipt?: true
  readonly credentialId: string
  readonly accountIdentity: string
  readonly recordVersion: number
  readonly projectId: string
  readonly report401: (status: number) => Promise<unknown>
  readonly reportCondition?: RequestSendAdmission['reportCondition']
  readonly clearCondition?: RequestSendAdmission['clearCondition']

  constructor(
    admission: Awaited<ReturnType<VaultRequestSource['admit']>>,
    source: VaultSendSource,
  ) {
    Object.defineProperty(this, 'accessToken', {
      value: admission.accessToken,
      enumerable: false,
    })
    this.credentialId = admission.credentialId
    this.accountIdentity = admission.accountIdentity
    this.recordVersion = admission.recordVersion
    this.projectId = admission.projectId
    this.fromKeptReceipt = admission.fromKeptReceipt
    this.report401 = (status) => source.reportServedStatus(admission, status)
    this.reportCondition = source.reportCondition?.bind(source, admission)
    this.clearCondition = source.clearCondition?.bind(source, admission)
  }
}

/**
 * The shared engine's `vault` credential domain over a vault account source.
 * `onAdmitted` receives each receipt's non-secret attribution, taken by the
 * same source, with the row it was taken for (see
 * `createVaultSelectionState`).
 */
export function createVaultRequestCredentials(
  source: VaultSendSource,
  onAdmitted?: {
    readonly source: Pick<VaultStateSource, 'attribution'>
    admitted(row: VaultAccountRow, attribution: VaultStateAttribution): void
  },
): VaultRequestCredentials<VaultAccountRow> {
  const issued = new WeakMap<
    RequestSendAdmission,
    Awaited<ReturnType<VaultRequestSource['admit']>>
  >()
  return {
    domain: 'vault',
    routingCandidate: (row) => ({
      accountId: row.route.accountIdentity,
      credentialId: row.route.credentialId,
    }),
    ...(source.retryAfter401 && {
      retryAfter401(
        served: RequestSendAdmission,
        current: RequestSendAdmission | undefined,
        site: string,
      ) {
        const original = issued.get(served)
        if (!original)
          throw new Error('Retry requires an original vault admission')
        return source.retryAfter401!(
          original,
          current && issued.get(current),
          site,
        )
      },
    }),
    async admit({ account, signal }) {
      const admission = await source.admit(account.route, signal)
      if (onAdmitted)
        onAdmitted.admitted(account, onAdmitted.source.attribution(admission))
      const grant = new VaultSendGrant(admission, source)
      issued.set(grant, admission)
      return grant
    },
  }
}

// ---------------------------------------------------------------------------
// Durable selection state
// ---------------------------------------------------------------------------

/**
 * The selection fields a vault row keeps across restarts. Everything else a
 * row holds is either the vault's (the route, enabled) or in memory only
 * (per-quota-key touches, failure counters).
 */
type DurableSelection = Pick<
  VaultProviderMetadata,
  | 'lastUsed'
  | 'lastSwitchReason'
  | 'rateLimitResetTimes'
  | 'rateLimitWrittenAt'
  | 'rateLimitWindow'
  | 'rateLimitCause'
  | 'rateLimitRemovedAt'
  | 'rateLimitClearedAt'
  | 'coolingDownUntil'
  | 'cooldownReason'
  | 'fingerprint'
  | 'fingerprintHistory'
  | 'dailyRequestCounts'
>

function present<T>(value: T | null | undefined): T | undefined {
  return value === null ? undefined : value
}

/** Keep quota and extensions, but omit `observed`: the state writer stamps receipt attribution itself. */
function withMetadata(
  current: VaultAccountState | undefined,
  metadata: VaultProviderMetadata,
): VaultAccountStateValue {
  return {
    metadata,
    ...(current?.quota !== undefined ? { quota: current.quota } : {}),
    ...(current?.extensions !== undefined
      ? { extensions: current.extensions }
      : {}),
  }
}

function storedResets(
  resets: VaultAccountRow['rateLimitResetTimes'],
): Record<string, number> {
  const stored: Record<string, number> = {}
  for (const [key, at] of Object.entries(resets))
    if (typeof at === 'number') stored[key] = at
  return stored
}

/** The row's quota groups from a stored quota reading. */
export function cachedQuotaOf(
  quota: QuotaState,
): VaultAccountRow['cachedQuota'] {
  const groups = quota.cachedQuota
  if (groups == null) return undefined
  const out: NonNullable<VaultAccountRow['cachedQuota']> = {}
  for (const name of ['gemini', 'non-gemini', 'gemini-argon'] as const) {
    const group = groups[name]
    if (group === undefined) continue
    out[name] = {
      modelCount: group.modelCount,
      ...(group.remainingFraction != null
        ? { remainingFraction: group.remainingFraction }
        : {}),
      ...(group.resetTime != null ? { resetTime: group.resetTime } : {}),
      ...(group.windows != null
        ? {
            windows: group.windows.map((window) => ({
              window: window.window,
              remainingFraction: window.remainingFraction,
              ...(window.resetTime != null
                ? { resetTime: window.resetTime }
                : {}),
            })),
          }
        : {}),
    }
  }
  return out
}

/** The row's durable selection fields as provider metadata. */
function durableSelectionOf(row: VaultAccountRow): DurableSelection {
  return {
    lastUsed: row.lastUsed,
    ...(row.lastSwitchReason !== undefined
      ? { lastSwitchReason: row.lastSwitchReason }
      : {}),
    rateLimitResetTimes: storedResets(row.rateLimitResetTimes),
    rateLimitWrittenAt: storedResets(row.rateLimitWrittenAt ?? {}),
    ...(row.rateLimitWindow
      ? { rateLimitWindow: { ...row.rateLimitWindow } }
      : {}),
    ...(row.rateLimitCause
      ? { rateLimitCause: { ...row.rateLimitCause } }
      : {}),
    ...(row.rateLimitRemovedAt
      ? { rateLimitRemovedAt: { ...row.rateLimitRemovedAt } }
      : {}),
    ...(row.rateLimitClearedAt !== undefined
      ? { rateLimitClearedAt: row.rateLimitClearedAt }
      : {}),
    ...(row.coolingDownUntil !== undefined
      ? { coolingDownUntil: row.coolingDownUntil }
      : {}),
    ...(row.cooldownReason !== undefined
      ? { cooldownReason: row.cooldownReason }
      : {}),
    ...(row.fingerprint !== undefined
      ? { fingerprint: structuredClone(row.fingerprint) }
      : {}),
    ...(row.fingerprintHistory !== undefined
      ? { fingerprintHistory: structuredClone(row.fingerprintHistory) }
      : {}),
    ...(row.dailyRequestCounts !== undefined
      ? { dailyRequestCounts: { ...row.dailyRequestCounts } }
      : {}),
  }
}

function loadDurableRateLimits(
  row: VaultAccountRow,
  metadata: VaultProviderMetadata,
): void {
  const resets = present(metadata.rateLimitResetTimes)
  if (resets !== undefined) {
    const copy: VaultAccountRow['rateLimitResetTimes'] = {}
    for (const [key, at] of Object.entries(resets))
      if (typeof at === 'number') copy[key] = at
    row.rateLimitResetTimes = copy
  }
  row.rateLimitWrittenAt = Object.fromEntries(
    Object.entries(metadata.rateLimitWrittenAt ?? {}).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number',
    ),
  )
  row.rateLimitClearedAt = metadata.rateLimitClearedAt ?? undefined
  row.rateLimitWindow = metadata.rateLimitWindow && {
    ...metadata.rateLimitWindow,
  }
  row.rateLimitCause = metadata.rateLimitCause
    ? { ...metadata.rateLimitCause }
    : undefined
  row.rateLimitRemovedAt = metadata.rateLimitRemovedAt && {
    ...metadata.rateLimitRemovedAt,
  }
  reconcileRemovedRateLimits(row)
}

/** Puts stored selection fields onto a fresh row. */
function applyDurableSelection(
  row: VaultAccountRow,
  metadata: VaultProviderMetadata,
): void {
  row.lastUsed = metadata.lastUsed
  const reason = present(metadata.lastSwitchReason)
  if (reason !== undefined) row.lastSwitchReason = reason
  loadDurableRateLimits(row, metadata)
  const until = present(metadata.coolingDownUntil)
  const cooldownReason = present(metadata.cooldownReason)
  if (until !== undefined && cooldownReason !== undefined) {
    row.coolingDownUntil = until
    row.cooldownReason = cooldownReason
  }
  const fingerprint = present(metadata.fingerprint)
  if (fingerprint !== undefined) row.fingerprint = structuredClone(fingerprint)
  const history = present(metadata.fingerprintHistory)
  if (history !== undefined) row.fingerprintHistory = structuredClone(history)
  const verification = present(metadata.verificationRequired)
  if (verification !== undefined) row.verificationRequired = verification
  const verificationAt = present(metadata.verificationRequiredAt)
  if (verificationAt !== undefined) row.verificationRequiredAt = verificationAt
  const verificationReason = present(metadata.verificationRequiredReason)
  if (verificationReason !== undefined)
    row.verificationRequiredReason = verificationReason
  const verificationUrl = present(metadata.verificationUrl)
  if (verificationUrl !== undefined) row.verificationUrl = verificationUrl
  const ineligible = present(metadata.accountIneligible)
  if (ineligible !== undefined) row.accountIneligible = ineligible
  const ineligibleAt = present(metadata.accountIneligibleAt)
  if (ineligibleAt !== undefined) row.accountIneligibleAt = ineligibleAt
  const ineligibleReason = present(metadata.accountIneligibleReason)
  if (ineligibleReason !== undefined)
    row.accountIneligibleReason = ineligibleReason
  const eligibilityAt = present(metadata.eligibilityStateUpdatedAt)
  if (eligibilityAt !== undefined) row.eligibilityStateUpdatedAt = eligibilityAt
  const counts = present(metadata.dailyRequestCounts)
  if (counts !== undefined) row.dailyRequestCounts = { ...counts }
}

/** Whether stored state was written for exactly this row's route and credential. */
function stateBelongsTo(
  state: VaultAccountState,
  row: VaultAccountRow,
): boolean {
  return (
    state.observed.routeId === row.route.routeId &&
    state.observed.credentialId === row.route.credentialId
  )
}

export interface VaultSelectionStateOptions {
  /** The vault source's attribution-fenced state commits. */
  readonly source: Pick<VaultStateSource, 'commitState' | 'commitStates'>
  /** Reads the provider-state file the source commits to. */
  readonly readState: () => Promise<VaultProviderStateFile>
  readonly now?: () => number
  /** Enables debounced saves using cancellable scheduling. */
  readonly scheduleSave?: (callback: () => void, delayMs: number) => () => void
  /** Receives a refused or failed write; the observation is then dropped. */
  readonly onError?: (error: unknown) => void
}

export interface VaultSelectionState {
  /** The selector's sink: every reported transition marks its row changed. */
  readonly sink: SelectionSink<VaultAccountRow>
  /** Records the receipt attribution that last served `row`. */
  admitted(row: VaultAccountRow, attribution: VaultStateAttribution): void
  /**
   * Restores stored selection state onto fresh rows. A row takes state only
   * when that state was last written for the same asserted account, route
   * and credential. For keys already in the pool, load only the evidence
   * the pool uses to reconcile its live row.
   */
  hydrate(
    rows: readonly VaultAccountRow[],
    keptKeys?: ReadonlySet<string>,
  ): Promise<void>
  /**
   * Writes each changed row's selection state, attributed to the receipt
   * that last served it. A row not yet served in this process has no
   * attribution and stays changed until it is. The source refuses a write
   * whose credential, account or record version the vault no longer serves.
   * During shutdown, every write uses the shared deadline and the flush
   * rejects if any pending write is not confirmed.
   */
  flush(shutdownDeadline?: AbortSignal): Promise<void>
  /** Records a quota reading taken with the receipt `attribution` names. */
  recordQuota(
    attribution: VaultStateAttribution,
    quota: QuotaState,
    signal?: AbortSignal,
  ): Promise<VaultProviderStateCommitResult>
  /**
   * Records several quota readings, each taken with the receipt its
   * `attribution` names, in one provider-state commit when the source can
   * batch them (otherwise one commit each). Each reading is attributed on its
   * own: one the source refuses is `refused` and dropped, and the others are
   * still written. A failure of a batch's single write leaves all of its
   * readings `uncertain`. Results are in reading order.
   */
  recordQuotas(
    readings: readonly VaultQuotaRecord[],
    signal?: AbortSignal,
  ): Promise<VaultProviderStateBatchResult[]>
}

/** One quota reading and the receipt attribution that binds its write. */
export interface VaultQuotaRecord {
  readonly attribution: VaultStateAttribution
  readonly quota: QuotaState
}

/** Replaces an account's stored quota and keeps its other state. */
type LegacyLimitStamps = Record<string, { reset: number; writtenAt: number }>

// A stalled vault verification must release the roster and state locks even if the caller never aborts.
const VAULT_STATE_COMMIT_DEADLINE_MS = 30_000
const VAULT_SELECTION_SAVE_DEBOUNCE_MS = 1_000

async function withVaultStateCommitDeadline<T>(
  commit: (signal: AbortSignal) => Promise<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  const deadline = AbortSignal.timeout(VAULT_STATE_COMMIT_DEADLINE_MS)
  if (!callerSignal) return commit(deadline)
  if (callerSignal.aborted) return commit(callerSignal)
  // Early Node 20 releases lack AbortSignal.any, so forward both by hand and
  // keep whichever reason arrives first.
  const combined = new AbortController()
  const fromCaller = () => combined.abort(callerSignal.reason)
  const fromDeadline = () => combined.abort(deadline.reason)
  callerSignal.addEventListener('abort', fromCaller, { once: true })
  deadline.addEventListener('abort', fromDeadline, { once: true })
  try {
    return await commit(combined.signal)
  } finally {
    callerSignal.removeEventListener('abort', fromCaller)
    deadline.removeEventListener('abort', fromDeadline)
  }
}

function isPermanentStateWriteFailure(error: unknown): boolean {
  if (error instanceof VaultProviderStateError)
    return (
      error.kind === 'binding-stale' || error.kind === 'invalid-attribution'
    )
  if (error instanceof AntigravityVaultSourceError)
    return (
      error.reason === 'version-changed' ||
      error.reason === 'sidecar-not-configured' ||
      error.kind === 'route-unavailable' ||
      error.kind === 'identity-contradicted' ||
      error.kind === 'identity-unasserted' ||
      error.kind === 'api-key-refused' ||
      error.kind === 'project-missing' ||
      error.kind === 'invalid-receipt'
    )
  if (!(error instanceof Error)) return false
  if (error.name === 'ClaustrumConsumerError' && 'kind' in error)
    return (
      error.kind === 'route-unavailable' ||
      error.kind === 'route-declined' ||
      error.kind === 'identity-changed' ||
      error.kind === 'identity-unasserted' ||
      error.kind === 'invalid-material'
    )
  if (error.name === 'ClaustrumCredentialError' && 'code' in error)
    return (
      error.code === 'not_found' ||
      error.code === 'declined' ||
      error.code === 'disabled' ||
      error.code === 'identity_changed' ||
      error.code === 'missing_identity' ||
      error.code === 'invalid_record_version'
    )
  return false
}

function legacyLimitKey(
  by: Pick<
    VaultStateAttribution,
    'accountIdentity' | 'routeId' | 'credentialId'
  >,
): string {
  return JSON.stringify([by.accountIdentity, by.routeId, by.credentialId])
}

/**
 * Keep a newer dated reading, but let a valid check replace a clock-skewed
 * future timestamp. An undated incoming reading is not refused.
 */
function hasNewerQuotaReading(
  stored: Pick<QuotaState, 'cachedQuotaUpdatedAt'> | undefined,
  incoming: Pick<QuotaState, 'cachedQuotaUpdatedAt'>,
  now: number,
): boolean {
  const previousAt = stored?.cachedQuotaUpdatedAt
  const observedAt = incoming.cachedQuotaUpdatedAt
  return (
    typeof previousAt === 'number' &&
    previousAt <= now &&
    typeof observedAt === 'number' &&
    (observedAt > now || observedAt < previousAt)
  )
}

function quotaUpdate(
  quota: QuotaState,
  now: () => number,
  legacy: LegacyLimitStamps = {},
): (
  current: VaultAccountState | undefined,
) => VaultAccountStateValue | undefined {
  return (current) => {
    // The update runs under the provider-state lock, so a check that ends
    // late cannot replace a newer reading or its rate-limit decision.
    // `undefined` makes the commit `unchanged`.
    const at = now()
    if (hasNewerQuotaReading(current?.quota, quota, at)) return undefined
    return {
      ...(current?.metadata !== undefined
        ? {
            metadata: applyRateLimitReadingUpdate(
              stampLoadedLegacyLimits(current.metadata, legacy),
              rateLimitReadingUpdateOf(quota),
              at,
            ),
          }
        : {}),
      quota,
      ...(current?.extensions !== undefined
        ? { extensions: current.extensions }
        : {}),
    }
  }
}

function stampLoadedLegacyLimits(
  metadata: VaultProviderMetadata,
  legacy: LegacyLimitStamps,
): VaultProviderMetadata {
  const written = { ...metadata.rateLimitWrittenAt }
  let changed = false
  for (const [key, stamp] of Object.entries(legacy)) {
    if (
      metadata.rateLimitResetTimes?.[key] === stamp.reset &&
      metadata.rateLimitRemovedAt?.[key] === undefined &&
      written[key] == null
    ) {
      written[key] = stamp.writtenAt
      changed = true
    }
  }
  return changed ? { ...metadata, rateLimitWrittenAt: written } : metadata
}

/**
 * Durable selection state for vault rows, kept in the vault source's
 * credential-free provider-state file by asserted account. The selector
 * stays the only selection policy: this only saves and restores the fields
 * it already maintains.
 */
export function createVaultSelectionState(
  options: VaultSelectionStateOptions,
): VaultSelectionState {
  const now = options.now ?? (() => Date.now())
  const attributions = new WeakMap<VaultAccountRow, VaultStateAttribution>()
  const changed = new Set<VaultAccountRow>()
  const limitClears = new WeakMap<VaultAccountRow, Map<string, boolean>>()
  const accessVerdicts = new WeakMap<VaultAccountRow, AccessVerdict[]>()
  const legacyLoads = new Map<string, LegacyLimitStamps>()
  const commit: VaultStateSource['commitState'] = (
    attribution,
    update,
    signal,
  ) =>
    withVaultStateCommitDeadline(
      (boundedSignal) =>
        options.source.commitState(attribution, update, boundedSignal),
      signal,
    )
  let writing: Promise<void> = Promise.resolve()
  let ordinaryWrite: AbortController | undefined
  let shutdownFlush: Promise<void> | undefined
  let cancelPendingSave: (() => void) | undefined
  const cancelDebouncedSave = () => {
    cancelPendingSave?.()
    cancelPendingSave = undefined
  }
  const mark = (row: VaultAccountRow) => {
    changed.add(row)
    if (!options.scheduleSave || shutdownFlush) return
    // Let a request save its marks as a batch, but don't wait for another request.
    cancelDebouncedSave()
    cancelPendingSave = options.scheduleSave(() => {
      cancelPendingSave = undefined
      void flush().catch(report)
    }, VAULT_SELECTION_SAVE_DEBOUNCE_MS)
  }
  const report = (error: unknown) => {
    try {
      options.onError?.(error)
    } catch {
      // A diagnostic callback cannot change what was written.
    }
  }

  const writeRow = async (
    row: VaultAccountRow,
    deadline?: AbortSignal,
  ): Promise<void> => {
    const attribution = attributions.get(row)
    if (attribution === undefined) {
      // Rows that never sent a request have no attribution to authorize a shutdown write.
      if (deadline) changed.delete(row)
      return
    }
    changed.delete(row)
    const { coolingDownUntil, cooldownReason, ...selection } =
      durableSelectionOf(row)
    const cleared = limitClears.get(row)
    limitClears.delete(row)
    const verdicts = accessVerdicts.get(row)
    accessVerdicts.delete(row)
    const retain = () => {
      // Re-read the row on retry and keep its newer marks and verdicts.
      changed.add(row)
      if (cleared)
        limitClears.set(
          row,
          new Map([...cleared, ...(limitClears.get(row) ?? [])]),
        )
      if (verdicts)
        accessVerdicts.set(row, [
          ...verdicts,
          ...(accessVerdicts.get(row) ?? []),
        ])
    }
    const ordinary = deadline ? undefined : new AbortController()
    if (ordinary) ordinaryWrite = ordinary
    const expired = () => deadline?.aborted || ordinary?.signal.aborted
    try {
      const update: Parameters<VaultStateSource['commitState']>[1] = (
        current,
      ) => {
        let metadata = applyRateLimitObservation(
          {
            ...(current?.metadata ?? { addedAt: now() }),
            ...selection,
            rateLimitResetTimes: current?.metadata?.rateLimitResetTimes,
            rateLimitWrittenAt: current?.metadata?.rateLimitWrittenAt,
            rateLimitWindow: current?.metadata?.rateLimitWindow,
            rateLimitCause: current?.metadata?.rateLimitCause,
            rateLimitRemovedAt: mergeRateLimitRemovalStamps(
              current?.metadata?.rateLimitRemovedAt,
              selection.rateLimitRemovedAt,
            ),
            ...(Math.max(
              current?.metadata?.rateLimitClearedAt ?? 0,
              selection.rateLimitClearedAt ?? 0,
            ) > 0
              ? {
                  rateLimitClearedAt: Math.max(
                    current?.metadata?.rateLimitClearedAt ?? 0,
                    selection.rateLimitClearedAt ?? 0,
                  ),
                }
              : {}),
          },
          selection.rateLimitResetTimes ?? {},
          selection.rateLimitWrittenAt ?? {},
          selection.rateLimitWindow,
          selection.rateLimitCause,
        )
        // Cooldown has no write time. Prefer the later expiry and its reason.
        if (
          coolingDownUntil != null &&
          cooldownReason != null &&
          (metadata.coolingDownUntil == null ||
            coolingDownUntil > metadata.coolingDownUntil)
        ) {
          metadata = applyCooldownObservation(metadata, {
            until: coolingDownUntil,
            reason: cooldownReason,
          })
        }
        for (const verdict of verdicts ?? []) {
          const applied = applyAccessVerdict(metadata, verdict)
          if (applied) {
            metadata = applied.metadata
            // A cleared verification verdict no longer has a verification
            // timestamp. Keep its time so an older verdict cannot restore it.
            if (verdict.kind === 'cleared')
              metadata.eligibilityStateUpdatedAt = verdict.observedAt
          }
        }
        if (cleared) {
          const resets = { ...metadata.rateLimitResetTimes }
          const written = { ...metadata.rateLimitWrittenAt }
          const windows = metadata.rateLimitWindow && {
            ...metadata.rateLimitWindow,
          }
          const causes = metadata.rateLimitCause && {
            ...metadata.rateLimitCause,
          }
          for (const [key, clear] of cleared) {
            if (!clear) continue
            delete resets[key]
            delete written[key]
            if (windows) delete windows[key]
            if (causes) delete causes[key]
          }
          metadata = {
            ...metadata,
            rateLimitResetTimes: resets,
            rateLimitWrittenAt: written,
            ...(windows ? { rateLimitWindow: windows } : {}),
            ...(causes ? { rateLimitCause: causes } : {}),
          }
        }
        if (current?.quota)
          metadata = applyRateLimitReadingUpdate(
            metadata,
            rateLimitReadingUpdateOf(current.quota),
            now(),
          )
        return {
          metadata,
          ...(current?.quota !== undefined ? { quota: current.quota } : {}),
          ...(current?.extensions !== undefined
            ? { extensions: current.extensions }
            : {}),
        }
      }
      const result = deadline
        ? await options.source.commitState(attribution, update, deadline)
        : await commit(attribution, update, ordinary?.signal)
      if (expired()) {
        retain()
        return
      }
      if (result.status === 'written' || result.status === 'cleared') return

      retain()
      report(
        result.status === 'uncertain'
          ? result.error
          : new Error('Vault selection state was not written.'),
      )
    } catch (error) {
      if (!isPermanentStateWriteFailure(error)) retain()
      if (!expired()) report(error)
    } finally {
      if (ordinary) ordinaryWrite = undefined
    }
  }

  const flush = (deadline?: AbortSignal): Promise<void> => {
    cancelDebouncedSave()
    if (shutdownFlush) return deadline ? shutdownFlush : writing
    if (deadline) {
      const unsaved = new Error(
        'Vault selection state was not confirmed before shutdown.',
      )
      const expired = Promise.withResolvers<never>()
      const abort = () => {
        ordinaryWrite?.abort(deadline.reason)
        expired.reject(unsaved)
      }
      deadline.addEventListener('abort', abort, { once: true })
      if (deadline.aborted) abort()
      const drain = writing.then(async () => {
        for (const row of [...changed]) {
          if (deadline.aborted) return
          await writeRow(row, deadline)
        }
        if (changed.size > 0) throw unsaved
      })
      // A commit may not observe cancellation until it reaches the next I/O
      // boundary. Report it as unconfirmed without waiting for its result.
      shutdownFlush = Promise.race([expired.promise, drain]).finally(() =>
        deadline.removeEventListener('abort', abort),
      )
      return shutdownFlush
    }
    writing = writing.then(async () => {
      for (const row of [...changed]) {
        if (shutdownFlush) break
        await writeRow(row)
      }
    })
    return writing
  }

  return {
    sink: {
      rateLimit(row, key, resetAt) {
        let keys = limitClears.get(row)
        if (!keys) {
          keys = new Map()
          limitClears.set(row, keys)
        }
        // A new mark also cancels any pending clear for this key.
        keys.set(key, resetAt === 'clear')
        mark(row)
      },
      cooldown: mark,
      switched: mark,
      lastUsed: mark,
      usage: mark,
      accessVerdict(row, verdict) {
        const pending = accessVerdicts.get(row)
        if (pending) pending.push(verdict)
        else accessVerdicts.set(row, [verdict])
        mark(row)
      },
      fingerprint: mark,
      requestSave: () => {
        void flush()
      },
    },
    admitted(row, attribution) {
      attributions.set(row, attribution)
    },
    async hydrate(rows, keptKeys) {
      const file = await options.readState()
      for (const row of rows) {
        const identity = row.route.accountIdentity
        if (!Object.hasOwn(file.accounts, identity)) continue
        const state = file.accounts[identity]
        if (state === undefined || !stateBelongsTo(state, row)) continue
        const kept = keptKeys?.has(vaultAccountRowKey(row))
        if (state.metadata !== undefined) {
          if (kept) loadDurableRateLimits(row, state.metadata)
          else applyDurableSelection(row, state.metadata)
        }
        const stamped = kept ? [] : stampRateLimitWrites(row, now())
        if (stamped.length) {
          const legacyKey = legacyLimitKey({
            ...state.observed,
            accountIdentity: identity,
          })
          const legacy = legacyLoads.get(legacyKey) ?? {}
          for (const key of stamped)
            legacy[key] = {
              reset: row.rateLimitResetTimes[key]!,
              writtenAt: row.rateLimitWrittenAt![key]!,
            }
          legacyLoads.set(legacyKey, legacy)
          try {
            await commit(
              { ...state.observed, accountIdentity: identity },
              (current) => {
                if (!current?.metadata) return undefined
                const written = { ...current.metadata.rateLimitWrittenAt }
                for (const key of stamped) {
                  if (
                    current.metadata.rateLimitResetTimes?.[key] ===
                      row.rateLimitResetTimes[key] &&
                    current.metadata.rateLimitRemovedAt?.[key] === undefined &&
                    written[key] == null
                  )
                    written[key] = row.rateLimitWrittenAt?.[key] ?? now()
                }
                return withMetadata(current, {
                  ...current.metadata,
                  rateLimitWrittenAt: written,
                })
              },
            )
          } catch (error) {
            report(error)
          }
        }
        if (state.quota !== undefined) {
          const cached = cachedQuotaOf(state.quota)
          if (cached !== undefined) row.cachedQuota = cached
          const updatedAt = present(state.quota.cachedQuotaUpdatedAt)
          if (updatedAt !== undefined) row.cachedQuotaUpdatedAt = updatedAt
        }
      }
    },
    flush,
    recordQuota(attribution, quota, signal) {
      return commit(
        attribution,
        quotaUpdate(quota, now, legacyLoads.get(legacyLimitKey(attribution))),
        signal,
      )
    },
    async recordQuotas(readings, callerSignal) {
      const entries = readings.map(({ attribution, quota }) => ({
        attribution,
        update: quotaUpdate(
          quota,
          now,
          legacyLoads.get(legacyLimitKey(attribution)),
        ),
      }))
      return withVaultStateCommitDeadline(async (signal) => {
        if (options.source.commitStates)
          return options.source.commitStates(entries, signal)
        const results: VaultProviderStateBatchResult[] = []
        for (const { attribution, update } of entries) {
          if (signal.aborted) {
            results.push({ status: 'refused', error: signal.reason })
            continue
          }
          try {
            results.push(
              await options.source.commitState(attribution, update, signal),
            )
          } catch (error) {
            results.push({ status: 'refused', error })
          }
        }
        return results
      }, callerSignal)
    },
  }
}

// ---------------------------------------------------------------------------
// The vault account pool
// ---------------------------------------------------------------------------

export interface VaultAccountPoolOptions {
  readonly source: VaultRequestSource
  readonly healthTracker?: AccountSelectorOptions<VaultAccountRow>['healthTracker']
  readonly tokenTracker?: AccountSelectorOptions<VaultAccountRow>['tokenTracker']
  /**
   * Makes the pool's selection state durable (see
   * `createVaultSelectionState`): the same source's attribution and fenced
   * commit, and a reader of the provider-state file it commits to. Without
   * it, selection state lives in memory only.
   */
  readonly durable?: {
    readonly source: VaultStateSource
    readonly readState: () => Promise<VaultProviderStateFile>
    /** Saves marked rows even if no request asks to save them. */
    readonly debounceSave?: boolean
    /** The file read by readState; without its path, kept rows cannot skip reads. */
    readonly stateFile?: string
    /** Reports a failed kept-row read without any error or file details. */
    readonly onReadFailure?: () => void
    /** Receives a refused or failed state write. */
    readonly onError?: (error: unknown) => void
  }
  readonly now?: () => number
  /** Cancellable scheduling on the same clock as `now`. */
  readonly schedule?: (callback: () => void, delayMs: number) => () => void
  /**
   * The host's message for a request that finds no account, given why the
   * source's roster is empty; undefined keeps the general vault remedy.
   * Without it, requests always get the general remedy.
   */
  readonly emptyRosterRefusal?: (
    cause: EmptyVaultRosterCause,
  ) => string | undefined
}

/**
 * One host location's vault-held accounts for the shared request engine:
 * the one `AccountSelector` over the vault's routes, the engine's vault
 * credentials, and (with `readState`) the selector's durable state. Both
 * OpenCode hosts build their vault request path on this, so a location has
 * exactly one authoritative selector and one place its state is saved.
 */
export interface VaultAccountPool {
  readonly selector: AccountSelector<VaultAccountRow>
  readonly credentials: VaultRequestCredentials<VaultAccountRow>
  /** The durable selection state, when the pool has a state file. */
  readonly state: VaultSelectionState | undefined
  /**
   * Brings the rows up to date with the source's roster: the first call
   * reads the roster from the vault, retrying a stalled read once after
   * `VAULT_REFRESH_STALL_MS` (a failed read is retried by the next call); later
   * calls take the source's last committed routes. New rows get their stored
   * state; kept rows reconcile newer stored quota and limit clears without
   * replacing their in-memory selection state.
   */
  sync(signal?: AbortSignal): Promise<void>
  /** Uses only committed routes, without starting or waiting for discovery. */
  syncCached(): Promise<void>
  /** Briefly waits for first discovery, then renders committed routes even on failure. */
  syncForDisplay(signal?: AbortSignal): Promise<void>
  /** Re-reads the roster from the vault now, then syncs the rows. */
  refresh(signal?: AbortSignal): Promise<void>
  /** Writes pending selection state. */
  flush(shutdownDeadline?: AbortSignal): Promise<void>
  /** Clears only this vault account's stored marks. */
  clearLimits(row: VaultAccountRow): Promise<void>
}

/**
 * How long a vault roster refresh may stay pending before it counts as
 * stalled: a pool then stops waiting on its first read, and custody replaces
 * the source whose refresh it is (`recycleStalledSource`).
 */
export const VAULT_REFRESH_STALL_MS = 30_000

// Keeps menus responsive while letting a quick first roster read show up.
export const VAULT_DISPLAY_ROSTER_WAIT_MS = 2_000

async function providerStateSignature(
  path: string | undefined,
): Promise<string | null> {
  if (path === undefined) return null
  try {
    const info = await stat(path, { bigint: true })
    // Atomic replacement changes the inode even if size and mtime match.
    return info.isFile()
      ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
      : null
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return 'missing'
    // Fall back to the normal read when the file could not be identified.
    return null
  }
}

export function createVaultAccountPool(
  options: VaultAccountPoolOptions,
): VaultAccountPool {
  const { source, durable } = options
  const schedule =
    options.schedule ??
    ((callback: () => void, delayMs: number) => {
      const timer = setTimeout(callback, delayMs)
      timer.unref?.()
      return () => clearTimeout(timer)
    })
  const state = durable
    ? createVaultSelectionState({
        source: durable.source,
        readState: durable.readState,
        ...(durable.debounceSave ? { scheduleSave: schedule } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(durable.onError ? { onError: durable.onError } : {}),
      })
    : undefined
  const selector = new AccountSelector<VaultAccountRow>({
    ...(options.now ? { now: options.now } : {}),
    ...(options.healthTracker ? { healthTracker: options.healthTracker } : {}),
    ...(options.tokenTracker ? { tokenTracker: options.tokenTracker } : {}),
    ...(state ? { sink: state.sink } : {}),
  })
  const credentials = createVaultRequestCredentials(
    source,
    state && durable
      ? {
          source: durable.source,
          admitted: (row, attribution) => state.admitted(row, attribution),
        }
      : undefined,
  )
  const refusal = options.emptyRosterRefusal
  if (refusal)
    credentials.emptyRosterRefusal = () =>
      refusal(source.emptyRosterCause?.() ?? 'unknown')

  const clock = options.now ?? Date.now
  const refreshKeptRow = (prior: VaultAccountRow, fresh: VaultAccountRow) => {
    refreshVaultAccountRow(prior, fresh)
    const clearedAt = fresh.rateLimitClearedAt
    if (
      clearedAt !== undefined &&
      clearedAt > (prior.rateLimitClearedAt ?? 0)
    ) {
      prior.rateLimitClearedAt = clearedAt
      reconcileManualLimitClear(prior)
    }
    prior.rateLimitRemovedAt = mergeRateLimitRemovalStamps(
      prior.rateLimitRemovedAt,
      fresh.rateLimitRemovedAt,
    )
    reconcileRemovedRateLimits(prior)
    let reconcileReading = false
    for (const [key, reset] of Object.entries(fresh.rateLimitResetTimes)) {
      const writtenAt = fresh.rateLimitWrittenAt?.[key]
      const priorReset = prior.rateLimitResetTimes[key] ?? 0
      if (
        reset === undefined ||
        writtenAt === undefined ||
        writtenAt <= (prior.rateLimitClearedAt ?? 0) ||
        writtenAt <= (prior.rateLimitRemovedAt?.[key] ?? 0) ||
        reset < priorReset ||
        (reset === priorReset &&
          writtenAt <= (prior.rateLimitWrittenAt?.[key] ?? 0))
      )
        continue
      prior.rateLimitResetTimes[key] = reset
      prior.rateLimitWrittenAt ??= {}
      prior.rateLimitWrittenAt[key] = writtenAt
      const window = fresh.rateLimitWindow?.[key]
      if (window !== undefined) {
        prior.rateLimitWindow ??= {}
        prior.rateLimitWindow[key] = window
      } else if (prior.rateLimitWindow) delete prior.rateLimitWindow[key]
      const cause = fresh.rateLimitCause?.[key]
      if (cause !== undefined) {
        prior.rateLimitCause ??= {}
        prior.rateLimitCause[key] = cause
      } else if (prior.rateLimitCause) delete prior.rateLimitCause[key]
      reconcileReading = true
    }
    reconcileRemovedRateLimits(prior)
    const checkedAt = fresh.cachedQuotaUpdatedAt
    const priorCheckedAt = prior.cachedQuotaUpdatedAt ?? 0
    const now = clock()
    if (
      fresh.cachedQuota !== undefined &&
      checkedAt !== undefined &&
      checkedAt > 0 &&
      checkedAt <= now &&
      (priorCheckedAt > now || checkedAt > priorCheckedAt)
    ) {
      prior.cachedQuota = fresh.cachedQuota
      prior.cachedQuotaUpdatedAt = checkedAt
      reconcileReading = true
    }
    // The live row's existing reading may already invalidate an imported mark.
    if (reconcileReading) selector.reconcileQuotaReading(prior, false)
  }

  let hydratedSignature: string | null = null
  /** Stage stored evidence on fresh rows without changing the live pool. */
  const rowsFromSource = async () => {
    const rows = vaultAccountRows(source.routes())
    if (!state || !durable || rows.length === 0) return { rows }
    const signature = await providerStateSignature(durable.stateFile)
    const kept = new Set(selector.rows.map(vaultAccountRowKey))
    const added = rows.some((row) => !kept.has(vaultAccountRowKey(row)))
    if (!added && signature !== null && signature === hydratedSignature)
      return { rows }
    try {
      await state.hydrate(rows, kept)
    } catch (error) {
      if (added) throw error
      try {
        durable.onReadFailure?.()
      } catch {
        // A diagnostic must not prevent selection from the live rows.
      }
      return { rows, signature: null }
    }
    return { rows, signature }
  }
  const install = ({
    rows,
    signature,
  }: Awaited<ReturnType<typeof rowsFromSource>>) => {
    selector.replaceAccounts(rows, {
      keyOf: vaultAccountRowKey,
      refresh: refreshKeptRow,
    })
    // A first read abandoned after a stall never installs a signature.
    if (signature !== undefined) hydratedSignature = signature
  }
  const replace = async () => install(await rowsFromSource())

  let firstRead: Promise<void> | null = null
  // Numbers each first read, so one abandoned at the stall bound cannot touch
  // the state of the read that superseded it.
  let readGeneration = 0
  // When the pending first read began; null once it has settled.
  let firstReadStartedAt: number | null = null
  const readOnce = (): Promise<void> => {
    // A first read that has waited past the stall bound is abandoned, so this
    // call asks the source again. A source whose own refresh stalled is
    // replaced by its custody, so the new read can reach a working one.
    if (
      firstReadStartedAt !== null &&
      clock() - firstReadStartedAt >= VAULT_REFRESH_STALL_MS
    ) {
      firstRead = null
      firstReadStartedAt = null
    }
    if (firstRead) return firstRead
    const generation = ++readGeneration
    const current = () => generation === readGeneration
    firstReadStartedAt = clock()
    firstRead = (async () => {
      await source.refresh()
      const loaded = await rowsFromSource()
      if (current()) install(loaded)
    })().then(
      () => {
        if (current()) firstReadStartedAt = null
      },
      (error: unknown) => {
        if (current()) {
          firstRead = null
          firstReadStartedAt = null
        }
        throw error
      },
    )
    return firstRead
  }

  const waitForRead = async (
    read: Promise<unknown>,
    signal?: AbortSignal,
    remaining?: number,
  ): Promise<boolean> => {
    let cancelTimer: (() => void) | undefined
    let detachAbort: (() => void) | undefined
    try {
      // Discovery is shared with other callers. Cancel only this caller's
      // wait, leaving the read available to other requests.
      return await Promise.race([
        read.then(() => true),
        new Promise<false>((resolve, reject) => {
          const abort = () => reject(signal?.reason)
          signal?.addEventListener('abort', abort, { once: true })
          detachAbort = () => signal?.removeEventListener('abort', abort)
          if (remaining !== undefined)
            cancelTimer = schedule(() => resolve(false), remaining)
          if (signal?.aborted) abort()
        }),
      ])
    } finally {
      cancelTimer?.()
      detachAbort?.()
    }
  }
  const waitForFirstRoster = async (signal?: AbortSignal): Promise<void> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted()
      const read = readOnce()
      const remaining =
        firstReadStartedAt === null
          ? VAULT_REFRESH_STALL_MS
          : Math.max(0, VAULT_REFRESH_STALL_MS - (clock() - firstReadStartedAt))
      if (await waitForRead(read, signal, remaining)) return
      // At the first read's absolute stall bound, readOnce abandons it and
      // starts (or joins) one fresh read using the current source.
    }
    throw new Error(
      'The vault roster is not available yet. Check vault access and try the request again.',
    )
  }

  return {
    selector,
    credentials,
    state,
    async clearLimits(row) {
      if (!selector.has(row) || !durable)
        throw new Error('Limits could not be cleared. Refresh and try again.')
      await state?.flush()
      const receipt = await source.admit(row.route)
      const result = await withVaultStateCommitDeadline((signal) =>
        durable.source.commitState(
          durable.source.attribution(receipt),
          (current) =>
            withMetadata(
              current,
              clearAccountLimits(
                current?.metadata ?? { addedAt: clock(), lastUsed: 0 },
                clock(),
              ),
            ),
          signal,
        ),
      )
      if (result.status !== 'written' && result.status !== 'unchanged')
        throw new Error('Limits could not be cleared. Refresh and try again.')
      if (result.state?.metadata)
        applyDurableSelection(row, result.state.metadata)
    },
    async sync(signal) {
      const pending = firstRead
      await waitForFirstRoster(signal)
      // The first read just installed the rows; later calls re-sync.
      if (pending !== null) await replace()
    },
    syncCached: replace,
    async syncForDisplay(signal) {
      try {
        signal?.throwIfAborted()
        const read = readOnce()
        // Menu opening and its sections share one short discovery window,
        // rather than each waiting another two seconds on the same read.
        const remaining =
          firstReadStartedAt === null
            ? 0
            : Math.max(
                0,
                VAULT_DISPLAY_ROSTER_WAIT_MS - (clock() - firstReadStartedAt),
              )
        await waitForRead(read, signal, remaining)
      } catch {
        // A display uses committed routes when discovery fails or is cancelled.
      }
      await replace()
    },
    async refresh(signal) {
      const discovering = firstRead === null || firstReadStartedAt !== null
      await waitForFirstRoster(signal)
      if (!discovering) await waitForRead(source.refresh(), signal)
      await replace()
    },
    flush: async (shutdownDeadline) => {
      await state?.flush(shutdownDeadline)
    },
  }
}

// ---------------------------------------------------------------------------
// Quota checks
// ---------------------------------------------------------------------------

/**
 * A quota reading for one vault account, as the vault quota check returns
 * it: the summary and the credential-free admission attribution that binds
 * its write. Insula readings also carry their original observation time.
 */
export interface VaultQuotaAnswer {
  readonly quota: QuotaSummary
  readonly quotaAttribution?: VaultStateAttribution
  /** Producer observation time; a direct poll is dated when it starts. */
  readonly observedAt?: number
}

/** The stored quota reading for a summary taken at `at`. */
export function vaultQuotaState(quota: QuotaSummary, at: number): QuotaState {
  const cachedQuota: NonNullable<QuotaState['cachedQuota']> = {}
  for (const [name, group] of Object.entries(quota.groups)) {
    if (group === undefined) continue
    cachedQuota[name] = {
      modelCount: group.modelCount,
      ...(group.remainingFraction !== undefined
        ? { remainingFraction: group.remainingFraction }
        : {}),
      ...(group.resetTime !== undefined ? { resetTime: group.resetTime } : {}),
      ...(group.windows !== undefined
        ? {
            windows: group.windows.map((window) => ({
              window: window.window,
              remainingFraction: window.remainingFraction,
              ...(window.resetTime != null
                ? { resetTime: window.resetTime }
                : {}),
            })),
          }
        : {}),
    }
  }
  return { schemaVersion: 1, cachedQuota, cachedQuotaUpdatedAt: at }
}

/**
 * Checks quota for the selected routes (all rows for a manual check) and,
 * once every selected route has been fetched, records the readings through
 * the source's provider-state commit: all in one commit when the source can
 * batch them, otherwise one commit each (see
 * `VaultSelectionState.recordQuotas`). Each write is checked against the
 * route, credential and account its reading was fetched for, and the reading
 * keeps the time it was observed, not the time it is written. A row counts as
 * checked when its reading was written, or when a newer stored reading kept
 * it from being written: a manual check can finish after the background
 * check that observed later, and the newer reading must win. A reading with
 * an error, without an attribution, or whose write the source refuses
 * (another credential, account or a newer record version) is not checked and
 * is not shown, and does not stop the other readings from being written.
 * Two comparisons are independent. A dated reading older than the stored one
 * is not written. Separately, after the write, a reading is put on the row
 * that is still at that route, credential and account only when it isn't
 * older than the reading the row already holds.
 * An aborted `signal` stops the check: the remaining rows are not fetched,
 * and readings already fetched are not written.
 */
export async function checkVaultQuota(input: {
  readonly pool: Pick<VaultAccountPool, 'selector' | 'state'>
  /** Routes due for a background pull; omitted when checking the whole pool. */
  readonly routes?: readonly VaultRouteRef[]
  /** One vault account's quota check (the shared vault quota helper). */
  readonly fetchReading: (
    ref: VaultRouteRef,
    signal: AbortSignal,
  ) => Promise<VaultQuotaAnswer | undefined>
  readonly signal: AbortSignal
  readonly now?: () => number
  readonly onError?: (error: unknown) => void
  readonly onOutcome?: (reason: VaultQuotaReason, error?: unknown) => void
  readonly onStage?: (stage: 'fetch' | 'commit') => void
}): Promise<AntigravityQuotaCheckReport> {
  const state = input.pool.state
  const routes =
    input.routes ?? input.pool.selector.rows.map((row) => row.route)
  const now = input.now ?? (() => Date.now())
  const reportError = (error: unknown) => {
    try {
      input.onError?.(error)
    } catch {
      // A diagnostic callback cannot change the report.
    }
  }
  let checked = 0
  if (state === undefined) input.onOutcome?.('state-invalid')
  const readings: VaultQuotaRecord[] = []
  for (const route of routes) {
    if (input.signal.aborted || state === undefined) break
    try {
      input.onStage?.('fetch')
      const fetchStartedAt = now()
      const answer = await input.fetchReading(route, input.signal)
      input.signal.throwIfAborted()
      if (answer === undefined) {
        input.onOutcome?.('fetch-failed')
        continue
      }
      const attribution = answer.quotaAttribution
      if (answer.quota.error !== undefined) {
        input.onOutcome?.('fetch-failed')
        continue
      }
      if (attribution === undefined) {
        input.onOutcome?.('unattributed')
        continue
      }
      readings.push({
        attribution,
        quota: vaultQuotaState(
          answer.quota,
          answer.observedAt ?? fetchStartedAt,
        ),
      })
    } catch (error) {
      reportError(error)
    }
  }
  if (state === undefined || readings.length === 0 || input.signal.aborted)
    return { checked, notChecked: routes.length - checked }

  let results: VaultProviderStateBatchResult[]
  try {
    input.onStage?.('commit')
    input.signal.throwIfAborted()
    results = await state.recordQuotas(readings, input.signal)
  } catch (error) {
    // The whole commit failed, so no reading was written; each reading is
    // reported as it would be had its own commit failed this way.
    for (const _ of readings) reportError(error)
    return { checked, notChecked: routes.length - checked }
  }
  const liveByRoute = new Map(
    input.pool.selector.rows.map((row) => [row.route.routeId, row]),
  )
  for (const [at, { attribution, quota: reading }] of readings.entries()) {
    const result = results[at]
    if (result === undefined || result.status === 'refused') {
      reportError(
        result === undefined
          ? new Error('The provider-state commit returned no result')
          : result.error,
      )
      continue
    }
    if (
      result.status === 'unchanged' &&
      hasNewerQuotaReading(result.state?.quota, reading, now())
    ) {
      // The account already holds a newer reading, as the local store keeps
      // one: the check is complete and the older reading is dropped.
      checked += 1
      input.onOutcome?.('recorded')
      continue
    }
    if (result.status !== 'written') {
      input.onOutcome?.(
        result.status === 'uncertain' ? 'write-uncertain' : 'commit-unchanged',
        result.status === 'uncertain' ? result.error : undefined,
      )
      continue
    }
    checked += 1
    input.onOutcome?.('recorded')
    const live = liveByRoute.get(attribution.routeId)
    if (
      live?.route.credentialId === attribution.credentialId &&
      live.route.accountIdentity === attribution.accountIdentity &&
      !hasNewerQuotaReading(live, reading, now())
    ) {
      const cached = cachedQuotaOf(reading)
      if (cached !== undefined) live.cachedQuota = cached
      live.cachedQuotaUpdatedAt = reading.cachedQuotaUpdatedAt ?? undefined
      input.pool.selector.reconcileQuotaReading(live)
    }
  }
  return { checked, notChecked: routes.length - checked }
}
