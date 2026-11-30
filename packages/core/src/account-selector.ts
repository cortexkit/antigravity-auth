/**
 * Account selection, session pinning, rate-limit, cooldown, health, token,
 * toast and usage bookkeeping over one pool of rows, independent of where
 * the rows' credentials live.
 *
 * `AccountSelector` is the single owner of that state. The local
 * `AccountManager` delegates every selection method to one selector over its
 * `ManagedAccount` rows; a vault-backed pool builds a selector over rows that
 * carry only roster metadata. Selection policy reads only the
 * `SelectableAccount` fields, so a row type with a credential field (the
 * local one) and a row type without one (a vault's) select identically.
 *
 * Two helpers copy whole rows: `refreshSelectableRow` (the default refresh
 * of `replaceAccounts`) and `getAccountsSnapshot`. They copy every field a
 * row has, so they are for rows without credentials. A pool whose rows
 * carry credentials passes its own refresh and takes its own snapshots, as
 * the local `AccountManager` does.
 *
 * Persisting a transition is not the selector's concern. Each transition is
 * reported to an injected `SelectionSink` with the exact row object it was
 * decided for, at the point the original manager wrote it, so the owner of
 * the rows decides whether and where it is stored.
 */
import type {
  AccessVerdict,
  CooldownObservation,
  LastSwitchReason,
} from './account-repository-types.ts'
import type {
  AccountSelectionStrategy,
  CooldownReason,
  AccountModelFamily as ModelFamily,
  RateLimitCause,
  RateLimitStateV3,
} from './account-types.ts'
import {
  type Fingerprint,
  type FingerprintVersion,
  generateFingerprint,
  MAX_FINGERPRINT_HISTORY,
} from './fingerprint.ts'
import { getQuotaGroupForModel } from './model-registry.ts'
import type {
  QuotaGroup,
  QuotaGroupSummary,
  QuotaWindow,
} from './quota-types.ts'
import {
  type AccountWithMetrics,
  calculateBackoffMs,
  HealthScoreTracker,
  MAX_QUOTA_EXHAUSTED_BACKOFF_MS,
  type RateLimitReason,
  selectHybridAccount,
  TokenBucketTracker,
} from './rotation.ts'

export type BaseQuotaKey = ModelFamily
export type QuotaKey = BaseQuotaKey | `${BaseQuotaKey}:${string}`

/**
 * The fields of a pool row that selection and its bookkeeping read or set.
 * None of them is a credential: no refresh or access token, expiry, project,
 * refresh parts or repository ref. A row type may carry more fields (the
 * local `ManagedAccount` carries its credential); the selector never reads
 * them.
 */
export interface SelectableAccount {
  /** The row's position in the pool. It changes on reorder; never an identity. */
  index: number
  enabled: boolean
  lastUsed: number
  /**
   * Rate-limit reset time per quota key (see `getQuotaKey`): a model family,
   * optionally with a model. Unknown legacy keys remain inert persisted data.
   */
  rateLimitResetTimes: RateLimitStateV3
  rateLimitWrittenAt?: RateLimitStateV3
  rateLimitWindow?: Record<string, QuotaWindow>
  rateLimitCause?: Record<string, RateLimitCause>
  rateLimitRemovedAt?: Record<string, number>
  rateLimitClearedAt?: number
  lastSwitchReason?: LastSwitchReason
  coolingDownUntil?: number
  cooldownReason?: CooldownReason
  /** When each quota key last selected this row (in memory only). */
  touchedForQuota: Record<string, number>
  consecutiveFailures?: number
  /** Timestamp of last failure for TTL-based reset of consecutiveFailures */
  lastFailureTime?: number
  cachedQuota?: Partial<Record<QuotaGroup, QuotaGroupSummary>>
  cachedQuotaUpdatedAt?: number
  dailyRequestCounts?: { date: string; claude: number; gemini: number }
  email?: string
  fingerprint?: Fingerprint
  fingerprintHistory?: FingerprintVersion[]
  verificationRequired?: boolean
  verificationRequiredAt?: number
  verificationRequiredReason?: string
  verificationUrl?: string
  accountIneligible?: boolean
  accountIneligibleAt?: number
  accountIneligibleReason?: string
  eligibilityStateUpdatedAt?: number
}

export interface AccountSessionIdentity {
  id: string
  parentId?: string | null
}

/**
 * Where the selector reports each transition, with the exact row object it
 * was decided for. Every method is optional; an absent one drops that
 * effect. Methods are called synchronously, in the order the transitions
 * happen; whatever a sink throws reaches the selector's caller.
 */
export interface SelectionSink<A> {
  /** A rate-limit reset time was set for `key`, or (`'clear'`) dropped. */
  rateLimit?(row: A, key: QuotaKey, resetAt: number | 'clear'): void
  readingUpdate?(row: A, reading: RateLimitReadingUpdate): void
  /** A cooldown was set, or (`null`) cleared. */
  cooldown?(row: A, value: CooldownObservation): void
  /** The row was switched to for `reason`. */
  switched?(row: A, reason: LastSwitchReason): void
  /** The row was selected by hybrid selection or marked used at `at`. */
  lastUsed?(row: A, at: number): void
  /**
   * The pool-wide selection of `family` changed to `row` (`null`: none).
   * Session pins are in memory only and are not reported.
   */
  selection?(family: ModelFamily, row: A | null): void
  /** One request of `family` was served by the row at `at`. */
  usage?(row: A, family: ModelFamily, at: number): void
  /** The row's enabled flag was set by a caller. */
  enabled?(row: A, enabled: boolean): void
  /** An access verdict, with its metadata and enabled flag, was recorded. */
  accessVerdict?(row: A, verdict: AccessVerdict): void
  /** The row's fingerprint or its history changed. */
  fingerprint?(row: A): void
  /** Persist the pool soon; called after the transitions above that ask for it. */
  requestSave?(): void
  /**
   * A transition about a row that is no longer in the pool was ignored.
   * Without this method the selector reports it through `onDiagnostic`.
   */
  stale?(row: A, label: string): void
}

/** A tracker the selector owns, or a shared one it resolves on each use. */
type TrackerSource<T> = T | (() => T)

export interface AccountSelectorOptions<A extends SelectableAccount> {
  sink?: SelectionSink<A>
  /**
   * The health scores this selector selects with, keyed by its row indexes.
   * A tracker instance is owned: the selector reindexes it when rows move.
   * A function resolves a shared tracker on each use (the local pool-file
   * manager's process-wide default); a shared tracker is never reindexed,
   * because other pools key it by their own indexes. Absent: a new tracker
   * owned by this selector.
   */
  healthTracker?: TrackerSource<HealthScoreTracker>
  /** The token balances this selector selects with; see `healthTracker`. */
  tokenTracker?: TrackerSource<TokenBucketTracker>
  now?: () => number
  random?: () => number
  pid?: number
  onDiagnostic?: (message: string, fields?: Record<string, unknown>) => void
}

/** How `replaceAccounts` matches and refreshes rows. */
export interface ReplaceAccountsOptions<A extends SelectableAccount> {
  /**
   * The row's identity. Rows whose keys are equal (`SameValueZero`, as a
   * `Map` compares them) are the same member: an object key matches by
   * object identity, a string key by value. A key is read from a current
   * row as the row is now, so a row whose identity was legitimately
   * advanced in place (a local credential refresh) is matched under its
   * successor identity.
   */
  keyOf(row: A): unknown
  /**
   * Brings a kept row up to date with the matched fresh row. Defaults to
   * `refreshSelectableRow`, which copies every field and so suits only rows
   * without credentials. Not called when the fresh row is the kept row.
   */
  refresh?(prior: A, fresh: A): void
  /**
   * The pool-wide selection of `family` when its row left. Defaults to
   * none (-1). Not reported to the sink.
   */
  selectionFallback?(family: ModelFamily, accounts: readonly A[]): number
}

/** The rows a membership change added and removed. */
export interface AccountsReplaced<A> {
  added: A[]
  removed: A[]
}

export function clampNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return value < 0 ? 0 : Math.floor(value)
}

export function getQuotaKey(
  family: ModelFamily,
  model?: string | null,
): QuotaKey {
  return model ? `${family}:${model}` : family
}

function isRateLimitedForQuotaKey(
  account: SelectableAccount,
  key: QuotaKey,
  now: () => number,
): boolean {
  const resetTime = account.rateLimitResetTimes[key]
  return resetTime !== undefined && now() < resetTime
}

function isRateLimitedForFamily(
  account: SelectableAccount,
  family: ModelFamily,
  now: () => number,
  model?: string | null,
): boolean {
  clearExpiredRateLimits(account, now)
  return (
    (model != null &&
      isRateLimitedForQuotaKey(account, getQuotaKey(family, model), now)) ||
    isRateLimitedForQuotaKey(account, family, now)
  )
}

function clearExpiredRateLimits(
  account: SelectableAccount,
  clock: () => number,
): void {
  const now = clock()
  const keys = Object.keys(account.rateLimitResetTimes) as QuotaKey[]
  for (const key of keys) {
    const resetTime = account.rateLimitResetTimes[key]
    if (
      /^(claude|gemini)(:|$)/.test(key) &&
      resetTime !== undefined &&
      now >= resetTime
    ) {
      deleteRateLimitMark(account, key)
    }
  }
}

/**
 * Resolve the quota group for soft quota checks.
 *
 * When a model string is available we use the model-registry lookup first,
 * then fall back to substring matching. When model is null/undefined we
 * fall back based on family:
 * - Claude → "non-gemini" quota group
 * - Gemini → "gemini" quota group
 *
 * Argon models draw on the Argon weekly pool, but only on accounts whose
 * reading reports that pool: `cachedQuota` is the account's own cached
 * quota, and its `gemini-argon` key is present exactly when the account's
 * reading included the Argon bucket. Without it the model is conserved
 * against the ordinary Gemini pool, as before.
 *
 * @param family - The model family ("claude" | "gemini")
 * @param model - Optional model string for precise resolution
 * @param cachedQuota - The account's cached quota; only its `gemini-argon`
 * key is read, to decide whether the Argon pool exists on that account
 * @returns The QuotaGroup to use for soft quota checks
 */
export function resolveQuotaGroup(
  family: ModelFamily,
  model?: string | null,
  cachedQuota?: Partial<Record<QuotaGroup, QuotaGroupSummary>>,
): QuotaGroup {
  if (model) {
    const registryGroup = getQuotaGroupForModel(
      model,
      cachedQuota?.['gemini-argon'] !== undefined,
    )
    if (registryGroup) return registryGroup
    const lower = model.toLowerCase()
    // Check Claude / GPT-OSS substrings BEFORE the `gemini` substring so
    // a `gemini-claude-*` alias (Claude route exposed under a `gemini-`
    // namespace) attributes to the non-gemini pool. The model-registry
    // check above already handles registered aliases; this substring
    // fallback mirrors the same precedence rule for unregistered models.
    if (lower.includes('claude') || lower.includes('gpt-oss')) {
      return 'non-gemini'
    }
    if (lower.includes('gemini')) return 'gemini'
  }
  return family === 'claude' ? 'non-gemini' : 'gemini'
}

/** A reading can change marks only through this explicit, dated transition. */
export interface RateLimitReadingUpdate {
  kind: 'quota-reading'
  checkedAt: number | undefined
  quota: SelectableAccount['cachedQuota']
}

/** Stamp legacy marks once, before any reading is allowed to clear them. */
export function stampRateLimitWrites(
  account: Pick<
    SelectableAccount,
    'rateLimitResetTimes' | 'rateLimitWrittenAt'
  >,
  now: number,
): string[] {
  const stamped: string[] = []
  for (const [key, reset] of Object.entries(account.rateLimitResetTimes)) {
    if (
      reset !== undefined &&
      account.rateLimitWrittenAt?.[key] === undefined
    ) {
      account.rateLimitWrittenAt ??= {}
      account.rateLimitWrittenAt[key] = now
      stamped.push(key)
    }
  }
  return stamped
}

type RateLimitMaps = {
  rateLimitResetTimes?: Record<string, number | null | undefined> | null
  rateLimitWrittenAt?: Record<string, number | null | undefined> | null
  rateLimitWindow?: Record<string, QuotaWindow> | null
  rateLimitCause?: Record<string, RateLimitCause> | null
  rateLimitRemovedAt?: Record<string, number> | null
}

function deleteRateLimitMark(account: RateLimitMaps, key: string): void {
  if (account.rateLimitResetTimes) delete account.rateLimitResetTimes[key]
  if (account.rateLimitWrittenAt) delete account.rateLimitWrittenAt[key]
  if (account.rateLimitWindow) delete account.rateLimitWindow[key]
  if (account.rateLimitCause) delete account.rateLimitCause[key]
}

export function mergeRateLimitRemovalStamps(
  a?: Readonly<Record<string, number>> | null,
  b?: Readonly<Record<string, number>> | null,
): Record<string, number> | undefined {
  const merged = new Map(Object.entries(a ?? {}))
  for (const [key, stamp] of Object.entries(b ?? {})) {
    merged.set(key, Math.max(stamp, merged.get(key) ?? stamp))
  }
  return merged.size > 0 ? Object.fromEntries(merged) : undefined
}

/** A quota check may clear a mark before a different process next saves it. */
export function reconcileRemovedRateLimits(account: RateLimitMaps): void {
  for (const [key, stamp] of Object.entries(account.rateLimitRemovedAt ?? {})) {
    if (account.rateLimitResetTimes?.[key] == null) continue
    const writtenAt = account.rateLimitWrittenAt?.[key]
    if (writtenAt != null && writtenAt > stamp)
      delete account.rateLimitRemovedAt![key]
    else deleteRateLimitMark(account, key)
  }
}

/** Keep removal evidence when a writer brings a snapshot of an older mark. */
export function fenceRateLimitRemovals<T extends RateLimitMaps>(
  account: T,
  stored?: Readonly<Record<string, number>>,
): T {
  const removed = mergeRateLimitRemovalStamps(
    account.rateLimitRemovedAt,
    stored,
  )
  if (!removed) return account
  const next: T = {
    ...account,
    ...(account.rateLimitResetTimes
      ? { rateLimitResetTimes: { ...account.rateLimitResetTimes } }
      : {}),
    ...(account.rateLimitWrittenAt
      ? { rateLimitWrittenAt: { ...account.rateLimitWrittenAt } }
      : {}),
    ...(account.rateLimitWindow
      ? { rateLimitWindow: { ...account.rateLimitWindow } }
      : {}),
    ...(account.rateLimitCause
      ? { rateLimitCause: { ...account.rateLimitCause } }
      : {}),
    rateLimitRemovedAt: removed,
  }
  reconcileRemovedRateLimits(next)
  if (Object.keys(removed).length === 0) delete next.rateLimitRemovedAt
  return next
}

/** An operator clear also invalidates stale snapshots of the removed marks. */
export function reconcileManualLimitClear(
  account: Pick<
    SelectableAccount,
    | 'rateLimitResetTimes'
    | 'rateLimitWrittenAt'
    | 'rateLimitWindow'
    | 'rateLimitCause'
    | 'rateLimitClearedAt'
  >,
): void {
  if (account.rateLimitClearedAt === undefined) return
  for (const key of Object.keys(account.rateLimitResetTimes)) {
    if ((account.rateLimitWrittenAt?.[key] ?? 0) > account.rateLimitClearedAt)
      continue
    deleteRateLimitMark(account, key)
  }
}

function exhaustedQuotaWindow(
  quota: QuotaGroupSummary | undefined,
  reset: number,
  now: number,
): QuotaWindow | undefined {
  let latestReset = now
  let latestWindow: QuotaWindow | undefined
  for (const entry of quota?.windows ?? []) {
    if (entry.remainingFraction !== 0 || !entry.resetTime) continue
    const at = Date.parse(entry.resetTime)
    if (!(at > now)) continue
    if (at === reset) return entry.window
    if (at > latestReset) {
      latestReset = at
      latestWindow = entry.window
    }
  }
  return latestWindow
}

/** Re-evaluate the write-time fence on the state held under the writer's lock.
 * Only quota marks can be cleared or extended by a reading.
 */
export function reconcileRateLimitsFromReading(
  account: Pick<
    SelectableAccount,
    | 'rateLimitResetTimes'
    | 'rateLimitWrittenAt'
    | 'rateLimitWindow'
    | 'rateLimitCause'
    | 'rateLimitRemovedAt'
  >,
  reading: RateLimitReadingUpdate,
  now: number,
): string[] {
  const at = reading.checkedAt
  if (at === undefined || !Number.isFinite(at) || at <= 0 || at > now) return []
  const cleared: string[] = []
  for (const key of Object.keys(account.rateLimitResetTimes)) {
    const match = /^(claude|gemini)(?::(.+))?$/.exec(key)
    const writtenAt = account.rateLimitWrittenAt?.[key]
    const cause = account.rateLimitCause?.[key]
    if (
      !match ||
      writtenAt === undefined ||
      writtenAt >= at ||
      cause === 'rate'
    )
      continue
    const group = resolveQuotaGroup(
      match[1] as ModelFamily,
      match[2],
      reading.quota,
    )
    const quota = reading.quota?.[group]
    if (quota?.remainingFraction === 0) {
      const reset = quotaExhaustedUntil(
        { cachedQuota: reading.quota, cachedQuotaUpdatedAt: at },
        match[1] as ModelFamily,
        match[2],
        now,
      )
      if (reset > (account.rateLimitResetTimes[key] ?? 0) && reset > now) {
        account.rateLimitResetTimes[key] = reset
        account.rateLimitWrittenAt![key] = at
        account.rateLimitCause ??= {}
        account.rateLimitCause[key] = 'quota'
        const window = exhaustedQuotaWindow(quota, reset, now)
        if (window !== undefined) {
          account.rateLimitWindow ??= {}
          account.rateLimitWindow[key] = window
        } else if (account.rateLimitWindow) delete account.rateLimitWindow[key]
        cleared.push(key)
      }
      continue
    }
    const reset = account.rateLimitResetTimes[key]
    if (
      reset === undefined ||
      quota?.remainingFraction === undefined ||
      !Number.isFinite(quota.remainingFraction) ||
      quota.remainingFraction <= 0
    )
      continue
    // A legacy mark within the backoff ladder could be a request-rate limit.
    if (
      cause === undefined &&
      reset - writtenAt <= MAX_QUOTA_EXHAUSTED_BACKOFF_MS
    )
      continue
    // Without a known limiting window, only a complete reading can rule out
    // every window. Disabled buckets are omitted from readings.
    const hasRoom = (window: QuotaWindow) =>
      quota.windows?.some(
        (entry) =>
          entry.window === window &&
          Number.isFinite(entry.remainingFraction) &&
          entry.remainingFraction > 0,
      )
    const window =
      cause === 'quota' ? account.rateLimitWindow?.[key] : undefined
    if (
      window !== undefined
        ? !hasRoom(window)
        : !hasRoom('weekly') || (group !== 'gemini-argon' && !hasRoom('5h'))
    )
      continue
    deleteRateLimitMark(account, key)
    account.rateLimitRemovedAt ??= {}
    account.rateLimitRemovedAt[key] = Math.max(
      writtenAt,
      account.rateLimitRemovedAt[key] ?? writtenAt,
    )
    cleared.push(key)
  }
  return cleared
}

/** Only a dated empty window that has not reset can support a long backoff. */
export function quotaRetryAfter(
  account: Pick<SelectableAccount, 'cachedQuota' | 'cachedQuotaUpdatedAt'>,
  family: ModelFamily,
  model: string | null | undefined,
  reason: RateLimitReason,
  retryAfterMs: number | null | undefined,
  now: number,
): number | null | undefined {
  if (
    reason !== 'QUOTA_EXHAUSTED' ||
    !(retryAfterMs && retryAfterMs > MAX_QUOTA_EXHAUSTED_BACKOFF_MS)
  )
    return retryAfterMs
  return quotaExhaustedUntil(account, family, model, now) > now
    ? retryAfterMs
    : undefined
}

/** Find the reset supported by the dated empty reading, without creating a mark. */
export function quotaExhaustedUntil(
  account: Pick<SelectableAccount, 'cachedQuota' | 'cachedQuotaUpdatedAt'>,
  family: ModelFamily,
  model: string | null | undefined,
  now: number,
): number {
  const at = account.cachedQuotaUpdatedAt
  if (at === undefined || !Number.isFinite(at) || at <= 0 || at > now) return 0
  const group = resolveQuotaGroup(family, model, account.cachedQuota)
  const quota = account.cachedQuota?.[group]
  if (quota?.remainingFraction !== 0) return 0
  const resets =
    quota.windows?.flatMap((w) =>
      w.remainingFraction === 0 && w.resetTime ? [Date.parse(w.resetTime)] : [],
    ) ?? []
  if (quota.resetTime) resets.push(Date.parse(quota.resetTime))
  return Math.max(0, ...resets.filter(Number.isFinite))
}

function reportsArgon(account: SelectableAccount): boolean {
  return (
    account.cachedQuotaUpdatedAt !== undefined &&
    account.cachedQuota?.['gemini-argon'] !== undefined
  )
}

// Unknown allowances remain usable, but a dated Argon allowance is stronger evidence.
function preferArgonAccounts<A extends SelectableAccount>(
  accounts: A[],
  model?: string | null,
): A[] {
  if (!model || getQuotaGroupForModel(model, true) !== 'gemini-argon')
    return accounts
  const reporting = accounts.filter(reportsArgon)
  return reporting.length > 0 ? reporting : accounts
}

export function currentSoftQuotaReading(
  group: QuotaGroupSummary | undefined,
  now: number,
): Pick<QuotaGroupSummary, 'remainingFraction' | 'resetTime'> | undefined {
  if (!group) return undefined
  // After a window resets, its previous remaining fraction is unknown.
  const hasReset = (resetTime?: string | null) =>
    !!resetTime && Date.parse(resetTime) <= now
  if (!group.windows?.length)
    return hasReset(group.resetTime) ? undefined : group

  let limiting: (typeof group.windows)[number] | undefined
  for (const window of group.windows) {
    if (hasReset(window.resetTime)) continue
    if (!limiting || window.remainingFraction < limiting.remainingFraction) {
      limiting = window
    }
  }
  if (!limiting) return undefined
  return {
    remainingFraction: limiting.remainingFraction,
    ...(limiting.resetTime != null ? { resetTime: limiting.resetTime } : {}),
  }
}

function isOverSoftQuotaThreshold(
  account: SelectableAccount,
  family: ModelFamily,
  thresholdPercent: number,
  cacheTtlMs: number,
  now: () => number,
  model?: string | null,
): boolean {
  if (thresholdPercent >= 100) return false
  if (!account.cachedQuota) return false

  if (account.cachedQuotaUpdatedAt == null) return false
  const checkedAt = now()
  const age = checkedAt - account.cachedQuotaUpdatedAt
  if (age > cacheTtlMs) return false

  const quotaGroup = resolveQuotaGroup(family, model, account.cachedQuota)

  const groupData = currentSoftQuotaReading(
    account.cachedQuota[quotaGroup],
    checkedAt,
  )
  if (groupData?.remainingFraction == null) return false

  const remainingFraction = Math.max(
    0,
    Math.min(1, groupData.remainingFraction),
  )
  const usedPercent = (1 - remainingFraction) * 100
  const isOverThreshold = usedPercent >= thresholdPercent

  return isOverThreshold
}

/**
 * Row fields that only this selector maintains, in memory: a roster read
 * never carries them, so `refreshSelectableRow` leaves them on the kept row.
 */
const IN_MEMORY_FIELDS: ReadonlySet<string> = new Set([
  'index',
  'touchedForQuota',
  'consecutiveFailures',
  'lastFailureTime',
])

/** Merge retained marks without attaching one mark's evidence to another's reset. */
export function refreshKeptRateLimits(
  prior: SelectableAccount,
  fresh: SelectableAccount,
): void {
  const removed = mergeRateLimitRemovalStamps(
    prior.rateLimitRemovedAt,
    fresh.rateLimitRemovedAt,
  )
  const rates = { ...fresh.rateLimitResetTimes }
  const written = { ...fresh.rateLimitWrittenAt }
  const clearedAt =
    Math.max(prior.rateLimitClearedAt ?? 0, fresh.rateLimitClearedAt ?? 0) ||
    undefined
  const windows =
    prior.rateLimitWindow || fresh.rateLimitWindow
      ? { ...fresh.rateLimitWindow }
      : undefined
  const causes =
    prior.rateLimitCause || fresh.rateLimitCause
      ? { ...fresh.rateLimitCause }
      : undefined
  for (const [key, value] of Object.entries(prior.rateLimitResetTimes)) {
    const priorWrite = prior.rateLimitWrittenAt?.[key]
    const blockedAt = Math.max(
      removed?.[key] ?? -Infinity,
      clearedAt ?? -Infinity,
    )
    if (value === undefined || (priorWrite ?? 0) <= blockedAt) continue
    const stored = rates[key]
    const storedWrite = written[key]
    if (
      stored === undefined ||
      (storedWrite ?? 0) <= blockedAt ||
      value > stored ||
      (value === stored && (priorWrite ?? 0) > (storedWrite ?? 0))
    ) {
      rates[key] = value
      written[key] = priorWrite
      if (windows) {
        const window = prior.rateLimitWindow?.[key]
        if (window) windows[key] = window
        else delete windows[key]
      }
      if (causes) {
        const cause = prior.rateLimitCause?.[key]
        if (cause !== undefined) causes[key] = cause
        else delete causes[key]
      }
    }
  }
  prior.rateLimitResetTimes = rates
  prior.rateLimitWrittenAt = written
  prior.rateLimitWindow = windows
  prior.rateLimitCause = causes
  prior.rateLimitRemovedAt = removed
  prior.rateLimitClearedAt = clearedAt
  reconcileManualLimitClear(prior)
  reconcileRemovedRateLimits(prior)
}

/**
 * The default refresh of a kept row from its fresh roster row: every field
 * the fresh row has replaces the kept one, and every field it lacks is
 * removed, so no stale enabled flag, cooldown, quota reading, verdict or
 * other roster metadata survives. Only in-memory bookkeeping is kept
 * (quota-key touches, consecutive failures, the row's index), plus two
 * observations this pool may hold before its roster shows them: the later
 * `lastUsed`, and per rate-limit key the later reset time.
 *
 * It copies every field of the fresh row, whatever it is, so it is meant
 * for rows without credentials (a vault roster's). A row type that carries
 * credentials refreshes them under its own rules instead.
 */
export function refreshSelectableRow<A extends SelectableAccount>(
  prior: A,
  fresh: A,
): void {
  const lastUsed = Math.max(prior.lastUsed, fresh.lastUsed)
  const limits = { ...prior }
  refreshKeptRateLimits(limits, fresh)
  for (const key of Object.keys(prior)) {
    if (!IN_MEMORY_FIELDS.has(key) && !Object.hasOwn(fresh, key)) {
      Reflect.deleteProperty(prior, key)
    }
  }
  for (const [key, value] of Object.entries(fresh)) {
    if (!IN_MEMORY_FIELDS.has(key)) Reflect.set(prior, key, value)
  }
  prior.lastUsed = lastUsed
  prior.rateLimitResetTimes = limits.rateLimitResetTimes
  prior.rateLimitWrittenAt = limits.rateLimitWrittenAt
  prior.rateLimitWindow = limits.rateLimitWindow
  prior.rateLimitCause = limits.rateLimitCause
  prior.rateLimitRemovedAt = limits.rateLimitRemovedAt
  prior.rateLimitClearedAt = limits.rateLimitClearedAt
}

interface AccountSessionState {
  parentId: string | null
  currentAccountIndexByFamily: Record<ModelFamily, number>
  routedByFamily: Record<ModelFamily, boolean>
  cursorByFamily: Record<ModelFamily, number>
  offsetAppliedByFamily: Record<ModelFamily, boolean>
  usedAccounts: Set<number>
  lastAccessedAt: number
}

const ACCOUNT_SESSION_STATE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_ACCOUNT_SESSION_STATES = 256
const FAMILIES: readonly ModelFamily[] = ['claude', 'gemini']

/**
 * The one owner of a pool's selection state: its rows, the per-family
 * selection and round-robin cursors, per-session pins (with parent ids,
 * used rows, cursors and PID-offset flags), session usage, toast debounce,
 * health and token trackers, and the clock, random source and pid they use.
 *
 * Uses the same account until it hits a rate limit (429), then switches.
 * Rate limits are tracked per quota key (family and optional model),
 * so an account rate-limited for Claude can still be used for Gemini.
 *
 * Rows are held by reference, never copied, and their selection fields are
 * updated in place. Index-keyed state follows a row across a membership
 * change only through `replaceAccounts` or `removeAccount`, which match rows
 * by identity, never by position.
 */
export class AccountSelector<A extends SelectableAccount> {
  private accounts: A[] = []
  private cursorByFamily: Record<ModelFamily, number> = { claude: 0, gemini: 0 }
  private currentAccountIndexByFamily: Record<ModelFamily, number> = {
    claude: -1,
    gemini: -1,
  }
  private sessionOffsetApplied: Record<ModelFamily, boolean> = {
    claude: false,
    gemini: false,
  }
  private lastToastAccountIndex = -1
  private lastToastTime = 0
  private readonly sessionStartTime: number
  private sessionRequestCounts: Map<
    string,
    { claude: number; gemini: number }
  > = new Map()
  private sessionUsedAccounts: Set<number> = new Set()
  private readonly requestSessionStates = new Map<string, AccountSessionState>()

  private readonly sink: SelectionSink<A>
  private readonly healthSource: TrackerSource<HealthScoreTracker>
  private readonly tokenSource: TrackerSource<TokenBucketTracker>
  private readonly onDiagnostic: AccountSelectorOptions<A>['onDiagnostic']
  private readonly now: () => number
  private readonly random: () => number
  private readonly pid: number

  constructor(options: AccountSelectorOptions<A> = {}) {
    this.sink = options.sink ?? {}
    this.onDiagnostic = options.onDiagnostic
    this.now = options.now ?? (() => Date.now())
    this.random = options.random ?? (() => Math.random())
    this.pid = options.pid ?? process.pid
    this.healthSource = options.healthTracker ?? new HealthScoreTracker()
    this.tokenSource = options.tokenTracker ?? new TokenBucketTracker()
    this.sessionStartTime = this.now()
  }

  /**
   * The health tracker this selector selects with, keyed by its current
   * row indexes. Callers record request outcomes on this tracker.
   */
  get healthTracker(): HealthScoreTracker {
    const source = this.healthSource
    return typeof source === 'function' ? source() : source
  }

  /** The token balances this selector selects with; see `healthTracker`. */
  get tokenTracker(): TokenBucketTracker {
    const source = this.tokenSource
    return typeof source === 'function' ? source() : source
  }

  /**
   * The rows in pool order: the selector's own array, not a copy. Callers
   * must not change it; membership changes go through `replaceAccounts`
   * and `removeAccount`.
   */
  get rows(): readonly A[] {
    return this.accounts
  }

  /** Asks the sink to persist the pool soon (`SelectionSink.requestSave`). */
  requestSaveToDisk(): void {
    this.sink.requestSave?.()
  }

  /** Whether `row` is (by object identity) one of the pool's rows. */
  has(row: A): boolean {
    return this.accounts.includes(row)
  }

  // ========== Membership ==========

  /**
   * Installs the rows of an initial load, without matching them to earlier
   * rows, and sets each given family's selection and round-robin cursor to
   * the given index. The selector takes the array; each row's `index` must
   * be its position. For later changes use `replaceAccounts`.
   */
  resetAccounts(
    accounts: A[],
    selection?: Partial<Record<ModelFamily, number>>,
  ): void {
    this.accounts = accounts
    for (const account of accounts) this.reconcileQuotaReading(account)
    for (const family of FAMILIES) {
      const index = selection?.[family]
      if (index === undefined) continue
      this.currentAccountIndexByFamily[family] = index
      this.cursorByFamily[family] = index
    }
  }

  /**
   * Replaces the pool's rows with `next`, matched by `options.keyOf`, never
   * by position or by any credential.
   *
   * A row whose key is unchanged stays the same object, refreshed from its
   * fresh row (see `ReplaceAccountsOptions.refresh`), and keeps its session
   * pins, used marks, health and token entries, session request counts and
   * toast state at its new index. A row with a new key, a replaced
   * credential included, is a new member that inherits nothing, even at the
   * position its predecessor held. A row whose key is missing leaves: its
   * pins and marks are dropped, a pool-wide selection on it falls back to
   * `options.selectionFallback`, and any later transition about its object
   * is ignored rather than applied to the row now at its old index. A row
   * whose key is `undefined` is never matched. Round-robin cursors are
   * counters and are kept.
   */
  replaceAccounts(
    next: readonly A[],
    options: ReplaceAccountsOptions<A>,
  ): AccountsReplaced<A> {
    const fallback = options.selectionFallback
    const result = this.reconcile(
      next,
      options.keyOf,
      options.refresh ?? refreshSelectableRow,
      (family, _former, accounts) => fallback?.(family, accounts) ?? -1,
    )
    for (const account of this.accounts) this.reconcileQuotaReading(account)
    return result
  }

  /** Disable persistence when the caller already writes the reading under its lock. */
  reconcileQuotaReading(account: A, persist = true): void {
    reconcileManualLimitClear(account)
    reconcileRemovedRateLimits(account)
    const stamped = stampRateLimitWrites(account, this.now())
    for (const key of persist ? stamped : []) {
      this.sink.rateLimit?.(
        account,
        key as QuotaKey,
        account.rateLimitResetTimes[key]!,
      )
    }
    const reading: RateLimitReadingUpdate = {
      kind: 'quota-reading',
      checkedAt: account.cachedQuotaUpdatedAt,
      quota: account.cachedQuota,
    }
    const cleared = reconcileRateLimitsFromReading(account, reading, this.now())
    // Even an empty local map may hide a mark written by another process.
    if (
      persist &&
      reading.checkedAt !== undefined &&
      reading.checkedAt > 0 &&
      reading.checkedAt <= this.now() &&
      Number.isFinite(reading.checkedAt)
    )
      this.sink.readingUpdate?.(account, reading)
    if (persist && (stamped.length || cleared.length)) this.sink.requestSave?.()
  }

  /**
   * Removes one row. Rows after it move up one place, and their pins, used
   * marks, trackers and counts move with them; the removed row's are
   * dropped. A pool-wide selection on the removed row passes to the row
   * that takes its place, and round-robin cursors past it step back one,
   * as the pool-file manager always did. False when `row` is not loaded.
   */
  removeAccount(row: A): boolean {
    const removedIndex = this.accounts.indexOf(row)
    if (removedIndex < 0) {
      return false
    }
    const next = this.accounts.filter((account) => account !== row)
    this.reconcile(
      next,
      (account) => account,
      () => {},
      (_family, former, accounts) => (former < accounts.length ? former : -1),
    )
    if (next.length === 0) {
      this.cursorByFamily = { claude: 0, gemini: 0 }
      this.requestSessionStates.clear()
      return true
    }
    const shift = (cursor: number) =>
      (cursor > removedIndex ? cursor - 1 : cursor) % next.length
    for (const family of FAMILIES) {
      this.cursorByFamily[family] = shift(this.cursorByFamily[family])
      for (const state of this.requestSessionStates.values()) {
        state.cursorByFamily[family] = shift(state.cursorByFamily[family])
      }
    }
    return true
  }

  /**
   * The shared part of every membership change: matches `next` to the
   * current rows by key, then moves all index-keyed state to the kept rows'
   * new indexes and drops the state of rows that left. `fallback` gives the
   * pool-wide selection of a family whose selected row left.
   */
  private reconcile(
    next: readonly A[],
    keyOf: (row: A) => unknown,
    refresh: (prior: A, fresh: A) => void,
    fallback: (
      family: ModelFamily,
      former: number,
      accounts: readonly A[],
    ) => number,
  ): AccountsReplaced<A> {
    const previous = new Map<unknown, A>()
    for (const account of this.accounts) {
      const key = keyOf(account)
      if (key !== undefined) previous.set(key, account)
    }
    const accounts: A[] = []
    const moved = new Map<number, number>()
    const added: A[] = []
    for (const fresh of next) {
      const key = keyOf(fresh)
      const prior = key === undefined ? undefined : previous.get(key)
      if (prior === undefined) {
        fresh.index = accounts.length
        accounts.push(fresh)
        added.push(fresh)
        continue
      }
      previous.delete(key)
      moved.set(prior.index, accounts.length)
      if (prior !== fresh) refresh(prior, fresh)
      prior.index = accounts.length
      accounts.push(prior)
    }
    const kept = new Set(accounts)
    const removed = this.accounts.filter((account) => !kept.has(account))

    const remap = (index: number) => moved.get(index) ?? -1
    const remapSet = (indexes: Set<number>) =>
      new Set([...indexes].map(remap).filter((index) => index >= 0))
    this.accounts = accounts
    for (const family of FAMILIES) {
      const former = this.currentAccountIndexByFamily[family]
      const index = remap(former)
      this.currentAccountIndexByFamily[family] =
        index >= 0 || accounts.length === 0
          ? index
          : fallback(family, former, accounts)
      for (const state of this.requestSessionStates.values()) {
        state.currentAccountIndexByFamily[family] = remap(
          state.currentAccountIndexByFamily[family],
        )
      }
    }
    for (const state of this.requestSessionStates.values()) {
      state.usedAccounts = remapSet(state.usedAccounts)
    }
    this.sessionUsedAccounts = remapSet(this.sessionUsedAccounts)
    const counts = new Map<string, { claude: number; gemini: number }>()
    for (const [key, value] of this.sessionRequestCounts) {
      const index = remap(Number(key))
      if (index >= 0) counts.set(String(index), value)
    }
    this.sessionRequestCounts = counts
    this.lastToastAccountIndex = remap(this.lastToastAccountIndex)
    // A shared tracker is keyed by other pools' indexes too; only a tracker
    // this selector owns is moved.
    if (typeof this.healthSource !== 'function') {
      this.healthSource.reindex(moved)
    }
    if (typeof this.tokenSource !== 'function') {
      this.tokenSource.reindex(moved)
    }
    return { added, removed }
  }

  /**
   * Whether `row` is still loaded. A transition about a row that left is
   * reported as ignored and must not be applied through its old index,
   * which may now name another row.
   */
  private isLoaded(row: A, label: string): boolean {
    if (this.accounts.includes(row)) return true
    if (this.sink.stale !== undefined) {
      this.sink.stale(row, label)
    } else {
      this.onDiagnostic?.(
        `Account ${label} ignored: the account is no longer loaded`,
      )
    }
    return false
  }

  // ========== Selection ==========

  getAccountCount(): number {
    return this.getEnabledAccounts().length
  }

  getTotalAccountCount(): number {
    return this.accounts.length
  }

  getEnabledAccounts(): A[] {
    return this.accounts.filter((account) => account.enabled !== false)
  }

  getAccounts(): A[] {
    return [...this.accounts]
  }

  /**
   * Copies of the rows with their own rate-limit maps. Every field of a row
   * is copied, so this suits rows without credentials; a pool whose rows
   * carry credentials (the local `AccountManager`) takes its own snapshot.
   */
  getAccountsSnapshot(): A[] {
    return this.accounts.map((a) => ({
      ...a,
      rateLimitResetTimes: { ...a.rateLimitResetTimes },
      rateLimitWrittenAt: a.rateLimitWrittenAt && { ...a.rateLimitWrittenAt },
      rateLimitWindow: a.rateLimitWindow && { ...a.rateLimitWindow },
      rateLimitCause: a.rateLimitCause && { ...a.rateLimitCause },
      rateLimitRemovedAt: a.rateLimitRemovedAt && { ...a.rateLimitRemovedAt },
    }))
  }

  private getEligibleAccounts(excludeIndexes?: Set<number>): A[] {
    return this.accounts.filter(
      (a) =>
        a.enabled !== false &&
        a.accountIneligible !== true &&
        a.verificationRequired !== true &&
        !excludeIndexes?.has(a.index),
    )
  }

  private getEffectiveSoftQuotaThreshold(
    thresholdPercent: number,
    excludeIndexes?: Set<number>,
  ): number {
    // Soft-quota protection only has a purpose when another eligible account
    // exists to rotate to. Never block the sole usable account.
    return this.getEligibleAccounts(excludeIndexes).length > 1
      ? thresholdPercent
      : 100
  }

  private getRequestSessionState(
    identity: AccountSessionIdentity,
  ): AccountSessionState {
    const now = this.now()
    this.pruneRequestSessionStates(now, identity.id)

    const existing = this.requestSessionStates.get(identity.id)
    if (existing) {
      existing.lastAccessedAt = now
      if (identity.parentId) {
        existing.parentId = identity.parentId
      }
      return existing
    }

    const state: AccountSessionState = {
      parentId: identity.parentId ?? null,
      currentAccountIndexByFamily: { claude: -1, gemini: -1 },
      routedByFamily: { claude: false, gemini: false },
      cursorByFamily: { ...this.cursorByFamily },
      offsetAppliedByFamily: { claude: false, gemini: false },
      usedAccounts: new Set<number>(),
      lastAccessedAt: now,
    }
    this.requestSessionStates.set(identity.id, state)
    return state
  }

  private pruneRequestSessionStates(now: number, preservedId: string): void {
    const expiry = now - ACCOUNT_SESSION_STATE_TTL_MS
    for (const [id, state] of this.requestSessionStates) {
      if (id !== preservedId && state.lastAccessedAt < expiry) {
        this.requestSessionStates.delete(id)
      }
    }

    if (
      this.requestSessionStates.size < MAX_ACCOUNT_SESSION_STATES ||
      this.requestSessionStates.has(preservedId)
    ) {
      return
    }

    let oldestId: string | null = null
    let oldestAccess = Number.POSITIVE_INFINITY
    for (const [id, state] of this.requestSessionStates) {
      if (id !== preservedId && state.lastAccessedAt < oldestAccess) {
        oldestId = id
        oldestAccess = state.lastAccessedAt
      }
    }
    if (oldestId) {
      this.requestSessionStates.delete(oldestId)
    }
  }

  private getActiveIndex(
    family: ModelFamily,
    identity?: AccountSessionIdentity,
  ): number {
    return identity
      ? this.getRequestSessionState(identity).currentAccountIndexByFamily[
          family
        ]
      : this.currentAccountIndexByFamily[family]
  }

  private setActiveIndex(
    family: ModelFamily,
    index: number,
    identity?: AccountSessionIdentity,
    routed = false,
  ): void {
    if (!identity) {
      this.setGlobalActiveIndex(family, index)
      return
    }

    const state = this.getRequestSessionState(identity)
    state.currentAccountIndexByFamily[family] = index
    state.routedByFamily[family] = routed
    if (!state.parentId) {
      // Preserve a useful persisted starting point without coupling active root sessions.
      this.setGlobalActiveIndex(family, index)
    }
  }

  /** Sets the pool-wide selection of a family; a change is reported. */
  private setGlobalActiveIndex(family: ModelFamily, index: number): void {
    if (this.currentAccountIndexByFamily[family] === index) return
    this.currentAccountIndexByFamily[family] = index
    this.sink.selection?.(family, this.accounts[index] ?? null)
  }

  private getCursor(
    family: ModelFamily,
    identity?: AccountSessionIdentity,
  ): number {
    return identity
      ? this.getRequestSessionState(identity).cursorByFamily[family]
      : this.cursorByFamily[family]
  }

  private advanceCursor(
    family: ModelFamily,
    identity?: AccountSessionIdentity,
  ): void {
    const nextGlobalCursor = this.cursorByFamily[family] + 1
    this.cursorByFamily[family] = nextGlobalCursor
    if (identity) {
      this.getRequestSessionState(identity).cursorByFamily[family] += 1
    }
  }

  private getUsedAccounts(identity?: AccountSessionIdentity): Set<number> {
    return identity
      ? this.getRequestSessionState(identity).usedAccounts
      : this.sessionUsedAccounts
  }

  private preferAccountOutsideParent(
    accounts: A[],
    family: ModelFamily,
    identity?: AccountSessionIdentity,
  ): A[] {
    if (!identity) {
      return accounts
    }
    const parentId = this.getRequestSessionState(identity).parentId
    if (!parentId) {
      return accounts
    }
    const parentState = this.requestSessionStates.get(parentId)
    const parentIndex = parentState?.currentAccountIndexByFamily[family] ?? -1
    if (parentIndex < 0) {
      return accounts
    }
    const isolated = accounts.filter((account) => account.index !== parentIndex)
    return isolated.length > 0 ? isolated : accounts
  }

  deleteSessionState(sessionId: string): void {
    this.requestSessionStates.delete(sessionId)
  }

  getCurrentAccountForFamily(
    family: ModelFamily,
    identity?: AccountSessionIdentity,
  ): A | null {
    const currentIndex = this.getActiveIndex(family, identity)
    if (currentIndex >= 0 && currentIndex < this.accounts.length) {
      const account = this.accounts[currentIndex] ?? null
      // Only return account if it's enabled and eligible - disabled/ineligible accounts should not be selected
      if (
        account &&
        account.enabled !== false &&
        account.accountIneligible !== true &&
        account.verificationRequired !== true
      ) {
        return account
      }
    }
    return null
  }

  getRoutedAccountForFamily(
    family: ModelFamily,
    identity: AccountSessionIdentity,
  ): A | null {
    return this.getRequestSessionState(identity).routedByFamily[family]
      ? this.getCurrentAccountForFamily(family, identity)
      : null
  }

  /** Use a roster row already admitted by routing, without local quota or retry filters. */
  useRoutedAccount(
    account: A,
    family: ModelFamily,
    model: string | undefined,
    identity: AccountSessionIdentity,
    pinSelection: boolean,
  ): A | null {
    if (
      this.accounts[account.index] !== account ||
      account.enabled === false ||
      account.accountIneligible ||
      account.verificationRequired
    )
      return null
    this.markTouchedForQuota(account, getQuotaKey(family, model))
    if (pinSelection) this.setActiveIndex(family, account.index, identity, true)
    return account
  }

  /**
   * Numeric active indexes for each model family. Exposed so callers
   * that persist `activeIndexByFamily` (e.g. command-data's remove
   * path) can capture the live cursor per family without going
   * through the account-lookup layer.
   */
  getActiveIndexByFamily(
    identity?: AccountSessionIdentity,
  ): Record<ModelFamily, number> {
    return {
      claude: this.getActiveIndex('claude', identity),
      gemini: this.getActiveIndex('gemini', identity),
    }
  }

  markSwitched(
    account: A,
    reason: LastSwitchReason,
    family: ModelFamily,
    identity?: AccountSessionIdentity,
  ): void {
    account.lastSwitchReason = reason
    // An account that left the pool no longer has a position here; its
    // old index may name another account now.
    if (!this.isLoaded(account, 'switch')) {
      return
    }
    this.sink.switched?.(account, reason)
    this.setActiveIndex(family, account.index, identity)
  }

  /**
   * Check if we should show an account switch toast.
   * Debounces repeated toasts for the same account.
   */
  shouldShowAccountToast(accountIndex: number, debounceMs = 30000): boolean {
    const now = this.now()
    if (accountIndex !== this.lastToastAccountIndex) {
      return true
    }
    return now - this.lastToastTime >= debounceMs
  }

  markToastShown(accountIndex: number): void {
    this.lastToastAccountIndex = accountIndex
    this.lastToastTime = this.now()
  }

  getCurrentOrNextForFamily(
    family: ModelFamily,
    model?: string | null,
    strategy: AccountSelectionStrategy = 'sticky',
    pidOffsetEnabled: boolean = false,
    softQuotaThresholdPercent: number = 100,
    softQuotaCacheTtlMs: number = 10 * 60 * 1000,
    identity?: AccountSessionIdentity,
    /**
     * Account indexes the caller has ruled out (e.g. the operator
     * killswitch pre-filter). Every selection path — pinned session,
     * round-robin, hybrid, and sticky fallback — skips these indexes
     * so a killed current account falls through to the next eligible
     * account instead of collapsing the request into the rate-limit
     * wait path.
     */
    excludeIndexes?: Set<number>,
    /** Titles can use the current pin or select an account without writing a pin. */
    pinSelection = true,
  ): A | null {
    const quotaKey = getQuotaKey(family, model)
    const effectiveSoftQuotaThreshold = this.getEffectiveSoftQuotaThreshold(
      softQuotaThresholdPercent,
      excludeIndexes,
    )

    // OpenCode may run many root and child sessions concurrently in one plugin
    // process. Pin each exact session until its account becomes unavailable.
    if (identity) {
      const pinned = this.getCurrentAccountForFamily(family, identity)
      if (pinned) {
        clearExpiredRateLimits(pinned, this.now)
        const unavailable =
          (excludeIndexes?.has(pinned.index) ?? false) ||
          isRateLimitedForFamily(pinned, family, this.now, model) ||
          isOverSoftQuotaThreshold(
            pinned,
            family,
            effectiveSoftQuotaThreshold,
            softQuotaCacheTtlMs,
            this.now,
            model,
          ) ||
          this.isAccountCoolingDown(pinned)
        if (!unavailable) {
          if (pinSelection)
            this.getRequestSessionState(identity).routedByFamily[family] = false
          this.markTouchedForQuota(pinned, quotaKey)
          return pinned
        }
      }
    }

    if (strategy === 'round-robin') {
      const next = this.getNextForFamily(
        family,
        model,
        effectiveSoftQuotaThreshold,
        softQuotaCacheTtlMs,
        identity,
        excludeIndexes,
      )
      if (next) {
        this.markTouchedForQuota(next, quotaKey)
        if (pinSelection) this.setActiveIndex(family, next.index, identity)
      }
      return next
    }

    if (strategy === 'hybrid') {
      const healthTracker = this.healthTracker
      const tokenTracker = this.tokenTracker

      const eligibleAccounts = this.preferAccountOutsideParent(
        this.accounts.filter(
          (acc) =>
            acc.enabled !== false &&
            acc.accountIneligible !== true &&
            acc.verificationRequired !== true &&
            !excludeIndexes?.has(acc.index),
        ),
        family,
        identity,
      )
      const accountsWithMetrics: AccountWithMetrics[] = eligibleAccounts.map(
        (acc) => {
          clearExpiredRateLimits(acc, this.now)
          return {
            index: acc.index,
            lastUsed: acc.lastUsed,
            healthScore: healthTracker.getScore(acc.index),
            isRateLimited:
              isRateLimitedForFamily(acc, family, this.now, model) ||
              isOverSoftQuotaThreshold(
                acc,
                family,
                effectiveSoftQuotaThreshold,
                softQuotaCacheTtlMs,
                this.now,
                model,
              ),
            isCoolingDown: this.isAccountCoolingDown(acc),
          }
        },
      )

      // Get current account index for stickiness
      const currentIndex = this.getActiveIndex(family, identity)

      // Prefer the reporting group before scoring, without starving the fallback
      // group when every reporting account is temporarily unavailable.
      const preferred = preferArgonAccounts(eligibleAccounts, model)
      const preferredIndexes = new Set(preferred.map((row) => row.index))
      const select = (candidates: AccountWithMetrics[]) =>
        selectHybridAccount(
          candidates,
          tokenTracker,
          currentIndex,
          50,
          this.now,
        )
      const selectedIndex =
        select(
          accountsWithMetrics.filter((row) => preferredIndexes.has(row.index)),
        ) ?? select(accountsWithMetrics)
      if (selectedIndex !== null) {
        const selected = this.accounts[selectedIndex]
        if (selected) {
          this.touchLastUsed(selected)
          this.markTouchedForQuota(selected, quotaKey)
          if (pinSelection)
            this.setActiveIndex(family, selected.index, identity)
          return selected
        }
      }
    }

    // Fallback: sticky selection (used when hybrid finds no candidates)
    // PID-based offset for multi-session distribution (opt-in)
    // Different sessions (PIDs) will prefer different starting accounts
    const offsetApplied = identity
      ? this.getRequestSessionState(identity).offsetAppliedByFamily
      : this.sessionOffsetApplied
    let temporaryIndex: number | undefined
    if (
      pidOffsetEnabled &&
      !offsetApplied[family] &&
      this.accounts.length > 1
    ) {
      const pidOffset = this.pid % this.accounts.length
      const activeIndex = this.getActiveIndex(family, identity)
      const baseIndex =
        activeIndex >= 0 ? activeIndex : this.getCursor(family, identity)
      const newIndex = (baseIndex + pidOffset) % this.accounts.length

      this.onDiagnostic?.('Applying PID account offset', {
        pid: this.pid,
        offset: pidOffset,
        family,
        fromIndex: baseIndex,
        toIndex: newIndex,
      })

      if (pinSelection) {
        this.setActiveIndex(family, newIndex, identity)
        offsetApplied[family] = true
      } else {
        // The temporary starting point must not replace the session's pin.
        temporaryIndex = newIndex
      }
    }

    const current =
      temporaryIndex === undefined
        ? this.getCurrentAccountForFamily(family, identity)
        : (this.accounts[temporaryIndex] ?? null)
    const preferred = preferArgonAccounts(
      this.accounts.filter(
        (row) =>
          row.enabled !== false &&
          !row.accountIneligible &&
          !row.verificationRequired &&
          !excludeIndexes?.has(row.index) &&
          !isRateLimitedForFamily(row, family, this.now, model) &&
          !this.isAccountCoolingDown(row) &&
          !isOverSoftQuotaThreshold(
            row,
            family,
            effectiveSoftQuotaThreshold,
            softQuotaCacheTtlMs,
            this.now,
            model,
          ),
      ),
      model,
    )
    if (current && preferred.includes(current)) {
      clearExpiredRateLimits(current, this.now)
      const isLimitedForRequestedStyle = isRateLimitedForFamily(
        current,
        family,
        this.now,
        model,
      )
      const isOverThreshold = isOverSoftQuotaThreshold(
        current,
        family,
        effectiveSoftQuotaThreshold,
        softQuotaCacheTtlMs,
        this.now,
        model,
      )
      if (
        !isLimitedForRequestedStyle &&
        !isOverThreshold &&
        !this.isAccountCoolingDown(current)
      ) {
        this.markTouchedForQuota(current, quotaKey)
        return current
      }
    }

    const next = this.getNextForFamily(
      family,
      model,
      effectiveSoftQuotaThreshold,
      softQuotaCacheTtlMs,
      identity,
      excludeIndexes,
    )
    if (next) {
      this.markTouchedForQuota(next, quotaKey)
      if (pinSelection) this.setActiveIndex(family, next.index, identity)
    }
    return next
  }

  getNextForFamily(
    family: ModelFamily,
    model?: string | null,
    softQuotaThresholdPercent: number = 100,
    softQuotaCacheTtlMs: number = 10 * 60 * 1000,
    identity?: AccountSessionIdentity,
    /** Indexes ruled out by the caller (e.g. killswitch pre-filter). */
    excludeIndexes?: Set<number>,
  ): A | null {
    const effectiveSoftQuotaThreshold = this.getEffectiveSoftQuotaThreshold(
      softQuotaThresholdPercent,
      excludeIndexes,
    )
    const allAvailable = this.accounts.filter((account) => {
      clearExpiredRateLimits(account, this.now)
      return (
        account.enabled !== false &&
        account.accountIneligible !== true &&
        account.verificationRequired !== true &&
        !excludeIndexes?.has(account.index) &&
        !isRateLimitedForFamily(account, family, this.now, model) &&
        !isOverSoftQuotaThreshold(
          account,
          family,
          effectiveSoftQuotaThreshold,
          softQuotaCacheTtlMs,
          this.now,
          model,
        ) &&
        !this.isAccountCoolingDown(account)
      )
    })
    const available = this.preferAccountOutsideParent(
      preferArgonAccounts(allAvailable, model),
      family,
      identity,
    )

    if (available.length === 0) {
      return null
    }

    const usedAccounts = this.getUsedAccounts(identity)
    const sessionUsed = available.filter((account) =>
      usedAccounts.has(account.index),
    )
    const candidates = sessionUsed.length > 0 ? sessionUsed : available

    const cursor = this.getCursor(family, identity)
    const account = candidates[cursor % candidates.length]
    if (!account) {
      return null
    }

    this.advanceCursor(family, identity)
    return account
  }
  markRateLimited(
    account: A,
    retryAfterMs: number,
    family: ModelFamily,
    model?: string | null,
    cause: RateLimitCause = 'rate',
  ): void {
    this.setRateLimit(account, family, model, retryAfterMs, this.now(), cause)
  }

  private setRateLimit(
    account: A,
    family: ModelFamily,
    model: string | null | undefined,
    retryAfterMs: number,
    writtenAt: number,
    cause: RateLimitCause,
  ): void {
    const key = getQuotaKey(family, model)
    const removedAt = account.rateLimitRemovedAt?.[key]
    if (removedAt !== undefined && writtenAt <= removedAt) return
    const previousReset = account.rateLimitResetTimes[key]
    const previousCause = account.rateLimitCause?.[key]
    const open = previousReset !== undefined && previousReset > writtenAt
    const nextReset = writtenAt + retryAfterMs
    const resetAt = open ? Math.max(previousReset, nextReset) : nextReset
    // Quota reconciliation skips rate marks, so keep the rate cause for the merged wait.
    const mergedCause = open && previousCause === 'rate' ? 'rate' : cause
    const checkedAt = account.cachedQuotaUpdatedAt
    const group = resolveQuotaGroup(family, model, account.cachedQuota)
    const window =
      mergedCause === 'quota' &&
      checkedAt !== undefined &&
      checkedAt > 0 &&
      checkedAt <= writtenAt
        ? exhaustedQuotaWindow(account.cachedQuota?.[group], resetAt, writtenAt)
        : undefined
    // An unchanged mark keeps its original evidence time.
    if (
      removedAt === undefined &&
      previousReset === resetAt &&
      previousCause === mergedCause &&
      account.rateLimitWindow?.[key] === window &&
      account.rateLimitWrittenAt?.[key] !== undefined
    )
      return
    if (account.rateLimitRemovedAt) delete account.rateLimitRemovedAt[key]
    account.rateLimitResetTimes[key] = resetAt
    account.rateLimitWrittenAt ??= {}
    account.rateLimitWrittenAt[key] = writtenAt
    account.rateLimitCause ??= {}
    account.rateLimitCause[key] = mergedCause
    if (window !== undefined) {
      account.rateLimitWindow ??= {}
      account.rateLimitWindow[key] = window
    } else if (account.rateLimitWindow) delete account.rateLimitWindow[key]
    const report = this.sink.rateLimit
    if (report !== undefined && this.isLoaded(account, 'state change')) {
      report.call(this.sink, account, key, resetAt)
    }
  }

  private clearRateLimit(account: A, key: QuotaKey): void {
    deleteRateLimitMark(account, key)
    const report = this.sink.rateLimit
    if (report !== undefined && this.isLoaded(account, 'state change')) {
      report.call(this.sink, account, key, 'clear')
    }
  }

  private touchLastUsed(account: A): void {
    const now = this.now()
    account.lastUsed = now
    const report = this.sink.lastUsed
    if (report !== undefined && this.isLoaded(account, 'state change')) {
      report.call(this.sink, account, now)
    }
  }

  /**
   * Mark an account as used after a successful API request.
   * This updates the lastUsed timestamp for freshness calculations.
   * Should be called AFTER request completion, not during account selection.
   */
  markAccountUsed(accountIndex: number): void {
    const account = this.accounts.find((a) => a.index === accountIndex)
    if (account) {
      this.touchLastUsed(account)
    }
  }

  recordSessionUsage(
    accountIndex: number,
    identity?: AccountSessionIdentity,
  ): void {
    this.getUsedAccounts(identity).add(accountIndex)
  }

  wasUsedInSession(
    accountIndex: number,
    identity?: AccountSessionIdentity,
  ): boolean {
    return this.getUsedAccounts(identity).has(accountIndex)
  }

  shouldProactivelyRotate(
    family: ModelFamily,
    model: string | null | undefined,
    thresholdPercent: number,
    cacheTtlMs: number,
    identity?: AccountSessionIdentity,
  ): boolean {
    if (thresholdPercent <= 0) return false

    const current = this.getCurrentAccountForFamily(family, identity)
    if (!current?.cachedQuota || current.cachedQuotaUpdatedAt == null)
      return false

    const checkedAt = this.now()
    const age = checkedAt - current.cachedQuotaUpdatedAt
    if (age > cacheTtlMs) return false

    const quotaGroup = resolveQuotaGroup(family, model, current.cachedQuota)
    const groupData = currentSoftQuotaReading(
      current.cachedQuota[quotaGroup],
      checkedAt,
    )
    if (groupData?.remainingFraction == null) return false

    const remainingPercent = Math.max(
      0,
      Math.min(100, groupData.remainingFraction * 100),
    )
    return remainingPercent < thresholdPercent
  }

  proactivelyRotateForFamily(
    family: ModelFamily,
    model: string | null | undefined,
    softQuotaThresholdPercent: number,
    softQuotaCacheTtlMs: number,
    identity?: AccountSessionIdentity,
    excludeIndexes?: ReadonlySet<number>,
  ): A | null {
    const currentIndex = this.getActiveIndex(family, identity)

    const candidates = this.preferAccountOutsideParent(
      this.accounts.filter((acc) => {
        if (acc.enabled === false) return false
        if (excludeIndexes?.has(acc.index)) return false
        if (
          acc.accountIneligible === true ||
          acc.verificationRequired === true
        ) {
          return false
        }
        if (acc.index === currentIndex) return false
        clearExpiredRateLimits(acc, this.now)
        if (isRateLimitedForFamily(acc, family, this.now, model)) return false
        if (
          isOverSoftQuotaThreshold(
            acc,
            family,
            softQuotaThresholdPercent,
            softQuotaCacheTtlMs,
            this.now,
            model,
          )
        )
          return false
        if (this.isAccountCoolingDown(acc)) return false
        return true
      }),
      family,
      identity,
    )

    if (candidates.length === 0) return null

    const usedAccounts = this.getUsedAccounts(identity)
    const warmCandidates = candidates.filter((account) =>
      usedAccounts.has(account.index),
    )
    const pool = warmCandidates.length > 0 ? warmCandidates : candidates

    // Rank by the pool the model maps to on each account: an Argon
    // request compares Argon readings where they exist and Gemini
    // readings elsewhere, never promising Argon headroom it cannot see.
    pool.sort((a, b) => {
      const groupA = resolveQuotaGroup(family, model, a.cachedQuota)
      const groupB = resolveQuotaGroup(family, model, b.cachedQuota)
      const aRemaining = a.cachedQuota?.[groupA]?.remainingFraction ?? 0
      const bRemaining = b.cachedQuota?.[groupB]?.remainingFraction ?? 0
      return bRemaining - aRemaining
    })

    const selected = pool[0]
    if (!selected) return null

    const quotaKey = getQuotaKey(family, model)
    this.markTouchedForQuota(selected, quotaKey)
    this.setActiveIndex(family, selected.index, identity)

    return selected
  }

  markRateLimitedWithReason(
    account: A,
    family: ModelFamily,
    model: string | null | undefined,
    reason: RateLimitReason,
    retryAfterMs?: number | null,
    failureTtlMs: number = 3600_000, // Default 1 hour TTL
  ): number {
    const now = this.now()

    if (reason === 'UNKNOWN') {
      const backoffMs = calculateBackoffMs(reason, 0, retryAfterMs)
      const key = getQuotaKey(family, model)
      // An unconfirmed refusal never shortens an existing reset time: a longer
      // one comes from a confirmed limit or a quota reading at 0%.
      const resetAt = Math.max(
        account.rateLimitResetTimes[key] ?? 0,
        now + backoffMs,
      )
      if (resetAt !== account.rateLimitResetTimes[key])
        this.setRateLimit(account, family, model, backoffMs, now, 'rate')
      return backoffMs
    }

    // TTL-based reset: if last failure was more than failureTtlMs ago, reset count
    if (
      account.lastFailureTime !== undefined &&
      now - account.lastFailureTime > failureTtlMs
    ) {
      account.consecutiveFailures = 0
    }

    const failures = (account.consecutiveFailures ?? 0) + 1
    account.consecutiveFailures = failures
    account.lastFailureTime = now

    const admittedRetryAfter = quotaRetryAfter(
      account,
      family,
      model,
      reason,
      retryAfterMs,
      now,
    )
    const backoffMs = calculateBackoffMs(
      reason,
      failures - 1,
      admittedRetryAfter,
      this.random,
    )
    this.setRateLimit(
      account,
      family,
      model,
      backoffMs,
      now,
      reason === 'QUOTA_EXHAUSTED' ? 'quota' : 'rate',
    )

    return backoffMs
  }

  markRequestSuccess(account: A): void {
    if (account.consecutiveFailures) {
      account.consecutiveFailures = 0
    }
  }

  clearAllRateLimitsForFamily(
    family: ModelFamily,
    model?: string | null,
  ): void {
    for (const account of this.accounts) {
      this.clearRateLimit(account, getQuotaKey(family, model))
      account.consecutiveFailures = 0
    }
  }

  shouldTryOptimisticReset(
    family: ModelFamily,
    model?: string | null,
  ): boolean {
    const minWaitMs = this.getMinWaitTimeForFamily(family, model)
    return minWaitMs > 0 && minWaitMs <= 2_000
  }

  markAccountCoolingDown(
    account: A,
    cooldownMs: number,
    reason: CooldownReason,
  ): void {
    const until = this.now() + cooldownMs
    account.coolingDownUntil = until
    account.cooldownReason = reason
    const report = this.sink.cooldown
    if (report !== undefined && this.isLoaded(account, 'state change')) {
      report.call(this.sink, account, { until, reason })
    }
  }

  isAccountCoolingDown(account: A): boolean {
    if (account.coolingDownUntil === undefined) {
      return false
    }
    if (this.now() >= account.coolingDownUntil) {
      this.clearAccountCooldown(account)
      return false
    }
    return true
  }

  clearAccountCooldown(account: A): void {
    const hadCooldown =
      account.coolingDownUntil !== undefined ||
      account.cooldownReason !== undefined
    delete account.coolingDownUntil
    delete account.cooldownReason
    const report = this.sink.cooldown
    if (
      hadCooldown &&
      report !== undefined &&
      this.isLoaded(account, 'state change')
    ) {
      report.call(this.sink, account, null)
    }
  }

  getAccountCooldownReason(account: A): CooldownReason | undefined {
    return this.isAccountCoolingDown(account)
      ? account.cooldownReason
      : undefined
  }

  markTouchedForQuota(account: A, quotaKey: string): void {
    account.touchedForQuota[quotaKey] = this.now()
  }

  isFreshForQuota(account: A, quotaKey: string): boolean {
    const touchedAt = account.touchedForQuota[quotaKey]
    if (!touchedAt) return true

    const resetTime = account.rateLimitResetTimes[quotaKey as QuotaKey]
    if (resetTime && touchedAt < resetTime) return true

    return false
  }

  getFreshAccountsForQuota(
    quotaKey: string,
    family: ModelFamily,
    model?: string | null,
  ): A[] {
    return this.accounts.filter((acc) => {
      clearExpiredRateLimits(acc, this.now)
      return (
        acc.enabled !== false &&
        acc.accountIneligible !== true &&
        acc.verificationRequired !== true &&
        this.isFreshForQuota(acc, quotaKey) &&
        !isRateLimitedForFamily(acc, family, this.now, model) &&
        !this.isAccountCoolingDown(acc)
      )
    })
  }

  isRateLimited(
    account: A,
    family: ModelFamily,
    model?: string | null,
  ): boolean {
    return isRateLimitedForFamily(account, family, this.now, model)
  }

  setAccountEnabled(accountIndex: number, enabled: boolean): boolean {
    const account = this.accounts[accountIndex]
    if (!account) {
      return false
    }
    if (enabled && account.accountIneligible) {
      return false
    }
    this.applyEnabled(accountIndex, enabled)
    this.sink.enabled?.(account, enabled)

    this.sink.requestSave?.()
    return true
  }

  /** Changes the in-memory flag and moves a selection off a disabled account. */
  private applyEnabled(accountIndex: number, enabled: boolean): void {
    const account = this.accounts[accountIndex]
    if (!account) return
    account.enabled = enabled

    if (!enabled) {
      for (const family of Object.keys(
        this.currentAccountIndexByFamily,
      ) as ModelFamily[]) {
        if (this.currentAccountIndexByFamily[family] === accountIndex) {
          const next = this.accounts.find(
            (a, i) => i !== accountIndex && a.enabled !== false,
          )
          this.setGlobalActiveIndex(family, next?.index ?? -1)
        }
      }
    }
  }

  /**
   * Sets `row`'s enabled flag without reporting it, as when its store
   * already changed the flag, and moves a selection off it when it is
   * disabled. A row that left the pool changes only its own flag, never the
   * row now at its old index.
   */
  setEnabledInMemory(row: A, enabled: boolean): void {
    if (this.accounts.includes(row)) {
      this.applyEnabled(row.index, enabled)
    } else {
      row.enabled = enabled
    }
  }

  markAccountVerificationRequired(
    accountIndex: number,
    reason?: string,
    verifyUrl?: string,
  ): boolean {
    const account = this.accounts[accountIndex]
    if (!account) {
      return false
    }

    const timestamp = this.now()
    account.verificationRequired = true
    account.verificationRequiredAt = timestamp
    account.verificationRequiredReason = reason?.trim() || undefined
    if (
      account.accountIneligible === true ||
      account.accountIneligibleAt !== undefined ||
      account.accountIneligibleReason !== undefined
    ) {
      account.accountIneligible = false
      account.accountIneligibleAt = undefined
      account.accountIneligibleReason = undefined
      account.eligibilityStateUpdatedAt = timestamp
    }

    const normalizedVerifyUrl = verifyUrl?.trim()
    if (normalizedVerifyUrl) {
      account.verificationUrl = normalizedVerifyUrl
    }

    if (account.enabled !== false) {
      this.applyEnabled(accountIndex, false)
    }
    // The verdict, its metadata and the disabled flag land in one
    // attributed transition.
    this.sink.accessVerdict?.(account, {
      kind: 'verification-required',
      observedAt: timestamp,
      ...(account.verificationRequiredReason !== undefined
        ? { reason: account.verificationRequiredReason }
        : {}),
      ...(normalizedVerifyUrl ? { verificationUrl: normalizedVerifyUrl } : {}),
    })
    this.sink.requestSave?.()

    return true
  }

  markAccountIneligible(accountIndex: number, reason?: string): boolean {
    const account = this.accounts[accountIndex]
    if (!account) {
      return false
    }

    const timestamp = this.now()
    account.accountIneligible = true
    account.accountIneligibleAt = timestamp
    account.accountIneligibleReason =
      reason?.trim() || 'Google marked this account as ineligible.'
    account.eligibilityStateUpdatedAt = timestamp
    account.verificationRequired = false
    account.verificationRequiredAt = undefined
    account.verificationRequiredReason = undefined
    account.verificationUrl = undefined

    if (account.enabled !== false) {
      this.applyEnabled(accountIndex, false)
    }
    this.sink.accessVerdict?.(account, {
      kind: 'ineligible',
      observedAt: timestamp,
      reason: account.accountIneligibleReason,
    })
    this.sink.requestSave?.()
    return true
  }

  clearAccountAccessBlocks(
    accountIndex: number,
    enableAccount = false,
  ): boolean {
    const account = this.accounts[accountIndex]
    if (!account) {
      return false
    }

    const wasVerificationRequired = account.verificationRequired === true
    const wasIneligible = account.accountIneligible === true
    const hadMetadata =
      wasVerificationRequired ||
      wasIneligible ||
      account.verificationRequiredAt !== undefined ||
      account.verificationRequiredReason !== undefined ||
      account.verificationUrl !== undefined ||
      account.accountIneligibleAt !== undefined ||
      account.accountIneligibleReason !== undefined ||
      account.eligibilityStateUpdatedAt !== undefined

    account.verificationRequired = false
    account.verificationRequiredAt = undefined
    account.verificationRequiredReason = undefined
    account.verificationUrl = undefined
    account.accountIneligible = false
    account.accountIneligibleAt = undefined
    account.accountIneligibleReason = undefined
    const observedAt = this.now()
    if (wasIneligible || account.eligibilityStateUpdatedAt !== undefined) {
      account.eligibilityStateUpdatedAt = observedAt
    }

    const reenable =
      enableAccount &&
      (wasVerificationRequired || wasIneligible) &&
      account.enabled === false
    if (reenable) {
      this.applyEnabled(accountIndex, true)
    }
    if (reenable || hadMetadata) {
      this.sink.accessVerdict?.(account, {
        kind: 'cleared',
        observedAt,
        enable: enableAccount,
      })
      this.sink.requestSave?.()
    }
    return true
  }

  /**
   * Calculates the minimum wait time in milliseconds across eligible accounts
   * for a given model family (and optional model).
   *
   * Note: Returning `0` can mean either:
   * 1. No eligible candidates exist in the pool, OR
   * 2. At least one eligible candidate is hard/cooldown-ready without waiting
   *    (this does not imply the candidate is fully selectable, as soft quota
   *    or session-level policies may still apply).
   * Callers must distinguish "no eligible candidates" from "zero wait time"
   * by inspecting candidate pool availability / eligibility directly.
   *
   * @param family Model family (e.g., 'claude', 'gemini')
   * @param model Optional model name for per-model rate limits
   * @param eligibleIndexes Optional set of account indexes permitted for this request
   * @param includeCooldown Whether to factor in `coolingDownUntil` alongside quota rate limits
   * @returns Minimum wait duration in milliseconds, or 0 if hard/cooldown-ready or no candidates
   */
  getMinWaitTimeForFamily(
    family: ModelFamily,
    model?: string | null,
    eligibleIndexes?: Set<number> | null,
    includeCooldown: boolean = false,
  ): number {
    const now = this.now()
    const waits = this.accounts
      .filter((a) => {
        if (a.enabled === false) return false
        if (a.accountIneligible === true || a.verificationRequired === true) {
          return false
        }
        if (eligibleIndexes !== undefined && eligibleIndexes !== null) {
          if (!eligibleIndexes.has(a.index)) return false
        }
        return true
      })
      .map((a) => {
        clearExpiredRateLimits(a, this.now)
        const modelReset = model
          ? a.rateLimitResetTimes[getQuotaKey(family, model)]
          : undefined
        const cooldownWait =
          includeCooldown &&
          a.coolingDownUntil !== undefined &&
          a.coolingDownUntil > now
            ? a.coolingDownUntil - now
            : 0
        return Math.max(
          0,
          (a.rateLimitResetTimes[family] ?? now) - now,
          (modelReset ?? now) - now,
          cooldownWait,
        )
      })
    return waits.length > 0 ? Math.min(...waits) : 0
  }

  /**
   * Regenerate fingerprint for an account, saving the old one to history.
   * @param accountIndex - Index of the account to regenerate fingerprint for
   * @returns The new fingerprint, or null if account not found
   */
  regenerateAccountFingerprint(accountIndex: number): Fingerprint | null {
    const account = this.accounts[accountIndex]
    if (!account) return null

    // Save current fingerprint to history if it exists
    if (account.fingerprint) {
      const historyEntry: FingerprintVersion = {
        fingerprint: account.fingerprint,
        timestamp: this.now(),
        reason: 'regenerated',
      }

      if (!account.fingerprintHistory) {
        account.fingerprintHistory = []
      }

      // Add to beginning of history (most recent first)
      account.fingerprintHistory.unshift(historyEntry)

      // Trim to max history size
      if (account.fingerprintHistory.length > MAX_FINGERPRINT_HISTORY) {
        account.fingerprintHistory = account.fingerprintHistory.slice(
          0,
          MAX_FINGERPRINT_HISTORY,
        )
      }
    }

    // Generate and assign new fingerprint
    account.fingerprint = generateFingerprint()
    this.sink.fingerprint?.(account)
    this.sink.requestSave?.()

    return account.fingerprint
  }

  /**
   * Restore a fingerprint from history for an account.
   * @param accountIndex - Index of the account
   * @param historyIndex - Index in the fingerprint history to restore from (0 = most recent)
   * @returns The restored fingerprint, or null if account/history not found
   */
  restoreAccountFingerprint(
    accountIndex: number,
    historyIndex: number,
  ): Fingerprint | null {
    const account = this.accounts[accountIndex]
    if (!account) return null

    const history = account.fingerprintHistory
    if (!history || historyIndex < 0 || historyIndex >= history.length) {
      return null
    }

    // Capture the fingerprint to restore BEFORE modifying history
    const fingerprintToRestore = history[historyIndex]!.fingerprint

    // Save current fingerprint to history before restoring (if it exists)
    if (account.fingerprint) {
      const historyEntry: FingerprintVersion = {
        fingerprint: account.fingerprint,
        timestamp: this.now(),
        reason: 'restored',
      }

      account.fingerprintHistory!.unshift(historyEntry)

      // Trim to max history size
      if (account.fingerprintHistory!.length > MAX_FINGERPRINT_HISTORY) {
        account.fingerprintHistory = account.fingerprintHistory!.slice(
          0,
          MAX_FINGERPRINT_HISTORY,
        )
      }
    }

    // Restore the fingerprint
    account.fingerprint = { ...fingerprintToRestore, createdAt: this.now() }

    this.sink.fingerprint?.(account)
    this.sink.requestSave?.()

    return account.fingerprint
  }

  /**
   * Get fingerprint history for an account.
   * @param accountIndex - Index of the account
   * @returns Array of fingerprint versions, or empty array if not found
   */
  getAccountFingerprintHistory(accountIndex: number): FingerprintVersion[] {
    const account = this.accounts[accountIndex]
    if (!account?.fingerprintHistory) {
      return []
    }
    return [...account.fingerprintHistory]
  }

  /**
   * Record a successful API request for an account.
   * Tracks per model family with daily reset.
   */
  recordRequest(accountIndex: number, family: ModelFamily): void {
    const account = this.accounts[accountIndex]
    if (!account) return

    const today = new Date(this.now()).toISOString().slice(0, 10)

    if (
      !account.dailyRequestCounts ||
      account.dailyRequestCounts.date !== today
    ) {
      account.dailyRequestCounts = { date: today, claude: 0, gemini: 0 }
    }

    account.dailyRequestCounts[family]++
    account.lastUsed = this.now()
    // Each request is its own increment, computed under the row lock from
    // the stored count, so no request is lost to a concurrent writer.
    this.sink.usage?.(account, family, account.lastUsed)

    // Also track for session
    this.recordSessionRequest(accountIndex, family)
  }

  /**
   * Get request counts for an account for today.
   */
  getDailyRequestCounts(
    accountIndex: number,
  ): { date: string; claude: number; gemini: number } | null {
    const account = this.accounts[accountIndex]
    if (!account?.dailyRequestCounts) return null

    const today = new Date(this.now()).toISOString().slice(0, 10)
    if (account.dailyRequestCounts.date !== today) return null

    return { ...account.dailyRequestCounts }
  }

  /**
   * Get total daily request counts across all accounts for a model family.
   */
  getTotalDailyRequests(family: ModelFamily): number {
    const today = new Date(this.now()).toISOString().slice(0, 10)
    let total = 0
    for (const account of this.accounts) {
      if (account.dailyRequestCounts?.date === today) {
        total += account.dailyRequestCounts[family]
      }
    }
    return total
  }

  /**
   * Get a summary of daily request distribution across accounts.
   * Returns accounts sorted by request count (descending).
   */
  getDailyRequestSummary(
    family: ModelFamily,
  ): Array<{ index: number; email?: string; count: number }> {
    const today = new Date(this.now()).toISOString().slice(0, 10)
    const result: Array<{ index: number; email?: string; count: number }> = []

    for (const account of this.accounts) {
      const count =
        account.dailyRequestCounts?.date === today
          ? account.dailyRequestCounts[family]
          : 0
      if (count > 0) {
        result.push({ index: account.index, email: account.email, count })
      }
    }

    return result.sort((a, b) => b.count - a.count)
  }

  /**
   * Record a request for the current session (in-memory only).
   */
  recordSessionRequest(accountIndex: number, family: ModelFamily): void {
    const key = String(accountIndex)
    const current = this.sessionRequestCounts.get(key) ?? {
      claude: 0,
      gemini: 0,
    }
    current[family]++
    this.sessionRequestCounts.set(key, current)
  }

  /**
   * Get a summary of the current session's request usage.
   */
  getSessionSummary(): {
    durationMinutes: number
    totalClaude: number
    totalGemini: number
    requestsPerHour: number
    accountsUsed: number
    perAccount: Array<{
      index: number
      email?: string
      claude: number
      gemini: number
    }>
  } {
    const durationMs = this.now() - this.sessionStartTime
    const durationMinutes = Math.round(durationMs / 60000)
    const durationHours = durationMs / 3600000

    let totalClaude = 0
    let totalGemini = 0
    const perAccount: Array<{
      index: number
      email?: string
      claude: number
      gemini: number
    }> = []

    for (const [key, counts] of this.sessionRequestCounts) {
      const idx = Number(key)
      const account = this.accounts[idx]
      totalClaude += counts.claude
      totalGemini += counts.gemini
      if (counts.claude > 0 || counts.gemini > 0) {
        perAccount.push({
          index: idx,
          email: account?.email,
          claude: counts.claude,
          gemini: counts.gemini,
        })
      }
    }

    const totalRequests = totalClaude + totalGemini
    const requestsPerHour =
      durationHours > 0 ? Math.round(totalRequests / durationHours) : 0

    return {
      durationMinutes,
      totalClaude,
      totalGemini,
      requestsPerHour,
      accountsUsed: perAccount.length,
      perAccount: perAccount.sort(
        (a, b) => b.claude + b.gemini - (a.claude + a.gemini),
      ),
    }
  }

  isAccountOverSoftQuota(
    account: A,
    family: ModelFamily,
    thresholdPercent: number,
    cacheTtlMs: number,
    model?: string | null,
    excludeIndexes?: Set<number>,
  ): boolean {
    return isOverSoftQuotaThreshold(
      account,
      family,
      this.getEffectiveSoftQuotaThreshold(thresholdPercent, excludeIndexes),
      cacheTtlMs,
      this.now,
      model,
    )
  }

  /**
   * Calculates the minimum wait duration across eligible accounts until at least
   * one candidate becomes selectable.
   *
   * For each eligible account:
   *   accountWait = max(hardCooldownWait, applicableSoftResetDelay)
   * where hardCooldownWait uses getMinWaitTimeForFamily(..., includeCooldown=true).
   * Soft quota is applicable if and only if eligible.length > 1 and thresholdPercent < 100.
   * Unknown soft reset renders that account an unknown candidate.
   * Returns minimum known accountWait, or null if no eligible candidates or all unknown.
   */
  getMinSelectableWaitTimeForFamily(
    family: ModelFamily,
    thresholdPercent: number,
    cacheTtlMs: number,
    model?: string | null,
    eligibleIndexes?: Set<number> | null,
  ): number | null {
    const eligible = this.accounts.filter(
      (a) =>
        a.enabled !== false &&
        a.accountIneligible !== true &&
        a.verificationRequired !== true &&
        (eligibleIndexes == null || eligibleIndexes.has(a.index)),
    )
    if (eligible.length === 0) return null

    const now = this.now()
    const applySoftQuota = eligible.length > 1 && thresholdPercent < 100

    const knownWaits: number[] = []

    for (const acc of eligible) {
      const hardCooldownWait = this.getMinWaitTimeForFamily(
        family,
        model,
        new Set([acc.index]),
        true,
      )

      if (
        applySoftQuota &&
        isOverSoftQuotaThreshold(
          acc,
          family,
          thresholdPercent,
          cacheTtlMs,
          this.now,
          model,
        )
      ) {
        if (!model && family !== 'claude') {
          continue
        }
        const quotaGroup = resolveQuotaGroup(family, model, acc.cachedQuota)
        const groupData = currentSoftQuotaReading(
          acc.cachedQuota?.[quotaGroup],
          now,
        )
        if (!groupData?.resetTime) {
          continue
        }
        const resetTimestamp = Date.parse(groupData.resetTime)
        if (!Number.isFinite(resetTimestamp) || resetTimestamp <= now) {
          continue
        }
        const softResetDelay = resetTimestamp - now
        knownWaits.push(Math.max(hardCooldownWait, softResetDelay))
      } else {
        knownWaits.push(hardCooldownWait)
      }
    }

    if (knownWaits.length === 0) return null
    return Math.min(...knownWaits)
  }

  getOldestQuotaCacheAge(): number | null {
    let oldest: number | null = null
    for (const acc of this.accounts) {
      if (acc.enabled === false) continue
      if (acc.cachedQuotaUpdatedAt == null) return null
      const age = this.now() - acc.cachedQuotaUpdatedAt
      if (oldest === null || age > oldest) oldest = age
    }
    return oldest
  }

  /**
   * Check whether all eligible accounts (more than 1) are currently over the soft-quota threshold.
   * Returns false if thresholdPercent >= 100 or if <= 1 eligible account remains.
   */
  areAllAccountsOverSoftQuota(
    family: ModelFamily,
    thresholdPercent: number,
    cacheTtlMs: number,
    model?: string | null,
    eligibleIndexes?: Set<number> | null,
  ): boolean {
    if (thresholdPercent >= 100) return false
    const eligible = this.accounts.filter(
      (a) =>
        a.enabled !== false &&
        a.accountIneligible !== true &&
        a.verificationRequired !== true &&
        (eligibleIndexes == null || eligibleIndexes.has(a.index)),
    )
    if (eligible.length <= 1) return false
    return eligible.every((a) =>
      isOverSoftQuotaThreshold(
        a,
        family,
        thresholdPercent,
        cacheTtlMs,
        this.now,
        model,
      ),
    )
  }

  /**
   * Get minimum wait time until any eligible account's soft quota resets.
   * Operates over the eligible subset (enabled, non-ineligible, non-verification-required,
   * and present in `eligibleIndexes` when provided).
   * Returns null if no eligible accounts remain or no resetTime data is available.
   * Returns 0 if only 1 eligible account exists or any eligible account is below threshold.
   * Returns the minimum resetTime across all over-threshold eligible accounts.
   */
  getMinWaitTimeForSoftQuota(
    family: ModelFamily,
    thresholdPercent: number,
    cacheTtlMs: number,
    model?: string | null,
    eligibleIndexes?: Set<number> | null,
  ): number | null {
    if (thresholdPercent >= 100) return 0

    const eligible = this.accounts.filter(
      (a) =>
        a.enabled !== false &&
        a.accountIneligible !== true &&
        a.verificationRequired !== true &&
        (eligibleIndexes == null || eligibleIndexes.has(a.index)),
    )
    if (eligible.length === 0) return null
    if (eligible.length === 1) return 0

    // If any account is available (not over threshold), no wait needed
    const available = eligible.filter(
      (a) =>
        !isOverSoftQuotaThreshold(
          a,
          family,
          thresholdPercent,
          cacheTtlMs,
          this.now,
          model,
        ),
    )
    if (available.length > 0) return 0

    // All accounts are over threshold - find earliest reset time
    // For gemini family, we MUST have the model to distinguish pro vs flash quotas.
    // Fail-open (return null = no wait info) if model is missing to avoid blocking on wrong quota.
    if (!model && family !== 'claude') return null
    const now = this.now()
    const waitTimes: number[] = []

    for (const acc of eligible) {
      // Each account waits on the pool the model maps to on that account:
      // an Argon request waits on Argon resets where reported, Gemini
      // resets elsewhere.
      const quotaGroup = resolveQuotaGroup(family, model, acc.cachedQuota)
      const groupData = currentSoftQuotaReading(
        acc.cachedQuota?.[quotaGroup],
        now,
      )
      if (groupData?.resetTime) {
        const resetTimestamp = Date.parse(groupData.resetTime)
        if (Number.isFinite(resetTimestamp) && resetTimestamp > now) {
          waitTimes.push(resetTimestamp - now)
        }
      }
    }

    return waitTimes.length > 0 ? Math.min(...waitTimes) : null
  }
}
