/**
 * Account selection, retries, endpoint fallback, warmups and response handling
 * for one adapter location. All host state and effects arrive through ports.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { AgyResponseHeaderTimeoutError } from '../agy-transport.ts'
import {
  ANTIGRAVITY_ENDPOINT_DAILY,
  ANTIGRAVITY_ENDPOINT_FALLBACKS,
} from '../constants.ts'
import {
  type AgyTransportOptions,
  accessTokenExpired,
  type AccountManager as CoreAccountManager,
  calculateBackoffMs,
  computeSoftQuotaCacheTtlMs,
  currentSoftQuotaReading,
  type Fingerprint,
  getPublicModelDefinitions,
  getQuotaKey,
  getResolverAliasMap,
  type HealthScoreTracker,
  HostRefusalError,
  isClaudeThinkingModel,
  isRetiredAgyModel,
  isUpstreamFailure,
  MAX_UNCONFIRMED_RATE_LIMIT_RETRIES,
  type ManagedAccount,
  markUpstreamFailure,
  type OAuthAuthDetails,
  PRE_RESPONSE_DEADLINE_MS,
  type PreResponseClock,
  PreResponseDeadline,
  PreResponseTimeoutError,
  type ProjectContextResult,
  parseRateLimitReason,
  parseRefreshParts,
  preserveResponseMetadata,
  type QuotaGroup,
  type QuotaGroupSummary,
  type QuotaManager,
  quotaAccountIdentity,
  quotaExhaustedUntil,
  redactCredentialError,
  redactCredentialResponse,
  redactCredentialText,
  resolveQuotaGroup,
  systemInstructionHasHarnessIdentity,
  type TokenBucketTracker,
  unconfirmedRateLimitDelayMs,
  VAULT_ACCOUNT_REMEDY,
  type VaultConditionInput,
  type VaultConditionOutcome,
} from '../index.ts'
import type { ModelAccessPolicy } from '../model-access.ts'
import { googleForbiddenRefusal } from './account-access.ts'
import {
  createAfterHandoff,
  type RegisterResponseHandoff,
} from './after-handoff.ts'
import { AntigravityKillswitchError } from './errors.ts'
import {
  createRetryState,
  type RateLimitBackoffResult,
  type RetryState,
} from './fetch/retry-state.ts'
import { createWarmupState, type WarmupState } from './fetch/warmup.ts'
import {
  extractModelFromUrl,
  getModelFamilyFromUrl,
  isCapacityRetryBudgetExhausted,
  MAX_TOTAL_CAPACITY_RETRIES,
  toUrlString,
  toWarmupStreamUrl,
} from './fetch-routing.ts'
import { evaluateKillswitchForAccount, throwIfAllKilled } from './killswitch.ts'
import {
  type CapturedLocalGrant,
  isLocalGrantError,
  LocalGrantSupersededError,
} from './local-grant.ts'
import type {
  RequestConfig,
  RequestDebug,
  RequestDump,
  RequestLogger,
  RequestOperatorSettings,
  RequestSessionIdentity,
  RequestSessions,
} from './ports.ts'
import {
  EngineRefusalError,
  engineRefusalResponse,
  rememberResponseRefusal,
  responseRefusal,
} from './refusals.ts'
import type { PrepareRequestOptions, RequestWire } from './request.ts'
import {
  attachResponseCleanup,
  createRequestCancellation,
  getResponseCleanup,
  retainResponseLifetime,
} from './request-cancellation.ts'
import { isEmptyResponseBody } from './request-helpers.ts'
import {
  extractAntigravityError,
  extractRateLimitErrorInfoReason,
  createNativeGoogleErrorResponse as nativeErrorResponse,
  resolveRetryMetadata,
} from './retry-metadata.ts'
import type {
  BillingRequestKind,
  RequestRouting,
  RoutingCandidate,
  RoutingExhaustion,
  RoutingIdentity,
  RoutingRefusal,
} from './routing-port.ts'
import {
  appendThinkingOnlyResendInstruction,
  forwardInvalidOutputResend,
} from './streaming/invalid-output-resend.ts'
import type { ResendableInvalidOutput } from './streaming/refusal-stream.ts'
import { VaultBillingAttempt } from './vault-billing.ts'
import {
  observeVaultServed,
  observeVaultUpstream,
  reportVaultExhaustion,
  type VaultExhaustionProof,
} from './vault-routing.ts'

/**
 * Wait before retrying the same selection after its first 429.
 */
const FIRST_RETRY_DELAY_MS = 1000

// Re-probe within an hour even when no quota refresh has revealed a new allowance.
const MODEL_UNAVAILABLE_TTL_MS = 60 * 60 * 1000

// Routing is normally asked when a session is first placed, and its answer
// holds for the whole session. A slow answer that misses the deadline is costly
// while the wait itself is rare. Use the routing accessor's 2 s ceiling, well
// above routing's normal admission time.
const ROUTING_ASK_DEADLINE_MS = 2000

const REFUSAL_BODY_TIMEOUT_MS = 2_000
const REFUSAL_BODY_MAX_BYTES = 64 * 1024
const ACCOUNT_SUSPENDED_REASON =
  'Google suspended Antigravity access for this account.'

// Replay only a complete body so response processing and debug logging never
// reread a stalled or oversized upstream stream. Keep the real status and retry
// headers even when the body cannot be used as evidence.
async function readRefusalBody(
  response: Response,
  deadline: PreResponseDeadline,
) {
  const reader = response.body?.getReader()
  if (!reader) return { response, text: '' }
  const buffer = new Uint8Array(REFUSAL_BODY_MAX_BYTES)
  const stopAt = performance.now() + REFUSAL_BODY_TIMEOUT_MS
  let size = 0
  let finished = false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    finished = await deadline.wait(() =>
      Promise.race([
        (async () => {
          try {
            while (true) {
              const chunk = await reader.read()
              if (performance.now() >= stopAt) return false
              if (chunk.done) return true
              if (size + chunk.value.byteLength > buffer.byteLength)
                return false
              buffer.set(chunk.value, size)
              size += chunk.value.byteLength
            }
          } catch {
            return false
          }
        })(),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), REFUSAL_BODY_TIMEOUT_MS)
        }),
      ]),
    )
  } finally {
    clearTimeout(timer)
    if (!finished) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const body = finished ? buffer.subarray(0, size) : null
  const headers = new Headers(response.headers)
  if (!finished) {
    headers.delete('content-length')
    headers.delete('content-encoding')
  }
  return {
    response: preserveResponseMetadata(
      new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      }),
      response,
    ),
    text: body ? new TextDecoder().decode(body) : undefined,
  }
}

const routingIdentityKey = ({ accountId, credentialId }: RoutingCandidate) =>
  JSON.stringify([accountId, credentialId])

/**
 * Whole seconds a routing refusal asks the client to wait, or undefined when
 * routing gave no usable timing. Routing's own retry delay wins; otherwise the
 * time left until its reset instant, rounded up. Values are not capped, so the
 * header never claims an earlier retry than routing advised.
 */
export function routingRefusalRetryAfterSeconds(
  refused: RoutingRefusal['refused'],
  now: number,
): bigint | undefined {
  const { retryAfterSecs, resetsAtMs } = refused
  if (
    typeof retryAfterSecs === 'number' &&
    Number.isFinite(retryAfterSecs) &&
    retryAfterSecs > 0
  ) {
    return BigInt(Math.ceil(retryAfterSecs))
  }
  if (
    typeof resetsAtMs === 'number' &&
    Number.isFinite(resetsAtMs) &&
    resetsAtMs > now
  ) {
    return (BigInt(Math.ceil(resetsAtMs - now)) + 999n) / 1000n
  }
  return undefined
}

/** Raw Antigravity sender: the core CLI transport or a test double. */
export type RequestTransport = (
  url: string,
  init?: RequestInit,
  options?: AgyTransportOptions,
) => Promise<Response>

export interface RequestAccountRow {
  readonly index: number
  readonly email?: string
  readonly enabled?: boolean
  readonly accountIneligible?: boolean
  readonly accountIneligibleReason?: string
  readonly verificationRequired?: boolean
  readonly coolingDownUntil?: number
  readonly fingerprint?: Fingerprint
  /** Reset to 0 by the engine after a successful send. */
  consecutiveFailures?: number
  readonly rateLimitResetTimes: {
    readonly claude?: number
    readonly gemini?: number
  }
  readonly cachedQuota?: Partial<Record<QuotaGroup, QuotaGroupSummary>>
  readonly cachedQuotaUpdatedAt?: number
  readonly cachedQuotaAccountId?: string
  readonly capturedTierId?: string
  readonly capturedPaidTierId?: string
  readonly ref?: {
    readonly id: string
    readonly credentialEpoch: number
    readonly identity?: string
  }
  readonly route?: {
    readonly routeId: string
    readonly credentialId: string
    readonly accountIdentity: string
  }
}

type CoreArgs<K extends keyof CoreAccountManager> =
  CoreAccountManager[K] extends (...args: infer P) => unknown ? P : never
type CoreArgsAfterAccount<K extends keyof CoreAccountManager> =
  CoreArgs<K> extends [unknown, ...infer Rest] ? Rest : never
type CoreResult<K extends keyof CoreAccountManager> =
  CoreAccountManager[K] extends (...args: never[]) => infer R ? R : never

/**
 * Selection, rate-limit, toast and usage bookkeeping over one location's
 * rows. It has no credential operation. The arguments and results are the
 * core `AccountManager`'s, with its row type replaced by `A`, so a core
 * manager is a `RequestAccountPool<ManagedAccount>` as is.
 *
 * Account selection stays Antigravity's own policy. It is not delegated to
 * the `@cortexkit/common-auth` `./routing` entry, whose published semantics
 * differ in four ways that would change which account serves a request:
 *
 * 1. Cold start: `admit()` refuses an OAuth row with no quota reading, a
 *    missing window or an unknown reset (`dist/routing/admission.d.ts`,
 *    refusals `needs-first-reading`, `unknown-window`, `unknown-reset`).
 *    Antigravity selection and its killswitch pass such a row.
 * 2. Rate limits: admission keeps one mark per row (`rateLimitMarks` in
 *    `ExclusionInputs`, same file). Antigravity keeps marks per quota key
 *    (family, model and header style) and switches between the two Gemini
 *    quota pools.
 * 3. Strategies: the library routes only `ordered` or `sticky-balanced`
 *    (`RoutingMode`, `dist/routing/ordered.d.ts`), and both routes run
 *    admission (`OrderedRouteInput` and `StickyRouteInput` extend
 *    `AdmissionInput`). Antigravity uses sticky, round-robin and hybrid
 *    (health and token-bucket) selection. The process id can offset the
 *    starting account index, and child sessions can inherit a parent's pin.
 * 4. Soft quota: Antigravity excludes accounts over
 *    `soft_quota_threshold_percent`, never the only usable account, and
 *    waits for the soonest reset. The library has no admission equivalent;
 *    `reservePercent` only weights sticky selection
 *    (`dist/routing/sticky.d.ts`).
 *
 * The killswitch verdict is a per-row boolean on both sides, but every
 * library route that accepts it also runs the admission gates above.
 */
export interface RequestAccountPool<A extends RequestAccountRow> {
  areAllAccountsOverSoftQuota(
    ...args: CoreArgs<'areAllAccountsOverSoftQuota'>
  ): boolean
  getAccountCount(): number
  getAccounts(): A[]
  getAccountsSnapshot(): A[]
  getEnabledAccounts(): A[]
  getCurrentAccountForFamily(
    ...args: CoreArgs<'getCurrentAccountForFamily'>
  ): A | null
  getRoutedAccountForFamily(
    ...args: CoreArgs<'getRoutedAccountForFamily'>
  ): A | null
  useRoutedAccount(
    account: A,
    ...rest: CoreArgsAfterAccount<'useRoutedAccount'>
  ): A | null
  isAccountCoolingDown(account: A): boolean
  isAccountOverSoftQuota(
    account: A,
    ...rest: CoreArgsAfterAccount<'isAccountOverSoftQuota'>
  ): boolean

  getCurrentOrNextForFamily(
    ...args: CoreArgs<'getCurrentOrNextForFamily'>
  ): A | null
  getDailyRequestCounts(
    ...args: CoreArgs<'getDailyRequestCounts'>
  ): CoreResult<'getDailyRequestCounts'>
  getMinWaitTimeForFamily(...args: CoreArgs<'getMinWaitTimeForFamily'>): number
  getMinWaitTimeForSoftQuota(
    ...args: CoreArgs<'getMinWaitTimeForSoftQuota'>
  ): number | null
  getMinSelectableWaitTimeForFamily(
    ...args: CoreArgs<'getMinSelectableWaitTimeForFamily'>
  ): number | null
  getSessionSummary(): CoreResult<'getSessionSummary'>
  getTotalDailyRequests(...args: CoreArgs<'getTotalDailyRequests'>): number
  isRateLimited(
    account: A,
    ...rest: CoreArgsAfterAccount<'isRateLimited'>
  ): boolean
  markAccountCoolingDown(
    account: A,
    ...rest: CoreArgsAfterAccount<'markAccountCoolingDown'>
  ): void
  markAccountIneligible(...args: CoreArgs<'markAccountIneligible'>): boolean
  markAccountUsed(...args: CoreArgs<'markAccountUsed'>): void
  markAccountVerificationRequired(
    ...args: CoreArgs<'markAccountVerificationRequired'>
  ): boolean
  markRateLimited(
    account: A,
    ...rest: CoreArgsAfterAccount<'markRateLimited'>
  ): void
  markRateLimitedWithReason(
    account: A,
    ...rest: CoreArgsAfterAccount<'markRateLimitedWithReason'>
  ): number
  markToastShown(...args: CoreArgs<'markToastShown'>): void
  proactivelyRotateForFamily(
    ...args: CoreArgs<'proactivelyRotateForFamily'>
  ): A | null
  recordRequest(...args: CoreArgs<'recordRequest'>): void
  recordSessionUsage(...args: CoreArgs<'recordSessionUsage'>): void
  regenerateAccountFingerprint(
    ...args: CoreArgs<'regenerateAccountFingerprint'>
  ): CoreResult<'regenerateAccountFingerprint'>
  requestSaveToDisk(): void
  shouldProactivelyRotate(...args: CoreArgs<'shouldProactivelyRotate'>): boolean
  shouldShowAccountToast(...args: CoreArgs<'shouldShowAccountToast'>): boolean
  wasUsedInSession(...args: CoreArgs<'wasUsedInSession'>): boolean
}

/**
 * Credentials kept on the location's own pool rows (local or legacy
 * location on its local account repository): the selected row's stored
 * token is refreshed when expired, its project is resolved, and the result
 * is written back to the pool. One token and project serve every send of
 * that selection.
 */
export interface LocalRequestCredentials<A extends RequestAccountRow> {
  readonly domain: 'local'
  /** The stored OAuth record of a row. */
  toAuthDetails(account: A): OAuthAuthDetails
  /** Write a refreshed or project-resolved record back to its row. */
  updateFromAuth(account: A, auth: OAuthAuthDetails): void
  /** Drop a row whose refresh token was revoked; true when it was removed. */
  removeAccount(account: A): boolean
  saveToDisk(): Promise<void>
  saveToDiskReplace(): Promise<void>
  /**
   * Refresh the selected row's expired access token. The row itself is
   * passed; an implementation refreshes exactly that row (a repository
   * adapter captures the row's ref before its first await) and never looks a
   * row up by refresh token. It returns the refreshed record as stored for
   * that row, so later grant checks see the successor credential; undefined
   * means the refresh failed.
   */
  refresh(
    account: A,
    admit?: () => Promise<void>,
  ): Promise<OAuthAuthDetails | undefined>
  /** Resolve the project the request is sent under. */
  ensureProject(
    auth: OAuthAuthDetails,
    admit?: () => Promise<void>,
  ): Promise<ProjectContextResult>
  /** True when a refresh error means the refresh token was revoked. */
  isInvalidGrant(error: unknown): boolean
  /** Clear host-stored OAuth credentials once the last account is removed. */
  clearStoredAuth(): Promise<void>
  /**
   * Capture the bearer and original row reference before any save, project
   * lookup or other await. For store accounts the ref includes row ID, the
   * credential replacement epoch, and authenticated identity; a refresh does
   * not advance that epoch. Later account changes cannot replace this ref.
   *
   * check() runs immediately before main sends, thinking warmups and cache
   * probes. It rejects unavailable metadata or a removed, disabled, replaced
   * or token-superseded credential. A store resolver can separately adopt the
   * current token at the original ref. This request executor may then capture
   * a new grant and rebuild once per request, without modifying the captured
   * check or penalizing the account for an ordinary token change.
   */
  captureGrant(grant: {
    readonly account: A
    readonly accessToken: string
  }): CapturedLocalGrant
  /**
   * The executor starts this optional quota refresh callback after a successful
   * send without awaiting it. `createLocalQuotaRefresh` supplies a callback that
   * refreshes the selected row's quota in a core manager, using the configured
   * interval. Without a callback, requests do not refresh quota. The signal stays
   * linked to executor shutdown until the quota refresh settles, independently
   * of response-body cleanup.
   */
  refreshQuotaAfterSuccess?(
    account: A,
    intervalMinutes: number,
    signal?: AbortSignal,
  ): Promise<void>
}

/**
 * Credentials held by a vault: the engine never sees a stored token. Every
 * physical send (each endpoint attempt, retry and fallback) asks for a fresh
 * admission and uses that admission's token and project for that one send
 * only; nothing is refreshed, cached or written to a pool row.
 */
export interface VaultRequestCredentials<A extends RequestAccountRow> {
  readonly domain: 'vault'
  /** The host binds one route without asking the routing service to select it. */
  readonly boundRoute?: boolean
  /** Non-secret roster identity; this never admits a credential or refreshes a token. */
  routingCandidate?(account: A): RoutingCandidate
  /** Decide whether a fresh admission may retry a 401 from the served admission. */
  retryAfter401?(
    served: RequestSendAdmission,
    current: RequestSendAdmission | undefined,
    site: string,
  ): boolean
  admit(request: {
    /** The metadata row selected for this send. */
    readonly account: A
    readonly signal: AbortSignal | undefined
  }): Promise<RequestSendAdmission>
  /**
   * The message for a request that finds no account, when the vault said
   * why it serves this host none; read without I/O. Undefined, or no method,
   * keeps the general vault remedy.
   */
  emptyRosterRefusal?(): string | undefined
}

type VaultConditionWork = () => Promise<VaultConditionOutcome> | undefined

interface RequestCompletion {
  bodyCleanup?: Promise<void>
  refusal?: () => Response
  quota?: (signal: AbortSignal) => Promise<void>
  vaultConditions: VaultConditionWork[]
}

/** One vault admission, valid for exactly one physical send. */
export interface RequestSendAdmission {
  readonly fromKeptReceipt?: true
  /** The vault credential this admission serves. */
  readonly credentialId: string
  /** The account the vault asserted for this admission. */
  readonly accountIdentity: string
  /** The record version served; a 401 is reported against it. */
  readonly recordVersion: number
  readonly accessToken: string
  /** The Antigravity project served with this same admission. */
  readonly projectId: string
  /**
   * Reports a 401 served to this send against the exact record version
   * this admission carried. A kept receipt is discarded without a vault report.
   * A reporting failure is logged and ignored unless the request was aborted.
   */
  report401(status: number): Promise<unknown>
  reportCondition?(input: VaultConditionInput): Promise<VaultConditionOutcome>
  clearCondition?(): Promise<VaultConditionOutcome>
}

/** Which store holds the selected row's credentials. */
export type RequestCredentials<A extends RequestAccountRow> =
  | LocalRequestCredentials<A>
  | VaultRequestCredentials<A>

/** A prepared upstream request, as `RequestWire.prepare` returns it. */
export type PreparedAgyRequest = ReturnType<RequestWire['prepare']>

/** What a Google 403 body says about the account that received it. */
export interface AccountAccessErrorDetails {
  validationRequired: boolean
  accountIneligible: boolean
  message?: string
  verifyUrl?: string
  structuredVerifyUrl?: string
}

/** The account and header style a session's request was finally sent with. */
export interface RequestRoutingEntry {
  accountId: string
  modelFamily: 'claude' | 'gemini'
  headerStyle: 'antigravity'
  strategy?: 'sticky' | 'round-robin' | 'hybrid'
  updatedAt: number
}

export type RequestNoticeVariant = 'info' | 'warning' | 'success' | 'error'

/** One upstream send's wire inputs, taken from a single credential grant. */
export interface AgyWireRequestInput {
  /** The host's Generative Language URL (or Request). */
  readonly input: RequestInfo
  readonly init?: RequestInit
  readonly accessToken: string
  readonly projectId: string
  /** Antigravity endpoint for this attempt. */
  readonly endpoint?: string
  /** Close the tool loop and retry after a corrupted-thinking rejection. */
  readonly forceThinkingRecovery?: boolean
  readonly options?: PrepareRequestOptions
}

/**
 * Prepares one upstream Antigravity request: payload transforms, AGY
 * metadata and envelope, header order and the endpoint URL. It is the single
 * entry point the engine uses for every send, and the rules are exactly
 * `RequestWire.prepare`'s.
 */
export function prepareAgyWireRequest(
  wire: Pick<RequestWire, 'prepare'>,
  request: AgyWireRequestInput,
): PreparedAgyRequest {
  return wire.prepare(
    request.input,
    request.init,
    request.accessToken,
    request.projectId,
    request.endpoint,
    request.forceThinkingRecovery ?? false,
    request.options,
  )
}

/**
 * One location's collaborators for the shared request engine. `A` is the
 * location's pool row type; `credentials.domain` selects how a selected row
 * becomes a token and project.
 */
export interface RequestServicesDeps<A extends RequestAccountRow> {
  readonly preResponseClock?: PreResponseClock
  /** Wall clock for the process-local model-availability cache. */
  readonly modelAvailabilityNow?: () => number
  /** Check the persistent account source before each operation that uses credentials. */
  readonly assertAdmission?: (signal: AbortSignal) => Promise<void>
  readonly config: RequestConfig
  readonly accounts: RequestAccountPool<A>
  readonly credentials: RequestCredentials<A>
  /** This location's AGY conversation/trajectory session metadata. */
  readonly sessions: RequestSessions
  /** Keep the response alive through cleanup, and scope displayed thoughts to the conversation. */
  readonly typedEvents?: boolean
  /** Legacy session headers and request-kind markers are interpreted by the adapter. */
  readonly readSession: (headers?: HeadersInit) => RequestSessionIdentity
  readonly isTitleRoutingRequest: (
    kind: RequestKind | undefined,
    headers?: HeadersInit,
  ) => boolean
  readonly routing: RequestRouting
  /** Sign-in command used in host-visible reauthorization guidance. */
  readonly authCommand: string
  /** Verification guidance for a host without a Verify accounts action. */
  readonly verificationRemedy?: 'browser_sign_in'
  /** Fixed refusal for hosts whose account can only be replaced by signing in again. */
  readonly reauthorize?: () => HostRefusalError
  /**
   * Live operator settings: routing overrides and the killswitch, which
   * excludes accounts whose remaining quota is below a threshold.
   */
  readonly operatorSettings?: RequestOperatorSettings
  /**
   * The per-account model lists (`account_models`) in force, read without
   * I/O on every selection pass. An account its list forbids for the
   * request's model is never chosen, warmed or retried for that model. It is
   * not rate-limited or cooled down: nothing about the account is marked.
   * Omitted, every account serves every model.
   */
  readonly modelAccess?: () => Pick<ModelAccessPolicy, 'allows'>
  /**
   * Raw HTTP/1.1 AGY sender for content requests. The engine
   * transforms the request first, then passes the prepared URL, init and
   * the caller's AbortSignal to it.
   */
  readonly transport: RequestTransport
  readonly wire: RequestWire
  readonly debug: RequestDebug
  readonly dump: RequestDump
  readonly logger: RequestLogger
  readonly trackers: {
    readonly health: Pick<
      HealthScoreTracker,
      'recordFailure' | 'recordRateLimit' | 'recordSuccess'
    >
    readonly token: Pick<TokenBucketTracker, 'consume' | 'refund'>
  }
  /**
   * Recognises Google's ACCOUNT_INELIGIBLE and VALIDATION_REQUIRED 403
   * bodies. It does not classify quota errors.
   */
  classifyAccessError(bodyText: string): AccountAccessErrorDetails
  /** Host notice. Rejections and throws are ignored. */
  notify?(message: string, variant: RequestNoticeVariant): unknown
  /**
   * Records the route a session's request was dispatched on. Called without
   * awaiting; the dispatch path never waits on it and a throw is ignored.
   */
  onRouting?(sessionId: string, entry: RequestRoutingEntry): void
}

/** Per-request inputs the host supplies alongside the HTTP request. */
export interface RequestExecuteOptions {
  /** Installed by the host adapter; executor completion is not publication. */
  readonly onResponseHandoff?: RegisterResponseHandoff
  /**
   * The host session this request belongs to. When omitted, the adapter's
   * session header reader supplies it.
   */
  readonly session?: RequestSessionIdentity
  /** A host may bind notice delivery to this request's session. */
  readonly notify?: (message: string, variant: RequestNoticeVariant) => unknown
  /**
   * The host's request kind. `title` routes the request as a session title
   * (see `routeTitleModel`); every kind other than `primary` keeps its own
   * AGY session metadata. Omitted by hosts that do not report a kind.
   */
  readonly kind?: RequestKind
  /** Selected catalog thinking variant ID; legacy hosts leave this unset. */
  readonly variant?: string
  /** Observers of main attempts; neither can replace what is sent or received. */
  readonly onPayload?: (payload: unknown) => unknown
  readonly onResponse?: (response: {
    status: number
    headers: Headers
  }) => unknown
  /**
   * Raw sender for this request's `antigravity` header-style sends, in place
   * of `RequestServicesDeps.transport`. It receives the transformed request's
   * URL and init, and the pre-response deadline's signal.
   */
  readonly transport?: RequestTransport
}

/** The request kinds a host can report for a model request. */
export type RequestKind = 'primary' | 'compaction' | 'title' | 'generate'

/**
 * The model a title request is sent to when the host selected one this
 * plugin does not serve: an unregistered, non-retired model.
 */
export const TITLE_FALLBACK_MODEL = 'gemini-4-neon-low'

/**
 * Routes a title request after retirement has been checked. Unregistered
 * models use `TITLE_FALLBACK_MODEL`; everything else in the URL is unchanged.
 */
export function routeTitleModel(url: string): string {
  const model = extractModelFromUrl(url)
  if (model === null || isRetiredAgyModel(model)) return url
  const registered =
    Object.hasOwn(getPublicModelDefinitions(), model) ||
    Object.hasOwn(getResolverAliasMap(), model)
  if (registered) return url
  return url.replace(`/models/${model}`, `/models/${TITLE_FALLBACK_MODEL}`)
}

/**
 * Return the retired-model error using only the model registry: callers need
 * neither an initialized account store nor an available vault to reject it.
 */
export function retiredModelResponse(
  url: string,
  selectedModel?: string,
): Response | undefined {
  const model = extractModelFromUrl(url)
  if (
    (model && isRetiredAgyModel(model)) ||
    (selectedModel && isRetiredAgyModel(selectedModel))
  ) {
    return engineRefusalResponse('retired_model')
  }
}

/**
 * The AGY metadata key for a request: the host session for primary (and
 * kind-less) requests, a separate per-kind key for every other kind.
 */
function agyMetadataIdentity(
  identity: RequestSessionIdentity,
  kind: RequestKind | undefined,
): RequestSessionIdentity {
  if (kind === undefined || kind === 'primary' || !identity.sessionId) {
    return identity
  }
  return {
    sessionId: `${identity.sessionId}#${kind}`,
    parentSessionId: identity.parentSessionId,
  }
}

/** The shared engine bound to one location. */
export interface AntigravityRequestExecutor {
  /**
   * Sends a Generative Language request through account selection, retries
   * and response transformation. Cancellation from the caller and from
   * shutdown goes to the pre-response deadline, whose signal guards every
   * wait and send.
   */
  execute(
    input: RequestInfo | URL,
    init?: RequestInit,
    options?: RequestExecuteOptions,
  ): Promise<Response>
  /**
   * Stops admitting requests without cancelling the ones already admitted:
   * later `execute` calls reject, while admitted requests keep their retries
   * and response bodies. Resolves once every admitted request and body has
   * finished, then releases retry and warmup bookkeeping. A later `dispose`
   * still aborts whatever is left.
   */
  retire(): Promise<void>
  /**
   * Aborts every admitted request and response body, waits for them to
   * finish, then releases retry and warmup bookkeeping.
   */
  dispose(): Promise<void>
}

/**
 * Builds a Google-style 401 envelope describing a missing-account failure.
 *
 * A synthetic 200 SSE body pretending to be a Gemini stream hid the underlying
 * misconfiguration from any caller that inspected `response.status`. Callers
 * (notably OpenCode's HTTP layer) treat 200 as success and silently swallow
 * the payload, so the user sees nothing. Surfacing a real 401 with the
 * standard Google error envelope makes the failure actionable.
 */
function createNoAccountResponse(message: string, model: string): Response {
  const body = {
    error: {
      code: 401,
      message,
      status: 'UNAUTHENTICATED',
    },
  }
  return new Response(JSON.stringify(body), {
    status: 401,
    headers: {
      'Content-Type': 'application/json',
      'X-Antigravity-Error-Type': 'no_accounts',
      'X-Antigravity-Requested-Model': model,
    },
  })
}

/** Formats a millisecond duration for human-readable wait/status messages. */
function formatWaitTime(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const seconds = Math.ceil(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = seconds % 60
  if (minutes < 60) {
    return remainingSeconds > 0
      ? `${minutes}m ${remainingSeconds}s`
      : `${minutes}m`
  }
  const hours = Math.floor(minutes / 60)
  const remainingMinutes = minutes % 60
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`
}

function vaultAdmissionRefusal(error: unknown) {
  // The hosts can supply different copies of common-auth. Match its error
  // names and machine-readable kinds, never the supplied diagnostic text.
  if (!(error instanceof Error)) return
  if (
    error.name === 'ClaustrumUnreachableError' &&
    'kind' in error &&
    error.kind === 'unavailable'
  )
    return 'vault_unreachable' as const
  if (
    error.name === 'ClaustrumCredentialError' &&
    'code' in error &&
    error.code === 'grant_denied'
  )
    return 'vault_grant_denied' as const
}

/**
 * Sleep for `ms` milliseconds, rejecting with the abort reason when the
 * supplied signal fires before the timer elapses.
 */
function sleep(
  ms: number,
  signal?: AbortSignal | null,
  unref = false,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        signal.reason instanceof Error ? signal.reason : new Error('Aborted'),
      )
      return
    }

    const timerMs = Math.min(Math.max(0, Math.floor(ms)), 2147483647)
    const timeout = setTimeout(() => {
      cleanup()
      resolve()
    }, timerMs)
    if (unref) timeout.unref?.()

    const onAbort = () => {
      cleanup()
      reject(
        signal?.reason instanceof Error ? signal.reason : new Error('Aborted'),
      )
    }

    const cleanup = () => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onAbort)
    }

    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const WAIT_MESSAGES = {
  account_free: 'Waiting for an available account...',
  account_limit: 'Waiting for the same account (prompt cache preserved)...',
  rate_limited: 'Rate limited. Retrying...',
  server_busy: 'Server busy. Retrying...',
} as const
const REQUEST_NOTICES = {
  waiting: (ms: number) =>
    `Waiting ${Math.max(1, Math.ceil(ms / 1000))}s for an available Antigravity account.`,
  capacity: (seconds: number) =>
    `Antigravity is waiting for capacity. Retrying in ${seconds}s.`,
  empty: (attempt: number, total: number) =>
    `Empty response received. Retrying (${attempt}/${total})...`,
  verification: (remedy: string) =>
    `An Antigravity account needs verification. ${remedy}`,
  ineligible: (remedy: string) =>
    `An account is not eligible for Antigravity and has been disabled. ${remedy}`,
} as const

type RequestWaitReason = keyof typeof WAIT_MESSAGES
type RoutingWait = {
  sessionId: string
  waitId: string
  reason: RequestWaitReason
  nextMs: number
  attempt?: number
  message: string
}
interface RoutingWaits {
  sleep(
    ms: number,
    signal: AbortSignal | null | undefined,
    sessionId: string | undefined,
    reason: RequestWaitReason,
    attempt?: number,
  ): Promise<void>
  resumed(): void
}

/** A finished sleep is not a resumed request: resume only at the next upstream send. */
function createRoutingWaitReports(
  routing: RequestRouting,
  cancellation: AbortSignal,
): RoutingWaits & { finish(): void } {
  const pending: RoutingWait[] = []
  const finish = (outcome: 'resumed' | 'cancelled' | 'abandoned') => {
    for (const wait of pending.splice(0)) {
      routing.report({ kind: 'wait', phase: 'end', ...wait, outcome })
    }
  }
  return {
    sleep(ms, signal, sessionId, reason, attempt) {
      if (ms >= 2000 && sessionId && routing.hasAccessor()) {
        const wait: RoutingWait = {
          sessionId,
          waitId: randomUUID(),
          reason,
          nextMs: Date.now() + ms,
          ...(attempt === undefined ? {} : { attempt }),
          message: WAIT_MESSAGES[reason],
        }
        pending.push(wait)
        routing.report({ kind: 'wait', phase: 'start', ...wait })
      }
      return sleep(ms, signal)
    },
    resumed: () => finish('resumed'),
    finish: () => finish(cancellation.aborted ? 'cancelled' : 'abandoned'),
  }
}

/**
 * Background quota refresh after a successful send, for rows held in a core
 * account manager. It reads the row's refresh token, so it applies to local
 * credentials only. A reading for a row removed or replaced meanwhile is
 * dropped.
 */
export function createLocalQuotaRefresh(
  accountManager: Pick<
    CoreAccountManager,
    | 'getAccounts'
    | 'getAccountsForQuotaCheck'
    | 'updateQuotaCache'
    | 'requestSaveToDisk'
  >,
  quotaManager: Pick<QuotaManager, 'refreshAccount' | 'hashedLogLabel'>,
  log: RequestLogger,
  assertAdmission?: () => Promise<void>,
): (
  account: ManagedAccount,
  intervalMinutes: number,
  signal?: AbortSignal,
) => Promise<void> {
  return async function refreshQuotaAfterSuccess(
    account: ManagedAccount,
    intervalMinutes: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (intervalMinutes <= 0) return
    await assertAdmission?.()

    const accountIndex = accountManager.getAccounts().indexOf(account)
    if (accountIndex === -1 || account.enabled === false) return

    const intervalMs = intervalMinutes * 60 * 1000
    const age =
      account.cachedQuotaUpdatedAt != null
        ? Date.now() - account.cachedQuotaUpdatedAt
        : Infinity

    if (age < intervalMs) return

    let singleAccount:
      | ReturnType<CoreAccountManager['getAccountsForQuotaCheck']>[number]
      | undefined
    try {
      const accountsForCheck = accountManager.getAccountsForQuotaCheck()
      singleAccount = accountsForCheck[accountIndex]
      if (!singleAccount) return

      // The core quota cache write is attributed to the refresh token the
      // reading was taken with, so a reading never lands on a successor.
      const expectedRefreshToken = singleAccount.refreshToken

      const result = await quotaManager.refreshAccount(singleAccount, {
        index: accountIndex,
        purpose: 'advisory',
        ...(signal ? { signal } : {}),
      })

      if (signal?.aborted) return
      await assertAdmission?.()
      if (
        result.status === 'ok' &&
        result.quota?.groups &&
        result.checkedAt !== undefined
      ) {
        // Re-resolve the selected row itself. If it was removed meanwhile,
        // drop the reading rather than writing onto whichever row shifted
        // into its slot.
        const currentIndex = accountManager.getAccounts().indexOf(account)
        if (currentIndex === -1) return
        if (
          accountManager.updateQuotaCache(
            currentIndex,
            result.quota.groups,
            expectedRefreshToken,
            result.checkedAt,
          )
        )
          accountManager.requestSaveToDisk()
      }
    } catch (err) {
      log.debug(
        `quota-refresh-failed ${singleAccount ? quotaManager.hashedLogLabel('account', singleAccount) : `idx-${accountIndex}`}`,
        { error: String(err) },
      )
    }
  }
}

/**
 * Builds one location's request engine. Each executor owns its retry and
 * warmup bookkeeping, so disposing it releases every counter.
 */
export function createRequestExecutor<A extends RequestAccountRow>(
  deps: RequestServicesDeps<A>,
): AntigravityRequestExecutor {
  const {
    config,
    accounts: accountManager,
    credentials,
    sessions: agySessionRegistry,
    readSession,
    isTitleRoutingRequest,
    routing,
    authCommand,
    operatorSettings,
    modelAccess,
    transport: defaultTransport,
    wire,
    debug,
    dump,
    logger: log,
    trackers,
    classifyAccessError,
    notify,
    onRouting,
  } = deps

  const createNativeGoogleErrorResponse = (
    options: Parameters<typeof nativeErrorResponse>[0],
  ) => nativeErrorResponse(options, authCommand)

  const retryState: RetryState = createRetryState()
  const warmupState: WarmupState = createWarmupState()
  // One executor serves every request of its interceptor/location pipeline.
  // Keep evidence that an account cannot serve a model separate from retry and health state.
  const modelAvailabilityNow = deps.modelAvailabilityNow ?? Date.now
  const unavailableModels = new Map<
    string | A,
    Map<
      string,
      {
        recordedAt: number
        quotaUpdatedAt: number | undefined
        tier: string
        argonPool: boolean
        label: string
      }
    >
  >()
  const accountKey = (account: A): string | A => {
    if (credentials.domain === 'vault') {
      const route = account.route
      return route
        ? JSON.stringify([
            'vault',
            route.routeId,
            route.credentialId,
            route.accountIdentity,
          ])
        : account
    }
    if (account.ref) {
      const ref = account.ref
      return JSON.stringify([
        'local',
        ref.id,
        ref.credentialEpoch,
        ref.identity,
      ])
    }
    // Legacy pool-file accounts have no RowRef. Include their credential so
    // re-login cannot inherit evidence about the previous login of an email.
    const refresh = credentials.toAuthDetails(account).refresh
    return JSON.stringify([
      'pool-file',
      account.email?.toLowerCase(),
      createHash('sha256')
        .update(parseRefreshParts(refresh).refreshToken)
        .digest('hex'),
    ])
  }
  const tierOf = (account: A) =>
    JSON.stringify([account.capturedTierId, account.capturedPaidTierId])
  /**
   * Indexes of the accounts whose `account_models` list forbids `model`.
   * Lists are keyed by the account's stable id: the vault roster route id or
   * the local store row id. A row with neither (a pool-file account) has no
   * list, so only a deny-all policy excludes it. The policy canonicalizes the
   * model itself, so tier suffixes and aliases are matched as the model they
   * resolve to.
   */
  const modelAccessExcluded = (
    model: string | null | undefined,
  ): Set<number> | undefined => {
    const policy = modelAccess?.()
    if (!policy) return undefined
    const excluded = new Set<number>()
    for (const row of accountManager.getAccounts()) {
      if (!policy.allows(row.route?.routeId ?? row.ref?.id, model ?? ''))
        excluded.add(row.index)
    }
    return excluded.size > 0 ? excluded : undefined
  }
  const dropModel = (key: string | A, model: string, cause: string) => {
    const entries = unavailableModels.get(key)
    const entry = entries?.get(model)
    if (!entries || !entry) return
    log.debug('model-unavailable-memory-drop', {
      account: entry.label,
      model,
      cause,
    })
    entries.delete(model)
    if (entries.size === 0) unavailableModels.delete(key)
  }
  const rememberedIndexes = (model: string | null | undefined): Set<number> => {
    const rows = accountManager.getAccounts()
    const live = new Map(rows.map((row) => [accountKey(row), row]))
    const indexes = new Set<number>()
    for (const [key, entries] of unavailableModels) {
      const row = live.get(key)
      for (const [exactModel, entry] of entries) {
        const cause = !row
          ? 'identity-replaced'
          : modelAvailabilityNow() - entry.recordedAt >=
              MODEL_UNAVAILABLE_TTL_MS
            ? 'expired'
            : row.cachedQuotaUpdatedAt !== undefined &&
                row.cachedQuota?.['gemini-argon'] !== undefined &&
                (!entry.argonPool ||
                  row.cachedQuotaUpdatedAt !== entry.quotaUpdatedAt)
              ? 'argon-pool'
              : row.cachedQuotaUpdatedAt !== undefined &&
                  row.cachedQuotaUpdatedAt !== entry.quotaUpdatedAt
                ? 'quota-reading'
                : tierOf(row) !== entry.tier
                  ? 'tier-changed'
                  : undefined
        if (cause) dropModel(key, exactModel, cause)
        else if (row && exactModel === model) indexes.add(row.index)
      }
    }
    return indexes
  }
  const captureAvailability = (account: A) => ({
    key: accountKey(account),
    quotaUpdatedAt: account.cachedQuotaUpdatedAt,
    tier: tierOf(account),
    argonPool: account.cachedQuota?.['gemini-argon'] !== undefined,
    label: `Account ${account.index + 1}`,
  })
  const rememberUnavailable = (
    snapshot: ReturnType<typeof captureAvailability>,
    model: string,
  ) => {
    const { key, ...entry } = snapshot
    let entries = unavailableModels.get(key)
    if (!entries) {
      entries = new Map()
      unavailableModels.set(key, entries)
    }
    entries.set(model, {
      ...entry,
      recordedAt: modelAvailabilityNow(),
    })
    log.debug('model-unavailable-memory-record', {
      account: entry.label,
      model,
    })
  }
  const shutdown = new AbortController()
  const inFlight = new Set<Promise<unknown>>()
  const advisoryWork = new Set<Promise<void>>()
  let advisoryClosing = false
  let retired = false
  let drainPromise: Promise<void> | undefined
  let disposePromise: Promise<void> | undefined
  let warnedConditionReceipt = false

  const runVaultCondition = (operation: VaultConditionWork): void => {
    void Promise.resolve()
      .then(operation)
      .catch((error: unknown) => {
        if (
          warnedConditionReceipt ||
          !(error instanceof Error) ||
          !('kind' in error) ||
          error.kind !== 'no-receipt'
        )
          return
        warnedConditionReceipt = true
        try {
          log.warn('vault-condition-no-receipt')
        } catch {
          // Diagnostics cannot fail a published reply.
        }
      })
  }

  /** Reports a 401 served to an auxiliary send against its admission. */
  const reportVault401 = (
    admission: RequestSendAdmission | undefined,
    status: number,
  ): void => {
    if (!admission || status !== 401) return
    void Promise.resolve()
      .then(() => admission.report401(status))
      .catch((error: unknown) => {
        log.debug('send-admission-401-report-failed', { error: String(error) })
      })
  }

  const reportRouting = (
    sessionId: string,
    entry: RequestRoutingEntry,
  ): void => {
    if (!onRouting) return
    try {
      onRouting(sessionId, entry)
    } catch (error) {
      log.debug('routing-report-failed', { sessionId, error: String(error) })
    }
  }

  async function* execute(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    options: RequestExecuteOptions,
    selectedCredentials: Set<string>,
    selectedProjectIds: Set<string>,
    deadline: PreResponseDeadline,
    waitPolicy: RequestCompletion,
    waits: RoutingWaits,
  ): AsyncGenerator<Response, Response, ResendableInvalidOutput | undefined> {
    const assertAdmission = async (): Promise<void> => {
      await deadline.wait(() => deps.assertAdmission?.(deadline.signal))
    }
    const redactDiagnostic = (text: string) =>
      redactCredentialText(
        text,
        [...selectedCredentials],
        [...selectedProjectIds],
      )
    const logResponseBody = (
      context: Parameters<typeof debug.logResponseBody>[0],
      response: Response,
      status: number,
    ) =>
      deadline.wait(() =>
        debug.logResponseBody(context, response, status, redactDiagnostic),
      )
    await assertAdmission()
    // Normalize Request/URL inputs to (urlString, init) so the string-based
    // transform pipeline sees the real method/headers/body. Without this,
    // fetch(new Request(...)) would carry its payload on the Request object
    // where our string path can't read it.
    if (typeof input !== 'string') {
      if (input instanceof Request) {
        const req = input
        const headers = new Headers(req.headers)
        if (init?.headers) {
          new Headers(init.headers).forEach((v, k) => {
            headers.set(k, v)
          })
        }
        const bodyBuffer = req.body
          ? await deadline.wait(() => req.clone().arrayBuffer())
          : undefined
        init = {
          method: init?.method ?? req.method,
          headers,
          body:
            init?.body ?? (bodyBuffer ? Buffer.from(bodyBuffer) : undefined),
          signal: init?.signal ?? req.signal,
        }
        input = req.url
      } else {
        input = String((input as URL).href ?? input)
      }
    }

    const retired = retiredModelResponse(input)
    if (retired) return retired

    const kind = options.kind
    let selectedVariant = options.variant
    if (kind === 'title') {
      const routed = routeTitleModel(input)
      // A variant belongs to its catalog model, not the replacement title model.
      if (routed !== input) selectedVariant = undefined
      input = routed
    }

    const selectedModel = extractModelFromUrl(input)

    let variant: PrepareRequestOptions['variant']
    if (selectedVariant !== undefined) {
      const definitions = getPublicModelDefinitions()
      const variants =
        selectedModel && Object.hasOwn(definitions, selectedModel)
          ? definitions[selectedModel]?.variants
          : undefined
      const registered =
        variants && Object.hasOwn(variants, selectedVariant)
          ? variants[selectedVariant]
          : undefined
      if (!registered || registered.disabled === true) {
        return new Response(
          JSON.stringify({
            error: {
              code: 412,
              status: 'FAILED_PRECONDITION',
              message:
                'This Antigravity thinking level is not offered. Choose another thinking level.',
            },
          }),
          { status: 412, headers: { 'Content-Type': 'application/json' } },
        )
      }
      variant = {
        thinkingLevel: registered.thinkingLevel,
        thinkingBudget: registered.thinkingConfig?.thinkingBudget,
      }
    }

    // A host that sends each request through its own raw sender (the GA
    // loopback bridge) supplies it per request; every send of this request,
    // warmups included, then goes through it with the deadline's signal.
    const sender = options.transport ?? defaultTransport
    const transport = (
      url: string,
      sendInit: RequestInit,
      sendOptions: AgyTransportOptions,
      onSenderRejection?: (error: unknown) => void,
    ) =>
      deadline.open(() => {
        waits.resumed()
        const optionsWithSignal = {
          ...sendOptions,
          signal: deadline.signal,
        }
        let pending: Promise<Response>
        try {
          // Keep this observer at the raw sender boundary. Errors from the
          // deadline/wait wrapper above or response processing below are not
          // physical transport failures.
          pending = sender(url, sendInit, optionsWithSignal)
        } catch (error) {
          onSenderRejection?.(error)
          throw markUpstreamFailure(error)
        }
        return pending.catch((error: unknown) => {
          onSenderRejection?.(error)
          throw markUpstreamFailure(error)
        })
      })
    const requestSessionIdentity = options.session ?? readSession(init?.headers)
    // AGY conversation/trajectory/step metadata is kept per session and
    // request kind: a title or compaction request never advances the
    // primary conversation's step counter or shares its trajectory.
    const agyRequestScope = agySessionRegistry.beginRequest(
      agyMetadataIdentity(requestSessionIdentity, kind),
    )
    const agyRequestSession = agyRequestScope.session
    const displayedThinkingScope = JSON.stringify([
      requestSessionIdentity.sessionId,
      agyRequestSession.conversationId,
    ])
    const accountSessionIdentity = requestSessionIdentity.sessionId
      ? {
          id: requestSessionIdentity.sessionId,
          parentId: requestSessionIdentity.parentSessionId,
        }
      : undefined
    const isChildRequest = requestSessionIdentity.parentSessionId !== null
    const observe = async (callback: () => unknown) => {
      try {
        await callback()
      } catch {
        // A host observer does not participate in transport or retry policy.
      }
    }
    let physicalSendCount = 0
    let invalidOutputResend:
      | {
          prepared: PreparedAgyRequest
          admission?: RequestSendAdmission
          sent?: boolean
        }
      | undefined
    // Empty-response retries are budgeted per logical request: a success or
    // an exhausted budget in another request must not refill this one.
    let emptyResponseAttempts = 0

    const suspensionRefusal = () => engineRefusalResponse('account_suspended')
    const hasSuspendedAccount = () =>
      accountManager
        .getAccounts()
        .some(
          (row) =>
            row.accountIneligible &&
            row.accountIneligibleReason === ACCOUNT_SUSPENDED_REASON,
        )
    if (accountManager.getAccountCount() === 0) {
      if (hasSuspendedAccount()) return suspensionRefusal()
      // Surface a real 401 with the Google error envelope instead of a
      // 200 SSE body — OpenCode's HTTP layer treats 200 as success and
      // would otherwise swallow the misconfiguration silently.
      const urlString = typeof input === 'string' ? input : toUrlString(input)
      const modelFromUrl = extractModelFromUrl(urlString) ?? 'unknown'
      return createNoAccountResponse(
        credentials.domain === 'vault'
          ? (credentials.emptyRosterRefusal?.() ?? VAULT_ACCOUNT_REMEDY)
          : `No Antigravity accounts configured. Run \`${authCommand}\`.`,
        modelFromUrl,
      )
    }

    const urlString = toUrlString(input)
    const family = getModelFamilyFromUrl(urlString, debug)
    const model = extractModelFromUrl(urlString)
    const debugLines: string[] = []
    const pushDebug = (line: string) => {
      if (!debug.isDebugEnabled()) return
      debugLines.push(
        redactCredentialText(
          line,
          [...selectedCredentials],
          [...selectedProjectIds],
        ),
      )
    }
    pushDebug(`request=${urlString}`)
    if (requestSessionIdentity.sessionId) {
      pushDebug(
        `[Session] id=${requestSessionIdentity.sessionId}` +
          ` parent=${requestSessionIdentity.parentSessionId ?? 'none'}` +
          ` child=${isChildRequest}`,
      )
    }
    const cachedStats = wire.getLastCacheStats()
    if (cachedStats) {
      const label = cachedStats.hitRate > 0 ? 'HIT' : 'MISS'
      pushDebug(
        `[Cache] ${label} model=${cachedStats.model} read=${cachedStats.read} total=${cachedStats.total} hitRate=${cachedStats.hitRate}%`,
      )
    }

    type FailureContext = {
      response: Response
      streaming: boolean
      debugContext: ReturnType<RequestDebug['startAntigravityDebugRequest']>
      requestedModel?: string
      projectId?: string
      diagnosticCredential: string
      endpoint?: string
      effectiveModel?: string
      sessionId?: string
      toolDebugMissing?: number
      toolDebugSummary?: string
      dumpContext?: ReturnType<RequestDump['dumpRequest']>
    }

    type RetainedMainAttemptFailure =
      | { kind: 'http'; context: FailureContext }
      | { kind: 'transport'; error: Error }

    let retainedMainAttemptFailure: RetainedMainAttemptFailure | null = null
    let lastError: Error | null = null
    let sawSuspension = false
    const retainMainTransportFailure = (error: unknown) => {
      retainedMainAttemptFailure = {
        kind: 'transport',
        error: error instanceof Error ? error : new Error(String(error)),
      }
    }
    const terminalMainAttemptFailure = async (
      fallbackMessage: string,
    ): Promise<Response> => {
      if (sawSuspension) return suspensionRefusal()
      const failure = retainedMainAttemptFailure
      if (failure?.kind === 'http') {
        const context = failure.context
        return wire.transformResponse(
          context.response,
          context.streaming,
          context.debugContext,
          context.requestedModel,
          context.projectId,
          context.endpoint,
          context.effectiveModel,
          context.sessionId,
          context.toolDebugMissing,
          context.toolDebugSummary,
          debugLines,
          context.dumpContext,
          displayedThinkingScope,
          false,
          context.diagnosticCredential,
        )
      }
      log.debug(fallbackMessage, {
        error: redactCredentialText(
          String(
            lastError ?? (failure?.kind === 'transport' ? failure.error : null),
          ),
          [...selectedCredentials],
          [...selectedProjectIds],
        ),
      })
      if (credentials.domain === 'vault' && physicalSendCount === 0) {
        const refusal = vaultAdmissionRefusal(lastError)
        if (refusal) return engineRefusalResponse(refusal)
      }
      return engineRefusalResponse(
        failure?.kind === 'transport' &&
          failure.error instanceof AgyResponseHeaderTimeoutError
          ? 'deadline'
          : 'transport_error',
      )
    }
    const abortSignal = init?.signal ?? undefined
    const routingSleep = async (
      ms: number,
      reason: RequestWaitReason,
      attempt?: number,
    ) => {
      await waits.sleep(
        ms,
        abortSignal,
        credentials.domain === 'vault'
          ? (requestSessionIdentity.sessionId ?? undefined)
          : undefined,
        reason,
        attempt,
      )
      if (credentials.domain === 'local') await assertAdmission()
    }

    const checkAborted = () => {
      deadline.check()
      if (abortSignal?.aborted) {
        throw new EngineRefusalError('cancelled')
      }
    }

    const quietMode = config.quiet_mode
    const toastScope = config.toast_scope
    const verifyRemedy =
      deps.verificationRemedy === 'browser_sign_in'
        ? 'Complete verification in your browser, then sign in again with /login google.'
        : `Run '${authCommand}' and use Verify accounts.`
    const ineligibleRemedy =
      deps.verificationRemedy === 'browser_sign_in'
        ? 'Sign in with an eligible account using /login google.'
        : `Recheck it from ${authCommand} > Verify accounts.`

    const showToast = async (
      message: string,
      variant: 'info' | 'warning' | 'success' | 'error',
    ) => {
      log.debug('toast', {
        message,
        variant,
        isChildSession: isChildRequest,
        toastScope,
      })

      if (quietMode) return
      if (abortSignal?.aborted) return

      if (toastScope === 'root_only' && isChildRequest) {
        log.debug('toast-suppressed-child-session', {
          message,
          variant,
          parentID: requestSessionIdentity.parentSessionId,
        })
        return
      }

      if (variant === 'warning' && message.toLowerCase().includes('rate')) {
        if (!retryState.shouldShowRateLimitToast(message)) {
          return
        }
      }

      try {
        await deadline.wait(() =>
          (options.notify ?? notify)?.(message, variant),
        )
      } catch {
        checkAborted()
        // TUI may not be available
      }
    }

    let accountSwitchCount = 0
    // Google's capacity and server-busy errors describe the model, not the
    // account, so another account rarely helps and each switch repeats the
    // full endpoint retries. One switch is allowed per request; a second
    // exhaustion ends the request.
    let capacityExhaustedSelections = 0
    let unconfirmedRetries = 0
    const maxAccountSwitches = config.max_account_switches ?? 2
    let previousAccountIndex = -1
    let needsCacheWarmup = false
    let localRecaptureUsed = false
    const maxWaitMs = (config.max_rate_limit_wait_seconds ?? 300) * 1000
    let allAccountsBlockedAt: number | undefined
    // Retain the request-local skip even if fresh quota evidence drops the
    // cross-request memory during this request. Neither skip is a penalty.
    const modelUnavailableIndexes = new Set<number>()
    let routingPlacementConsidered = false
    let routedCandidate: RoutingCandidate | undefined
    let continueRouting: RoutingExhaustion | undefined
    let continueSuspension = false
    let continueOnlyLogin = false
    const refusedRoutes = new Map<string, RoutingExhaustion>()
    let routingTitle = false
    let routingWaitMs = 0

    const failedRoutedPick = () =>
      sawSuspension
        ? suspensionRefusal()
        : createNativeGoogleErrorResponse({
            status: 412,
            reason: 'routing_refused',
          })

    const routingWaitRemainingMs = () =>
      Math.min(
        deadline.remainingMs(),
        maxWaitMs > 0 ? Math.max(0, maxWaitMs - routingWaitMs) : Infinity,
      )

    const routingRefusalResponse = (
      refused: RoutingRefusal['refused'],
      retryAfterSeconds = routingRefusalRetryAfterSeconds(refused, Date.now()),
    ) => {
      const { code, routingCode, reason } = refused
      log.warn('routing-refused', {
        code,
        ...(routingCode === undefined ? {} : { routingCode }),
        ...(reason === undefined ? {} : { reason }),
      })
      // An expired sign-in and a refused selection get their own endings, so
      // each host can show the run as needing a sign-in or waiting for an
      // account. Nothing was sent in either case.
      if (code === 'account_selection_final' && routingCode === 'auth_required')
        return engineRefusalResponse('sign_in_required')
      const response = createNativeGoogleErrorResponse({
        status: 412,
        reason: 'routing_refused',
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      })
      return code === 'account_selection_refused'
        ? rememberResponseRefusal(
            response,
            new EngineRefusalError('account_selection_refused'),
          )
        : response
    }

    const waitOnRoutedAccount = async (
      ms: number,
      reason: RequestWaitReason,
      attempt?: number,
    ) => {
      if (
        ms >= deadline.remainingMs() ||
        (maxWaitMs > 0 && routingWaitMs + ms > maxWaitMs)
      )
        return false
      routingWaitMs += ms
      if (ms > 0) await routingSleep(ms, reason, attempt)
      checkAborted()
      return true
    }

    const unconfirmedRefusal = () =>
      engineRefusalResponse('quota_wait_exhausted')

    const retryAfterRoutedBackoff = async (
      identity: RoutingIdentity,
      retryAtMs: number,
      response: Response,
    ): Promise<Response | undefined> => {
      checkAborted()
      routing.report({ ...identity, kind: 'transient_backoff', retryAtMs })
      void response.body?.cancel().catch(() => {})
      if (
        invalidOutputResend ||
        unconfirmedRetries >= MAX_UNCONFIRMED_RATE_LIMIT_RETRIES
      )
        return unconfirmedRefusal()
      unconfirmedRetries++
      if (
        !(await waitOnRoutedAccount(
          Math.max(0, retryAtMs - Date.now()),
          'rate_limited',
          unconfirmedRetries,
        ))
      )
        return unconfirmedRefusal()
    }

    while (true) {
      if (invalidOutputResend?.sent)
        return terminalMainAttemptFailure('Invalid-output resend ended')
      await assertAdmission()
      checkAborted()
      const choice = routedCandidate
      routedCandidate = undefined
      const exhausted = continueRouting
      const continuingSuspension = continueSuspension
      // Report the refused credential even when the turn cannot switch again.
      const reportOnlySuspension =
        continuingSuspension && accountSwitchCount > maxAccountSwitches
      const onlyLoginContinuation = continueOnlyLogin
      continueRouting = undefined
      continueSuspension = false
      continueOnlyLogin = false
      if (exhausted) refusedRoutes.set(routingIdentityKey(exhausted), exhausted)
      const accountCount = accountManager.getAccountCount()
      if (accountCount === 0 && !onlyLoginContinuation) {
        if (sawSuspension || hasSuspendedAccount()) return suspensionRefusal()
        if (choice) return failedRoutedPick()
        // Mirror the no-account short-circuit inside the retry loop so callers
        // that race with account removal still get a proper 401 instead of a
        // hang or a synthetic 200.
        return createNoAccountResponse(
          `No Antigravity accounts available. Run \`${authCommand}\`.`,
          model ?? 'unknown',
        )
      }

      const softQuotaCacheTtlMs = computeSoftQuotaCacheTtlMs(
        config.soft_quota_cache_ttl_minutes,
        config.quota_refresh_interval_minutes,
      )

      // Per-account model lists (`account_models`): an account whose list
      // forbids this model is out of this selection pass before anything
      // else looks at it. It is not a rate limit or cooldown, so nothing is
      // marked and no wait estimate counts it as coming back.
      const allowlistExcluded = modelAccessExcluded(model)
      if (allowlistExcluded && !exhausted && !choice) {
        const serviceable = accountManager
          .getAccounts()
          .filter(
            (entry) =>
              entry.enabled !== false &&
              !entry.accountIneligible &&
              !entry.verificationRequired,
          )
        if (
          serviceable.length > 0 &&
          serviceable.every((entry) => allowlistExcluded.has(entry.index))
        ) {
          // Account details stay out of this log line and the refusal.
          pushDebug(
            `model-access: all ${serviceable.length} serviceable account(s) excluded`,
          )
          log.warn('model-access-all-excluded', {
            family,
            model,
            accounts: serviceable.length,
          })
          return engineRefusalResponse('model_not_allowed')
        }
      }
      const permittedAccounts = allowlistExcluded
        ? accountManager
            .getAccounts()
            .filter((entry) => !allowlistExcluded.has(entry.index))
        : accountManager.getAccounts()

      const modelUnavailableForPass = () =>
        new Set([...modelUnavailableIndexes, ...rememberedIndexes(model)])
      let routingUnavailableIndexes: Set<number> | undefined
      const vaultCredentials =
        credentials.domain === 'vault' ? credentials : undefined
      const routingPresent =
        vaultCredentials !== undefined && routing.hasAccessor()
      routingTitle ||=
        routingPresent && isTitleRoutingRequest(kind, init?.headers)

      let account: A | null = null
      if (
        routingPresent &&
        accountSessionIdentity &&
        vaultCredentials?.routingCandidate
      ) {
        const candidateFor = vaultCredentials.routingCandidate
        const row = choice
          ? accountManager.getAccounts().find((entry) => {
              const current = candidateFor(entry)
              return (
                current.credentialId === choice.credentialId &&
                current.accountId === choice.accountId
              )
            })
          : !routingPlacementConsidered
            ? accountManager.getRoutedAccountForFamily(
                family,
                accountSessionIdentity,
              )
            : null
        if (row && !allowlistExcluded?.has(row.index)) {
          routingUnavailableIndexes = modelUnavailableForPass()
          if (!routingUnavailableIndexes.has(row.index))
            account = accountManager.useRoutedAccount(
              row,
              family,
              model ?? undefined,
              accountSessionIdentity,
              !routingTitle,
            )
        }
      }
      const routedPlacement = account !== null
      if (choice && !routedPlacement) return failedRoutedPick()

      // Operator killswitch: an account whose cached remaining quota for
      // this model's quota group is below the configured floor is not
      // eligible. Missing or stale quota counts as eligible, so a cold
      // start cannot block every account. Only the accounts the model lists
      // permit are evaluated, so all permitted accounts below their floor
      // end in the operator refusal.
      const operatorKillswitch = operatorSettings?.get().killswitch
      const floorKeying = operatorSettings?.floorKeying?.()
      const eligibleIndexes =
        !routedPlacement && operatorKillswitch?.enabled
          ? new Set(
              permittedAccounts
                .filter((entry) => {
                  const decision = evaluateKillswitchForAccount(
                    entry,
                    family,
                    {
                      killswitch: operatorKillswitch,
                    },
                    {
                      now: Date.now(),
                      model,
                      ...(floorKeying ? { floorKeying } : {}),
                    },
                  )
                  return decision.allowed
                })
                .map((entry) => entry.index),
            )
          : null

      if (
        !exhausted &&
        eligibleIndexes !== null &&
        eligibleIndexes.size === 0 &&
        permittedAccounts.length > 0
      ) {
        try {
          throwIfAllKilled({
            family,
            model: model ?? 'unknown',
            accounts: permittedAccounts,
            settings: {
              killswitch: operatorKillswitch ?? {
                enabled: false,
                minimum_remaining_percent: 0,
              },
            },
            quotaModel: model,
            ...(floorKeying ? { floorKeying } : {}),
          })
        } catch (error) {
          if (error instanceof AntigravityKillswitchError) {
            log.warn('killswitch-all-excluded', {
              family,
              model,
              threshold: error.thresholdPercent,
              summaries: error.summaries,
            })
            return createNativeGoogleErrorResponse({
              status: 412,
              reason: 'operator_policy',
            })
          }
          throw error
        }
      }

      // The eligibility mask above is computed once for this selection
      // pass and applies to the account selection below. Selection does not re-evaluate quota, so a killed
      // current account falls through to the next eligible account.
      const killedIndexes =
        eligibleIndexes === null
          ? undefined
          : new Set(
              accountManager
                .getAccounts()
                .map((entry) => entry.index)
                .filter((index) => !eligibleIndexes.has(index)),
            )

      const unavailableIndexes =
        routingUnavailableIndexes ?? modelUnavailableForPass()
      if (!exhausted && !routedPlacement && unavailableIndexes.size > 0) {
        const candidates = accountManager
          .getAccounts()
          .filter(
            (entry) =>
              entry.enabled !== false &&
              !entry.accountIneligible &&
              !entry.verificationRequired &&
              !allowlistExcluded?.has(entry.index) &&
              (eligibleIndexes === null || eligibleIndexes.has(entry.index)),
          )
        if (
          candidates.length > 0 &&
          candidates.every((entry) => unavailableIndexes.has(entry.index))
        ) {
          // Every account that could serve this request lacks the model.
          // Waiting or retrying cannot change that, so end with a
          // non-retryable local refusal instead of the last upstream 404.
          pushDebug(
            `model-unavailable: all ${candidates.length} eligible account(s) skipped`,
          )
          log.warn('model-unavailable-all-accounts', {
            family,
            model,
            accounts: candidates.length,
          })
          return engineRefusalResponse('model_not_found')
        }
      }

      const excludedIndexes =
        unavailableIndexes.size === 0 && !allowlistExcluded
          ? killedIndexes
          : new Set([
              ...(killedIndexes ?? []),
              ...unavailableIndexes,
              ...(allowlistExcluded ?? []),
            ])

      const firstPlacement =
        routingPresent &&
        !routedPlacement &&
        !routingPlacementConsidered &&
        accountSessionIdentity &&
        !accountManager.getCurrentAccountForFamily(
          family,
          accountSessionIdentity,
        )
      const isHardEligible = (row: A) =>
        row.enabled !== false &&
        !row.accountIneligible &&
        !row.verificationRequired &&
        !allowlistExcluded?.has(row.index) &&
        !unavailableIndexes.has(row.index)
      const isRoutingCandidate = (row: A) =>
        isHardEligible(row) &&
        !killedIndexes?.has(row.index) &&
        !accountManager.isAccountOverSoftQuota(
          row,
          family,
          config.soft_quota_threshold_percent,
          softQuotaCacheTtlMs,
          model,
          excludedIndexes,
        )

      const selectLocally = () =>
        accountManager.getCurrentOrNextForFamily(
          family,
          model,
          config.account_selection_strategy,
          config.pid_offset_enabled,
          config.soft_quota_threshold_percent,
          softQuotaCacheTtlMs,
          accountSessionIdentity,
          excludedIndexes,
          !routingTitle,
        )

      // A first placement that routing will place waits for routing's pick, so
      // it reserves nothing locally before asking; see the pick after the ask.
      const placesFirst =
        !exhausted &&
        !!firstPlacement &&
        routingPresent &&
        !!accountSessionIdentity &&
        !!vaultCredentials?.routingCandidate &&
        !!model
      // Reserve a local first choice before asking, but don't replace a routed
      // session pin with a provisional choice during continuation.
      if (!exhausted && !placesFirst) account ??= selectLocally()
      if (account) routingPlacementConsidered = true
      if (
        (firstPlacement || exhausted) &&
        routingPresent &&
        accountSessionIdentity &&
        vaultCredentials?.routingCandidate &&
        model
      ) {
        const roster = accountManager.getAccounts()
        const currentKey = exhausted && routingIdentityKey(exhausted)
        const holdCandidate =
          exhausted?.limitWindow !== 'signed_out' && currentKey
        const candidates = roster.flatMap((row) => {
          if (reportOnlySuspension) return []
          const eligible = isRoutingCandidate(row)
          if (!eligible && (!holdCandidate || !isHardEligible(row))) return []
          const candidate = { ...vaultCredentials.routingCandidate!(row) }
          const key = routingIdentityKey(candidate)
          // A quota hold may keep the refused credential even when local quota
          // policy excludes it. It is not a replacement pick.
          if (key === holdCandidate && isHardEligible(row)) return [candidate]
          const refusal = refusedRoutes.get(key)
          if (
            refusal &&
            (refusal.limitWindow === 'signed_out' ||
              (refusal.resetsAtMs ?? Infinity) > Date.now())
          )
            return []
          return eligible ? [candidate] : []
        })
        if (candidates.length > 0 || exhausted) {
          routingPlacementConsidered = true
          const canHold =
            !!holdCandidate &&
            candidates.some(
              (candidate) => routingIdentityKey(candidate) === holdCandidate,
            )
          let capacityWaitMs: number | undefined
          // Once routing has said it cannot select an account yet, this turn
          // may only send on routing's own pick. If the wait then ends without
          // one, including at the pre-response deadline, the turn ends as
          // waiting for an account.
          let selectionWaited = false
          const accountWait = () => engineRefusalResponse('account_wait')
          const refusalBeforeAsk = waitPolicy.refusal
          const ask = () => {
            capacityWaitMs = undefined
            return deadline.wait(() => {
              const input = {
                sessionId: accountSessionIdentity.id,
                provider: 'antigravity' as const,
                modelId: model,
                candidates,
                deadlineMs: Math.min(
                  ROUTING_ASK_DEADLINE_MS,
                  deadline.remainingMs(),
                ),
                refusals: true as const,
              }
              if (exhausted)
                return routing.ask({
                  ...input,
                  mode: 'continue',
                  requestId: randomUUID(),
                  exhausted,
                  holdWaitMaxS: canHold
                    ? Math.floor(routingWaitRemainingMs() / 1000)
                    : 0,
                })
              // Each routing call has its own deadline. The pre-response
              // deadline also stops the wait before another call can start.
              return routing.askUntilCapacity(
                placesFirst ? { ...input, waitsForSelection: true } : input,
                {
                  signal: deadline.signal,
                  waitForCapacity(ms, reason) {
                    if (reason === 'capacity') capacityWaitMs = ms
                    if (reason !== 'selection')
                      return sleep(ms, deadline.signal, true)
                    selectionWaited = true
                    waitPolicy.refusal = accountWait
                    return routingSleep(ms, 'account_free')
                  },
                },
              )
            })
          }
          const answer = await ask()
          checkAborted()
          if (
            continuingSuspension &&
            (candidates.length === 0 || (answer && 'refused' in answer))
          )
            return suspensionRefusal()
          if (answer && 'refused' in answer) {
            const { code, routingCode } = answer.refused
            // Other refusals keep the provisional local pin a first
            // placement has always had; an account wait leaves none, so the
            // next turn asks routing again.
            if (
              placesFirst &&
              code !== 'account_selection_refused' &&
              !(
                code === 'account_selection_final' &&
                routingCode === 'auth_required'
              )
            )
              selectLocally()
            return routingRefusalResponse(answer.refused)
          }
          if (!answer && selectionWaited) {
            log.warn('routing-selection-wait-ended')
            return accountWait()
          }
          waitPolicy.refusal = refusalBeforeAsk
          // Defence in depth: a missing recheck cannot lift a known capacity refusal.
          if (!answer && capacityWaitMs !== undefined) {
            if (placesFirst) selectLocally()
            return routingRefusalResponse(
              { code: 'concurrency_full' },
              BigInt(Math.ceil(capacityWaitMs / 1000)),
            )
          }
          if (!answer && onlyLoginContinuation && candidates.length === 0)
            return failedRoutedPick()
          if (exhausted && answer?.hold) {
            if (
              !canHold ||
              routingIdentityKey(answer.candidate) !== holdCandidate
            )
              return failedRoutedPick()
            const delay = answer.hold.retry_after_ms
            if (!(await waitOnRoutedAccount(delay, 'account_limit')))
              return createNativeGoogleErrorResponse({
                status: 412,
                reason: 'pool_unavailable',
                resetAfterMs: delay,
              })
          } else if (
            answer &&
            exhausted &&
            routingIdentityKey(answer.candidate) === holdCandidate
          ) {
            return failedRoutedPick()
          }
          const currentRoster = accountManager.getAccounts()
          if (
            answer ||
            exhausted ||
            currentRoster.length !== roster.length ||
            currentRoster.some((row, index) => row !== roster[index])
          ) {
            // A matched pick is revalidated before it can send. An absent
            // answer can still fall back to ordinary local selection.
            routedCandidate = answer?.candidate
            continue
          }
        }
      }
      if (reportOnlySuspension) return suspensionRefusal()
      // A first placement picks locally only now, after routing gave no answer
      // without a selection wait, so an account wait leaves the session
      // without a pin and its next turn asks routing again.
      if (placesFirst) {
        account ??= selectLocally()
        if (account) routingPlacementConsidered = true
      }
      if (exhausted) account ??= selectLocally()

      // The selected account must be inside the eligibility mask and
      // permitted by its model list.
      if (account && allowlistExcluded?.has(account.index)) {
        pushDebug(`model-access-excluded idx=${account.index}`)
        account = null
      }
      if (
        account &&
        eligibleIndexes !== null &&
        !eligibleIndexes.has(account.index)
      ) {
        pushDebug(
          `killswitch-excluded idx=${account.index} (precomputed eligible set)`,
        )
        account = null
      }

      if (!account) {
        // Rate-limit and soft-quota waits belong to the same blocked period.
        // Selection of an eligible account below starts a fresh budget.
        allAccountsBlockedAt ??= Date.now()
        const blockedSince = allAccountsBlockedAt
        const remainingWaitMs = () =>
          maxWaitMs > 0
            ? Math.max(0, maxWaitMs - (Date.now() - blockedSince))
            : Number.POSITIVE_INFINITY
        // At an equal deadline, retain the classified blocked-pool refusal.
        // This priority never changes either clock or replenishes the request.
        const quotaWins = remainingWaitMs() <= deadline.remainingMs()

        const eligibleCandidates = accountManager
          .getAccounts()
          .filter(
            (entry) =>
              entry.enabled !== false &&
              !entry.accountIneligible &&
              !entry.verificationRequired &&
              !excludedIndexes?.has(entry.index),
          )
        const eligibleCandidateIndexes = new Set(
          eligibleCandidates.map((entry) => entry.index),
        )

        if (eligibleCandidateIndexes.size === 0) {
          if (sawSuspension || hasSuspendedAccount()) return suspensionRefusal()
          if (
            deps.reauthorize &&
            accountManager
              .getAccounts()
              .every((row) => row.accountIneligible || row.verificationRequired)
          )
            throw deps.reauthorize()
          waitPolicy.refusal = () =>
            createNativeGoogleErrorResponse({
              status: 412,
              reason: 'pool_unavailable',
            })
          return waitPolicy.refusal()
        }

        const threshold = config.soft_quota_threshold_percent
        const combinedDelayMs =
          accountManager.getMinSelectableWaitTimeForFamily(
            family,
            threshold,
            softQuotaCacheTtlMs,
            model,
            eligibleCandidateIndexes,
          )
        const waitMs =
          combinedDelayMs !== null && combinedDelayMs > 0
            ? combinedDelayMs
            : 60_000

        const allOverSoftQuota = accountManager.areAllAccountsOverSoftQuota(
          family,
          threshold,
          softQuotaCacheTtlMs,
          model,
          eligibleCandidateIndexes,
        )

        // Emit a reset estimate only when no eligible account has an active
        // cooldown and every applicable soft-quota reset is known. Otherwise,
        // omit resetAfterMs rather than presenting a cooldown as a quota reset.
        const hasActiveCooldown = eligibleCandidates.some((acc) =>
          accountManager.isAccountCoolingDown(acc),
        )
        const applySoftQuota = eligibleCandidates.length > 1 && threshold < 100
        const hasUnknownSoftReset =
          applySoftQuota &&
          eligibleCandidates.some((acc) => {
            if (
              !accountManager.isAccountOverSoftQuota(
                acc,
                family,
                threshold,
                softQuotaCacheTtlMs,
                model,
                excludedIndexes,
              )
            ) {
              return false
            }
            if (!model && family !== 'claude') return true
            const quotaGroup = resolveQuotaGroup(family, model, acc.cachedQuota)
            const groupData = currentSoftQuotaReading(
              acc.cachedQuota?.[quotaGroup],
              Date.now(),
            )
            if (!groupData?.resetTime) return true
            const ts = Date.parse(groupData.resetTime)
            return !Number.isFinite(ts) || ts <= Date.now()
          })

        const resetDeadline =
          !hasActiveCooldown &&
          !hasUnknownSoftReset &&
          combinedDelayMs !== null &&
          combinedDelayMs > 0
            ? Date.now() + combinedDelayMs
            : undefined

        const remainingResetAfterMs = () =>
          resetDeadline ? Math.max(0, resetDeadline - Date.now()) : undefined

        if (allOverSoftQuota) {
          waitPolicy.refusal = quotaWins
            ? () =>
                createNativeGoogleErrorResponse({
                  status: 412,
                  reason: 'soft_quota',
                  resetAfterMs: remainingResetAfterMs(),
                })
            : undefined

          if (
            combinedDelayMs === null ||
            remainingWaitMs() <= 0 ||
            (maxWaitMs > 0 && waitMs > maxWaitMs)
          ) {
            const resetAfterMs = remainingResetAfterMs()
            const waitTimeFormatted =
              resetAfterMs !== undefined && resetAfterMs > 0
                ? formatWaitTime(resetAfterMs)
                : 'unknown'
            await showToast(
              `All accounts over ${threshold}% quota threshold. Resets in ${waitTimeFormatted}.`,
              'error',
            )
            return createNativeGoogleErrorResponse({
              status: 412,
              reason: 'soft_quota',
              resetAfterMs: remainingResetAfterMs(),
            })
          }

          pushDebug(
            `all-over-soft-quota family=${family} accounts=${accountCount} waitMs=${waitMs}`,
          )

          if (!retryState.softQuotaToastShown()) {
            await showToast(REQUEST_NOTICES.waiting(waitMs), 'warning')
            retryState.markSoftQuotaToastShown()
          }

          await routingSleep(
            Math.min(waitMs, remainingWaitMs()),
            'account_free',
          )
          continue
        }

        waitPolicy.refusal = quotaWins
          ? () =>
              createNativeGoogleErrorResponse({
                status: 412,
                reason: 'pool_unavailable',
                resetAfterMs: remainingResetAfterMs(),
              })
          : undefined

        pushDebug(
          `all-rate-limited family=${family} accounts=${accountCount} waitMs=${waitMs}`,
        )
        if (debug.isDebugEnabled()) {
          debug.logAccountContext('All accounts rate-limited', {
            index: -1,
            family,
            totalAccounts: accountCount,
          })
          debug.logRateLimitSnapshot(
            family,
            accountManager.getAccountsSnapshot(),
          )
        }

        if (remainingWaitMs() <= 0 || (maxWaitMs > 0 && waitMs > maxWaitMs)) {
          const waitTimeFormatted = formatWaitTime(waitMs)
          await showToast(
            `Rate limited for ${waitTimeFormatted}. Try again later or add another account.`,
            'error',
          )
          return createNativeGoogleErrorResponse({
            status: 412,
            reason: 'pool_unavailable',
            // Fallback sleep duration gets NO reset metadata.
            resetAfterMs: remainingResetAfterMs(),
          })
        }

        if (!retryState.rateLimitToastShown()) {
          await showToast(REQUEST_NOTICES.waiting(waitMs), 'warning')
          retryState.markRateLimitToastShown()
        }

        await routingSleep(Math.min(waitMs, remainingWaitMs()), 'account_free')
        continue
      }

      // An eligible account ends the contiguous all-accounts-blocked period.
      allAccountsBlockedAt = undefined
      waitPolicy.refusal = undefined
      retryState.resetAllAccountsBlockedToasts()

      pushDebug(
        `selected idx=${account.index} email=${account.email ?? ''} family=${family} accounts=${accountCount} strategy=${config.account_selection_strategy}`,
      )

      if (previousAccountIndex >= 0 && previousAccountIndex !== account.index) {
        needsCacheWarmup = config.cache_warmup_on_switch
        pushDebug(
          `account-switch: ${previousAccountIndex} → ${account.index}, warmup=${needsCacheWarmup}`,
        )
      }
      previousAccountIndex = account.index
      if (!routingTitle)
        accountManager.recordSessionUsage(account.index, accountSessionIdentity)
      if (debug.isDebugEnabled()) {
        debug.logAccountContext('Selected', {
          index: account.index,
          email: account.email,
          family,
          totalAccounts: accountCount,
          rateLimitState: account.rateLimitResetTimes,
        })
      }

      if (
        accountCount > 1 &&
        accountManager.shouldShowAccountToast(account.index)
      ) {
        const enabledAccounts = accountManager.getEnabledAccounts()
        const enabledPosition =
          enabledAccounts.findIndex((a) => a.index === account.index) + 1
        await showToast(
          `Using account ${enabledPosition} of ${accountCount}.`,
          'info',
        )
        accountManager.markToastShown(account.index)
      }

      if (credentials.domain === 'local') await assertAdmission()
      accountManager.requestSaveToDisk()

      // Local credentials only: refresh the row's stored token when it has
      // expired, resolve its project and write both back to the pool; that
      // token and project serve the sends of this selection. The vault
      // domain skips this entirely: it has no stored token, no refresh and
      // no project cache, and takes a fresh admission for every physical
      // send below.
      let localGrant: {
        accessToken: string
        projectId: string
        /** The captured grant's check, run before every physical send. */
        captured: CapturedLocalGrant
      } | null = null
      const prepareLocalGrant = async (
        auth: OAuthAuthDetails,
        captured: CapturedLocalGrant,
        persistProject = true,
      ): Promise<NonNullable<typeof localGrant>> => {
        if (credentials.domain !== 'local' || !auth.access)
          throw new Error('Local credentials were not resolved')
        await assertAdmission()
        // Project resolution can use this bearer before the main model send.
        if (auth.access) selectedCredentials.add(auth.access)
        const packedProject = parseRefreshParts(auth.refresh)
        for (const projectId of [
          packedProject.projectId,
          packedProject.managedProjectId,
        ]) {
          if (projectId) selectedProjectIds.add(projectId)
        }
        const context = await deadline
          .wait(() => credentials.ensureProject(auth, assertAdmission))
          .catch((error: unknown) => {
            throw redactCredentialError(
              error,
              [...selectedCredentials],
              [...selectedProjectIds],
            )
          })
        if (context.effectiveProjectId)
          selectedProjectIds.add(context.effectiveProjectId)
        await assertAdmission()
        // A project cache may carry an older bearer. Only the token fixed
        // before this await belongs to the newly prepared request.
        const projectAuth: OAuthAuthDetails = {
          ...context.auth,
          access: auth.access,
          expires: auth.expires,
        }
        if (persistProject && projectAuth.refresh !== auth.refresh) {
          credentials.updateFromAuth(account, projectAuth)
          try {
            await deadline.wait(() => credentials.saveToDisk())
          } catch (error) {
            checkAborted()
            log.error('Failed to persist project context', {
              error: String(error),
            })
          }
        }
        return {
          accessToken: auth.access,
          projectId: context.effectiveProjectId,
          captured,
        }
      }
      if (credentials.domain === 'local') {
        let authRecord = credentials.toAuthDetails(account)
        // The grant is captured synchronously the moment its token is fixed
        // (the stored token, or the refresh's successor), before any later
        // await such as the save or project resolution. Its check therefore
        // judges every send against the row this token was resolved for,
        // even if the account object changes during those waits.
        const captureFor = (
          auth: OAuthAuthDetails,
        ): CapturedLocalGrant | undefined =>
          auth.access
            ? credentials.captureGrant({ account, accessToken: auth.access })
            : undefined
        let grantCheck = accessTokenExpired(authRecord)
          ? undefined
          : captureFor(authRecord)

        if (accessTokenExpired(authRecord)) {
          try {
            await assertAdmission()
            const refreshed = await deadline.wait(() =>
              credentials.refresh(account, assertAdmission),
            )
            await assertAdmission()
            if (!refreshed) {
              const { failures, shouldCooldown, cooldownMs } =
                retryState.trackAccountFailure(account.index)
              trackers.health.recordFailure(account.index)
              lastError = new Error('Antigravity token refresh failed')
              // A refresh that yields no credential is an authentication
              // failure. With no other account to try, answer the native 401
              // the missing-token check below gives, rather than retrying
              // until the cooldown turns it into a pool-unavailable 412.
              if (accountCount <= 1) {
                return engineRefusalResponse('account_reauthorize')
              }
              if (shouldCooldown) {
                accountManager.markAccountCoolingDown(
                  account,
                  cooldownMs,
                  'auth-failure',
                )
                accountManager.markRateLimited(
                  account,
                  cooldownMs,
                  family,
                  model,
                )
                pushDebug(
                  `token-refresh-failed: cooldown ${cooldownMs}ms after ${failures} failures`,
                )
              }
              continue
            }
            retryState.resetAccountFailureState(account.index)
            credentials.updateFromAuth(account, refreshed)
            authRecord = refreshed
            grantCheck = captureFor(authRecord)
            try {
              await deadline.wait(() => credentials.saveToDisk())
            } catch (error) {
              checkAborted()
              log.error('Failed to persist refreshed auth', {
                error: String(error),
              })
            }
          } catch (error) {
            checkAborted()
            if (error instanceof EngineRefusalError) throw error
            await assertAdmission()
            if (deps.reauthorize) throw deps.reauthorize()
            if (credentials.isInvalidGrant(error)) {
              const removed = credentials.removeAccount(account)
              if (removed) {
                log.warn(
                  `Removed revoked account from pool - reauthenticate via \`${authCommand}\``,
                )
                try {
                  await deadline.wait(() => credentials.saveToDiskReplace())
                } catch (persistError) {
                  checkAborted()
                  log.error('Failed to persist revoked account removal', {
                    error: String(persistError),
                  })
                }
              }

              if (accountManager.getAccountCount() === 0) {
                await assertAdmission()
                try {
                  await deadline.wait(() => credentials.clearStoredAuth())
                } catch (storeError) {
                  checkAborted()
                  log.error(
                    'Failed to clear stored Antigravity OAuth credentials',
                    {
                      error: String(storeError),
                    },
                  )
                }

                return createNoAccountResponse(
                  `All Antigravity accounts have invalid refresh tokens. Run \`${authCommand}\` and reauthenticate.`,
                  model ?? 'unknown',
                )
              }

              lastError =
                error instanceof Error ? error : new Error(String(error))
              continue
            }

            const { failures, shouldCooldown, cooldownMs } =
              retryState.trackAccountFailure(account.index)
            trackers.health.recordFailure(account.index)
            lastError =
              error instanceof Error ? error : new Error(String(error))
            if (shouldCooldown) {
              accountManager.markAccountCoolingDown(
                account,
                cooldownMs,
                'auth-failure',
              )
              accountManager.markRateLimited(account, cooldownMs, family, model)
              pushDebug(
                `token-refresh-error: cooldown ${cooldownMs}ms after ${failures} failures`,
              )
            }
            continue
          }
        }

        const accessToken = authRecord.access
        // Require the account-identity check captured with this access token
        // before dispatch.
        if (!accessToken || grantCheck === undefined) {
          lastError = new Error('Missing access token')
          if (accountCount <= 1) {
            return engineRefusalResponse('account_reauthorize')
          }
          continue
        }

        try {
          localGrant = await prepareLocalGrant(authRecord, grantCheck)
          retryState.resetAccountFailureState(account.index)
        } catch (error) {
          checkAborted()
          if (error instanceof EngineRefusalError) throw error
          await assertAdmission()
          if (deps.reauthorize) throw error
          const { failures, shouldCooldown, cooldownMs } =
            retryState.trackAccountFailure(account.index)
          trackers.health.recordFailure(account.index)
          lastError = error instanceof Error ? error : new Error(String(error))
          if (shouldCooldown) {
            accountManager.markAccountCoolingDown(
              account,
              cooldownMs,
              'project-error',
            )
            accountManager.markRateLimited(account, cooldownMs, family, model)
            pushDebug(
              `project-context-error: cooldown ${cooldownMs}ms after ${failures} failures`,
            )
          }
          continue
        }
      }
      const selected = account
      const expectedRoutedCredential = routedPlacement
        ? (choice ?? vaultCredentials?.routingCandidate?.(selected))
        : undefined

      const sendPhysical = async (
        url: string,
        sendInit: RequestInit,
        admission: RequestSendAdmission | undefined,
        sendModel: string,
        requestKind: BillingRequestKind,
        onMainTransportFailure?: (error: unknown) => void,
      ): Promise<Response> => {
        if (credentials.domain === 'local') await assertAdmission()
        const source =
          credentials.domain === 'local'
            ? 'local'
            : routing.hasVaultHost()
              ? 'hosted'
              : 'vault'
        const message = `request-send source=${source} model=${sendModel} account=Account ${account.index + 1}`
        if (source === 'local') log.info(message)
        else (log.hostInfo ?? log.info)(message)
        const attempt = ++physicalSendCount
        const sessionId = requestSessionIdentity.sessionId
        const billing =
          admission && sessionId && routing.hasAccessor()
            ? new VaultBillingAttempt(
                routing.report,
                sessionId,
                admission,
                requestKind,
                sendModel,
                attempt,
                abortSignal,
              )
            : undefined
        try {
          const response = await transport(
            url,
            sendInit,
            {
              signal: abortSignal,
              onDebug: pushDebug,
            },
            onMainTransportFailure,
          )
          if (credentials.domain === 'local') {
            try {
              await assertAdmission()
            } catch (error) {
              void response.body?.cancel().catch(() => {})
              throw error
            }
          }
          return billing?.observe(response) ?? response
        } catch (error) {
          billing?.end(false)
          throw error
        }
      }

      // Credentials for one auxiliary physical send (thinking warmup or cache
      // probe) built from a prepared request. Local: the selection's grant
      // must still be the row's current credential. Vault: a fresh admission
      // for this send alone; its token replaces the prepared one, and its
      // project must be the prepared request's, otherwise the send is
      // skipped rather than sent under a project from another receipt.
      const credentialForAuxiliarySend = async (
        sendInit: RequestInit,
        preparedProjectId: string,
      ): Promise<{ init: RequestInit; admission?: RequestSendAdmission }> => {
        await assertAdmission()
        if (credentials.domain === 'vault') {
          const admission = await deadline.wait(() =>
            credentials.admit({
              account: selected,
              signal: abortSignal,
            }),
          )
          selectedCredentials.add(admission.accessToken)
          if (admission.projectId !== preparedProjectId) {
            throw new Error(
              'The vault served another project for this send; skipping it',
            )
          }
          const headers = new Headers(sendInit.headers)
          headers.set('Authorization', `Bearer ${admission.accessToken}`)
          return { init: { ...sendInit, headers }, admission }
        }
        if (!localGrant) {
          throw new Error(
            'Local credentials were not resolved for the selected account',
          )
        }
        await deadline.wait(() => localGrant!.captured.check())
        await assertAdmission()
        return { init: sendInit }
      }

      const runThinkingWarmup = async (
        prepared: PreparedAgyRequest,
        projectId: string,
      ): Promise<void> => {
        if (!config.thinking_warmup) return
        if (!prepared.needsSignedThinkingWarmup || !prepared.sessionId) return
        if (!warmupState.trackAttempt(prepared.sessionId)) return

        const warmupBody = wire.buildThinkingWarmupBody(
          typeof prepared.init.body === 'string'
            ? prepared.init.body
            : undefined,
          isClaudeThinkingModel(prepared.effectiveModel ?? ''),
        )
        if (!warmupBody) return

        const warmupUrl = toWarmupStreamUrl(prepared.request)
        const warmupHeaders = new Headers(prepared.init.headers ?? {})
        warmupHeaders.set('accept', 'text/event-stream')

        const warmupInit: RequestInit = {
          ...prepared.init,
          method: prepared.init.method ?? 'POST',
          headers: warmupHeaders,
          body: warmupBody,
        }

        const warmupDebugContext = debug.startAntigravityDebugRequest({
          originalUrl: warmupUrl,
          resolvedUrl: warmupUrl,
          method: warmupInit.method,
          headers: warmupHeaders,
          body: warmupBody,
          streaming: true,
          projectId,
        })

        // Only a warmup that never reached the sender gets its attempt back.
        let warmupDispatched = false
        try {
          pushDebug('thinking-warmup: start')
          const warmupSend = await credentialForAuxiliarySend(
            warmupInit,
            projectId,
          )
          warmupDispatched = true
          const warmupResponse = await sendPhysical(
            warmupUrl,
            warmupSend.init,
            warmupSend.admission,
            prepared.effectiveModel ?? model ?? 'unknown',
            'prime',
          )
          reportVault401(warmupSend.admission, warmupResponse.status)
          const transformed = await deadline.wait(() =>
            wire.transformResponse(
              warmupResponse,
              true,
              warmupDebugContext,
              prepared.requestedModel,
              projectId,
              warmupUrl,
              prepared.effectiveModel,
              prepared.sessionId,
              undefined,
              undefined,
              undefined,
              undefined,
              agyRequestSession.conversationId,
              true,
              warmupSend.admission?.accessToken ?? localGrant?.accessToken,
            ),
          )
          await deadline.wait(() => transformed.text())
          warmupState.markSuccess(prepared.sessionId)
          pushDebug('thinking-warmup: done')
        } catch (error) {
          if (!warmupDispatched) warmupState.refundAttempt(prepared.sessionId)
          if (error instanceof PreResponseTimeoutError) throw error
          checkAborted()
          if (isLocalGrantError(error)) throw error
          pushDebug(
            `thinking-warmup: failed ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }

      const runCacheWarmupProbe = async (
        prepared: PreparedAgyRequest,
      ): Promise<void> => {
        if (!needsCacheWarmup) return
        needsCacheWarmup = false

        const bodyStr =
          typeof prepared.init.body === 'string'
            ? prepared.init.body
            : undefined
        if (!bodyStr) return

        try {
          pushDebug('cache-warmup-probe: start')

          const probeSend = await credentialForAuxiliarySend(
            { ...prepared.init, method: 'POST', body: bodyStr },
            prepared.projectId ?? '',
          )
          const probeResponse = await sendPhysical(
            toUrlString(prepared.request),
            probeSend.init,
            probeSend.admission,
            prepared.effectiveModel ?? model ?? 'unknown',
            'keep_warm',
          )
          reportVault401(probeSend.admission, probeResponse.status)

          const status = probeResponse.status
          let errorSnippet = ''
          if (probeResponse.body) {
            const reader = probeResponse.body.getReader()
            try {
              const first = await deadline.wait(() => reader.read())
              if (status >= 400 && first.value)
                errorSnippet = new TextDecoder()
                  .decode(first.value)
                  .slice(0, 200)
            } finally {
              await reader.cancel().catch(() => {})
              reader.releaseLock()
            }
          }

          if (status >= 400) {
            pushDebug(
              `cache-warmup-probe: done status=${status}${errorSnippet ? ` error=${errorSnippet}` : ''}`,
            )
          } else {
            pushDebug(
              `cache-warmup-probe: done status=${status} (aborted after first chunk)`,
            )
          }
        } catch (error) {
          if (error instanceof PreResponseTimeoutError) throw error
          checkAborted()
          if (isLocalGrantError(error)) {
            needsCacheWarmup = true
            throw error
          }
          pushDebug(
            `cache-warmup-probe: failed ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }

      let apiRequestCount = 0
      let shouldSwitchAccount = false
      // Set when this selection ends because the account lacks the model;
      // that rotation is not a failed attempt and does not count toward
      // max_account_switches.
      let skippedForModelUnavailable = false
      let switchedForUnconfirmed = false
      if (account.fingerprint) {
        pushDebug(
          `fingerprint: deviceId=${account.fingerprint.deviceId.slice(0, 8)}...`,
        )
      }

      if (
        !routedPlacement &&
        accountManager.isRateLimited(account, family, model)
      ) {
        shouldSwitchAccount = true
      }

      let totalCapacityRetries = 0

      while (!shouldSwitchAccount) {
        await assertAdmission()
        let forceThinkingRecovery = false
        let capacityRetryCount = 0
        let lastEndpointIndex = -1

        // At most one vault 401 retry per selection, on a rotated admission.
        let rotatedAdmission: RequestSendAdmission | undefined
        let vault401Retried = false
        for (let i = 0; i < ANTIGRAVITY_ENDPOINT_FALLBACKS.length; i++) {
          if (i !== lastEndpointIndex) {
            capacityRetryCount = 0
            lastEndpointIndex = i
          }

          if (invalidOutputResend?.sent)
            return terminalMainAttemptFailure('Invalid-output resend ended')
          const currentEndpoint = ANTIGRAVITY_ENDPOINT_FALLBACKS[i]

          let tokenConsumed = false
          let physicalAttemptStarted = false
          try {
            // Attribute the answer to the identity and reading used by this
            // attempt, not a replacement that arrives while the send waits.
            const availabilitySnapshot = captureAvailability(account)
            // One credential grant per physical send, chosen by domain. Vault:
            // a fresh admission for this send only; its token and project come
            // from that one receipt, and a 401 is reported against its record
            // version. Local: the grant resolved above for this selection.
            let sendAdmission: RequestSendAdmission | undefined
            let sendAccessToken: string
            let sendProjectId: string
            if (credentials.domain === 'vault') {
              // A rotated admission taken after a 401 serves exactly the
              // retry it was taken for, then is gone.
              try {
                sendAdmission =
                  rotatedAdmission ??
                  (await deadline.wait(() =>
                    credentials.admit({ account, signal: abortSignal }),
                  ))
              } catch (error) {
                checkAborted()
                // The vault refused before Google got a request, so retrying
                // endpoints or penalizing the selected account cannot help.
                const refusal =
                  physicalSendCount === 0 && vaultAdmissionRefusal(error)
                if (refusal) return engineRefusalResponse(refusal)
                if (routedPlacement) return failedRoutedPick()
                throw error
              }
              if (
                expectedRoutedCredential &&
                (sendAdmission.credentialId !==
                  expectedRoutedCredential.credentialId ||
                  sendAdmission.accountIdentity !==
                    expectedRoutedCredential.accountId)
              )
                return failedRoutedPick()
              rotatedAdmission = undefined
              sendAccessToken = sendAdmission.accessToken
              sendProjectId = sendAdmission.projectId
            } else if (localGrant) {
              sendAccessToken = localGrant.accessToken
              sendProjectId = localGrant.projectId
            } else {
              throw new Error(
                'Local credentials were not resolved for the selected account',
              )
            }
            if (sendProjectId) selectedProjectIds.add(sendProjectId)
            selectedCredentials.add(sendAccessToken)
            if (
              invalidOutputResend?.admission &&
              (invalidOutputResend.admission.credentialId !==
                sendAdmission?.credentialId ||
                invalidOutputResend.admission.accountIdentity !==
                  sendAdmission?.accountIdentity ||
                invalidOutputResend.admission.projectId !== sendProjectId)
            )
              return engineRefusalResponse('authority_changed')
            const prepared =
              invalidOutputResend?.prepared ??
              prepareAgyWireRequest(wire, {
                input,
                init,
                accessToken: sendAccessToken,
                projectId: sendProjectId,
                endpoint: currentEndpoint,

                forceThinkingRecovery,
                options: {
                  fingerprint: account.fingerprint,
                  agySession: agyRequestSession,
                  agyRequestTimestamp: agyRequestScope.timestamp,
                  variant,
                },
              })

            let sendInit = prepared.init
            if (invalidOutputResend && sendAdmission) {
              const headers = new Headers(sendInit.headers)
              headers.set('authorization', `Bearer ${sendAccessToken}`)
              sendInit = { ...sendInit, headers }
            }
            const originalUrl = toUrlString(input)
            const resolvedUrl = toUrlString(prepared.request)
            pushDebug(`endpoint=${currentEndpoint}`)
            pushDebug(`resolved=${resolvedUrl}`)
            const debugContext = debug.startAntigravityDebugRequest({
              originalUrl,
              resolvedUrl,
              method: prepared.init.method,
              headers: prepared.init.headers,
              body: prepared.init.body,
              streaming: prepared.streaming,
              projectId: sendProjectId,
            })
            const dumpContext = dump.dumpRequest({
              originalUrl,
              resolvedUrl,
              method: prepared.init.method,
              headers: prepared.init.headers,
              body: prepared.init.body,
              streaming: prepared.streaming,
              requestedModel: prepared.requestedModel,
              effectiveModel: prepared.effectiveModel,
              sessionId: prepared.sessionId,
              projectId: sendProjectId,
            })

            const createFailureContext = (
              failureResponse: Response,
            ): FailureContext => ({
              response: failureResponse,
              streaming: prepared.streaming,
              debugContext,
              requestedModel: prepared.requestedModel,
              projectId: prepared.projectId,
              diagnosticCredential: sendAccessToken,
              endpoint: prepared.endpoint,
              effectiveModel: prepared.effectiveModel,
              sessionId: prepared.sessionId,
              toolDebugMissing: prepared.toolDebugMissing,
              toolDebugSummary: prepared.toolDebugSummary,
              dumpContext,
            })
            const retainHttpFailure = (failureResponse: Response) => {
              retainedMainAttemptFailure = {
                kind: 'http',
                context: createFailureContext(failureResponse),
              }
            }

            if (!invalidOutputResend) {
              await runThinkingWarmup(prepared, sendProjectId)
              await runCacheWarmupProbe(prepared)
            }

            if (config.request_jitter_max_ms > 0) {
              const jitterMs = Math.floor(
                Math.random() * config.request_jitter_max_ms,
              )
              if (jitterMs > 0) {
                await sleep(jitterMs, abortSignal)
              }
            }

            await assertAdmission()
            if (config.account_selection_strategy === 'hybrid') {
              tokenConsumed = trackers.token.consume(account.index)
            }

            if (credentials.domain === 'local') {
              if (!localGrant) {
                throw new Error(
                  'Local credentials were not resolved for the selected account',
                )
              }
              await deadline.wait(() => localGrant!.captured.check())
              await assertAdmission()
            }

            pushDebug(
              `dispatching request via ${prepared.headerStyle} transport`,
            )
            if (options.onPayload)
              await deadline.wait(() =>
                observe(() => {
                  const envelope = JSON.parse(String(prepared.init.body))
                  const payload = JSON.parse(
                    redactCredentialText(
                      JSON.stringify(envelope.request),
                      [...selectedCredentials],
                      [...selectedProjectIds],
                    ),
                  )
                  return options.onPayload?.(payload)
                }),
              )
            physicalAttemptStarted = true
            if (invalidOutputResend) invalidOutputResend.sent = true
            let response = await sendPhysical(
              toUrlString(prepared.request),
              sendInit,
              sendAdmission,
              prepared.effectiveModel ?? model ?? 'unknown',
              kind ?? 'primary',
              retainMainTransportFailure,
            )
            const receivedAtMs = Date.now()
            if (options.onResponse)
              await deadline.wait(() =>
                observe(() => {
                  const headers = new Headers()
                  const type = response.headers.get('content-type')
                  if (
                    type === 'application/json' ||
                    type === 'text/event-stream' ||
                    type === 'text/plain'
                  )
                    headers.set('content-type', type)
                  const length = response.headers.get('content-length')
                  if (length && /^\d+$/.test(length))
                    headers.set('content-length', length)
                  for (const key of ['retry-after', 'retry-after-ms']) {
                    const value = response.headers.get(key)
                    if (value && /^\d+(?:\.\d+)?$/.test(value))
                      headers.set(key, value)
                  }
                  return options.onResponse?.({
                    status: response.status,
                    headers,
                  })
                }),
              )
            if (credentials.domain === 'local' && options.onResponse)
              await assertAdmission()
            let boundedRefusal:
              | Awaited<ReturnType<typeof readRefusalBody>>
              | undefined
            if (
              routingPresent &&
              (response.status === 429 ||
                response.status === 403 ||
                response.status === 404)
            ) {
              boundedRefusal = await readRefusalBody(response, deadline)
              response = boundedRefusal.response
            }
            if (response.ok) deadline.acceptHeaders()
            apiRequestCount++
            accountManager.recordRequest(account.index, family)
            const requestCounts = accountManager.getDailyRequestCounts(
              account.index,
            )
            if (requestCounts) {
              pushDebug(
                `[Quota] account=${account.index} ${family}_today=${requestCounts[family]} total_${family}_today=${accountManager.getTotalDailyRequests(family)}`,
              )
            }
            pushDebug(
              `status=${response.status} (api_request #${apiRequestCount})`,
            )
            dump.noteResponse(dumpContext, response)
            if (
              credentials.domain === 'vault' &&
              sendAdmission &&
              response.status === 401
            ) {
              // Match ClaustrumConsumer.send: a rejected kept receipt is discarded
              // without re-admitting. For fresh receipts, re-admit before reporting
              // the final 401 so the report also discards any kept copy of the
              // rejected record version.
              if (
                !sendAdmission.fromKeptReceipt &&
                !vault401Retried &&
                !invalidOutputResend &&
                !abortSignal?.aborted
              ) {
                let next: RequestSendAdmission | undefined
                try {
                  next = await deadline.wait(() =>
                    credentials.admit({ account, signal: abortSignal }),
                  )
                  checkAborted()
                } catch {
                  checkAborted()
                  // A failed re-admission leaves the original upstream 401 intact.
                }
                const retry = credentials.retryAfter401
                  ? credentials.retryAfter401(sendAdmission, next, 'model')
                  : next &&
                    !next.fromKeptReceipt &&
                    next.credentialId === sendAdmission.credentialId &&
                    next.accountIdentity === sendAdmission.accountIdentity &&
                    next.recordVersion > sendAdmission.recordVersion
                if (next && retry) {
                  vault401Retried = true
                  rotatedAdmission = next
                  void response.body?.cancel().catch(() => {})
                  pushDebug(
                    `vault-401: retrying with record version ${next.recordVersion}`,
                  )
                  i -= 1
                  continue
                }
              }
              try {
                await deadline.wait(() =>
                  sendAdmission!.report401(response.status),
                )
              } catch (error) {
                checkAborted()
                log.debug('send-admission-401-report-failed', {
                  error: String(error),
                })
              }
            }

            // Record the final route selection so the sidebar renders the
            // actual account/header-style used by this request. Fire-and-
            // forget — the dispatch path must not wait on a state write.
            const sessionKey = requestSessionIdentity.sessionId
            const unreadableLimit =
              response.status === 429 &&
              boundedRefusal !== undefined &&
              boundedRefusal.text === undefined
            const servedRoutingIdentity = () =>
              sendAdmission && sessionKey && routing.hasAccessor()
                ? {
                    sessionId: sessionKey,
                    accountId: sendAdmission.accountIdentity,
                    credentialId: sendAdmission.credentialId,
                  }
                : undefined
            const needsRoutingIdentity =
              routedPlacement || vaultCredentials?.boundRoute || unreadableLimit
            const routingIdentity = needsRoutingIdentity
              ? servedRoutingIdentity()
              : undefined
            const routedIdentity = routedPlacement ? routingIdentity : undefined
            if (sessionKey) {
              const routingEntry: RequestRoutingEntry = {
                accountId: `acct-${account.index}`,
                modelFamily: family,
                headerStyle: prepared.headerStyle,
                strategy: config.account_selection_strategy,
                updatedAt: Date.now(),
              }
              reportRouting(sessionKey, routingEntry)
            }

            if (
              response.status === 429 ||
              response.status === 503 ||
              response.status === 529
            ) {
              if (tokenConsumed) {
                trackers.token.refund(account.index)
                tokenConsumed = false
              }

              const defaultRetryMs =
                (config.default_retry_after_seconds ?? 60) * 1000
              const _maxBackoffMs = (config.max_backoff_seconds ?? 60) * 1000
              const bodyInfo = await (async () => {
                try {
                  const text = boundedRefusal
                    ? (boundedRefusal.text ?? '')
                    : await deadline.wait(() => response.clone().text())
                  try {
                    return JSON.parse(text) as unknown
                  } catch {
                    return null
                  }
                } catch {
                  checkAborted()
                  return null
                }
              })()
              const reasonInfo = extractRateLimitBodyInfo(
                bodyInfo,
                response.status,
                response.headers,
              )
              const serverRetryMs = reasonInfo.retryDelayMs ?? defaultRetryMs

              const rateLimitReason = parseRateLimitReason(
                reasonInfo.reason,
                reasonInfo.message,
                response.status,
              )
              const retryAtMs = Math.min(
                Number.MAX_SAFE_INTEGER,
                // Use the short unconfirmed cooldown when the response doesn't
                // contain a retry time recognized by the executor.
                receivedAtMs +
                  (reasonInfo.retryDelayMs ??
                    unconfirmedRateLimitDelayMs(
                      response.headers.get('retry-after'),
                      receivedAtMs,
                    )),
              )
              const routed429 =
                response.status === 429 ? routedIdentity : undefined

              if (response.status === 429 && rateLimitReason === 'UNKNOWN') {
                await logResponseBody(debugContext, response, 429)
                // Inspect the actual wire instruction, not conversation or tool
                // text. Preparation keeps the instruction it serialized; parse
                // the body only when something replaced it afterwards.
                const carried = prepared.wireSystemInstruction
                const recognised = systemInstructionHasHarnessIdentity(
                  carried && carried.body === prepared.init.body
                    ? carried.instruction
                    : JSON.parse(String(prepared.init.body)).request
                        ?.systemInstruction,
                )
                if (recognised) {
                  void response.body?.cancel().catch(() => {})
                  return unconfirmedRefusal()
                }
                if (routed429) {
                  const refusal = await retryAfterRoutedBackoff(
                    routed429,
                    retryAtMs,
                    response,
                  )
                  if (refusal) return refusal
                  i -= 1
                  continue
                }
                // The served vault login needs a short backoff even when the
                // plugin selected it without a routing placement.
                const backoffIdentity = needsRoutingIdentity
                  ? routingIdentity
                  : servedRoutingIdentity()
                if (backoffIdentity)
                  routing.report({
                    ...backoffIdentity,
                    kind: 'transient_backoff',
                    retryAtMs,
                  })
                void response.body?.cancel().catch(() => {})
                const delayMs = unconfirmedRateLimitDelayMs(
                  response.headers.get('retry-after'),
                )
                accountManager.markRateLimitedWithReason(
                  account,
                  family,
                  model,
                  'UNKNOWN',
                  delayMs,
                )
                const now = Date.now()
                const at = account.cachedQuotaUpdatedAt
                // Vault quota readings are matched to the route's account identity.
                // Local readings must match the selected credential's refresh-token hash.
                const sameQuotaIdentity =
                  credentials.domain === 'vault' ||
                  account.cachedQuotaAccountId ===
                    quotaAccountIdentity(
                      parseRefreshParts(
                        credentials.toAuthDetails(account).refresh,
                      ).refreshToken,
                    )
                // Only a recent quota reading showing none available for this model
                // can confirm exhaustion.
                const emptyUntil =
                  sameQuotaIdentity &&
                  at !== undefined &&
                  now - at <= softQuotaCacheTtlMs
                    ? quotaExhaustedUntil(account, family, model, now)
                    : 0
                const quotaKey = getQuotaKey(family, model)
                const resets: Readonly<Partial<Record<string, number>>> =
                  account.rateLimitResetTimes
                if (emptyUntil > (resets[quotaKey] ?? 0))
                  accountManager.markRateLimited(
                    account,
                    emptyUntil - now,
                    family,
                    model,
                    'quota',
                  )
                accountManager.requestSaveToDisk()
                if (invalidOutputResend) return unconfirmedRefusal()
                if ((resets[quotaKey] ?? 0) > now + delayMs) {
                  switchedForUnconfirmed = true
                  shouldSwitchAccount = true
                  break
                }
                if (unconfirmedRetries >= MAX_UNCONFIRMED_RATE_LIMIT_RETRIES)
                  return unconfirmedRefusal()
                unconfirmedRetries++
                // Selection can rotate immediately to a ready account. Otherwise
                // wait only for this short cooldown, never the quota backoff ladder.
                const ready = accountManager.getAccounts().some((entry) => {
                  const resets: Readonly<Partial<Record<string, number>>> =
                    entry.rateLimitResetTimes
                  return (
                    entry.index !== account.index &&
                    entry.enabled !== false &&
                    !entry.accountIneligible &&
                    !entry.verificationRequired &&
                    !allowlistExcluded?.has(entry.index) &&
                    !unavailableIndexes.has(entry.index) &&
                    (eligibleIndexes === null ||
                      eligibleIndexes.has(entry.index)) &&
                    (entry.coolingDownUntil ?? 0) <= Date.now() &&
                    (resets[family] ?? 0) <= Date.now() &&
                    (resets[getQuotaKey(family, model)] ?? 0) <= Date.now()
                  )
                })
                if (ready) {
                  switchedForUnconfirmed = true
                  shouldSwitchAccount = true
                  break
                }
                await routingSleep(delayMs, 'rate_limited', unconfirmedRetries)
                // A background reading may have extended the mark while we slept.
                if ((resets[quotaKey] ?? 0) > now + delayMs) {
                  switchedForUnconfirmed = true
                  shouldSwitchAccount = true
                  break
                }
                i -= 1
                continue
              }

              let exhaustion: VaultExhaustionProof | undefined
              if (
                credentials.domain === 'vault' &&
                sendAdmission &&
                sessionKey &&
                routing.hasAccessor()
              ) {
                const group = resolveQuotaGroup(
                  family,
                  model,
                  account.cachedQuota,
                )
                exhaustion = reportVaultExhaustion(routing, {
                  identity: {
                    sessionId: sessionKey,
                    accountId: sendAdmission.accountIdentity,
                    credentialId: sendAdmission.credentialId,
                  },
                  status: response.status,
                  reason: rateLimitReason,
                  group,
                  quota: account.cachedQuota?.[group],
                  observedAt: account.cachedQuotaUpdatedAt,
                  signal: abortSignal,
                  singleReport: !!routed429,
                })
              }
              if (
                routed429 &&
                rateLimitReason === 'QUOTA_EXHAUSTED' &&
                !exhaustion
              ) {
                const refusal = await retryAfterRoutedBackoff(
                  routed429,
                  retryAtMs,
                  response,
                )
                if (refusal) return refusal
                i -= 1
                continue
              }

              if (
                rateLimitReason === 'MODEL_CAPACITY_EXHAUSTED' ||
                rateLimitReason === 'SERVER_ERROR'
              ) {
                totalCapacityRetries++
                if (invalidOutputResend) {
                  if (routingIdentity)
                    routing.report({
                      ...routingIdentity,
                      kind: 'transient_backoff',
                      retryAtMs,
                    })
                  void response.body?.cancel().catch(() => {})
                  return engineRefusalResponse('capacity_exhausted')
                }
                if (isCapacityRetryBudgetExhausted(totalCapacityRetries)) {
                  if (routed429) {
                    const refusal = await retryAfterRoutedBackoff(
                      routed429,
                      retryAtMs,
                      response,
                    )
                    if (refusal) return refusal
                    i -= 1
                    continue
                  }
                  if (accountCount <= 1 || capacityExhaustedSelections >= 1) {
                    void response.body?.cancel().catch(() => {})
                    return engineRefusalResponse('capacity_exhausted')
                  }
                  retainHttpFailure(response)
                  capacityExhaustedSelections++
                  if (capacityExhaustedSelections > 1) {
                    pushDebug(
                      `Total capacity retries (${MAX_TOTAL_CAPACITY_RETRIES}) exhausted again after one account switch, giving up`,
                    )
                    return terminalMainAttemptFailure(
                      'Antigravity has no capacity for this model right now',
                    )
                  }
                  pushDebug(
                    `Total capacity retries (${MAX_TOTAL_CAPACITY_RETRIES}) exhausted, switching account`,
                  )
                  shouldSwitchAccount = true
                  break
                }

                const baseDelayMs = 1000
                const maxDelayMs = 8000
                const exponentialDelay = Math.min(
                  baseDelayMs * 2 ** capacityRetryCount,
                  maxDelayMs,
                )
                const jitter = exponentialDelay * (0.9 + Math.random() * 0.2)
                const waitMs = Math.round(jitter)
                const waitSec = Math.round(waitMs / 1000)

                pushDebug(
                  `Server busy (${rateLimitReason}) on account ${account.index}, exponential backoff ${waitMs}ms (attempt ${capacityRetryCount + 1}, total ${totalCapacityRetries}/${MAX_TOTAL_CAPACITY_RETRIES})`,
                )

                await showToast(REQUEST_NOTICES.capacity(waitSec), 'warning')

                await routingSleep(
                  waitMs,
                  'server_busy',
                  capacityRetryCount + 1,
                )

                if (capacityRetryCount < 1) {
                  capacityRetryCount++
                  i -= 1
                  continue
                } else {
                  pushDebug(
                    `Max capacity retries (1) exhausted for endpoint ${currentEndpoint}, regenerating fingerprint...`,
                  )
                  const newFingerprint =
                    accountManager.regenerateAccountFingerprint(account.index)
                  if (newFingerprint) {
                    pushDebug(
                      `Fingerprint regenerated for account ${account.index}`,
                    )
                  }
                  continue
                }
              }

              const quotaKey = getQuotaKey(family, model)
              const backoff: RateLimitBackoffResult =
                retryState.getRateLimitBackoff(
                  account.index,
                  quotaKey,
                  serverRetryMs,
                )

              const smartBackoffMs = calculateBackoffMs(
                rateLimitReason,
                account.consecutiveFailures ?? 0,
                serverRetryMs,
              )
              const effectiveDelayMs = Math.max(backoff.delayMs, smartBackoffMs)

              pushDebug(
                `Quota check for account ${account.index}: family=${family} delayMs=${effectiveDelayMs} attempt=${backoff.attempt} reason=${rateLimitReason}`,
              )

              debug.logRateLimitEvent(
                account.index,
                account.email,
                family,
                response.status,
                effectiveDelayMs,
                {
                  ...reasonInfo,
                  message:
                    reasonInfo.message && redactDiagnostic(reasonInfo.message),
                  quotaResetTime:
                    reasonInfo.quotaResetTime &&
                    redactDiagnostic(reasonInfo.quotaResetTime),
                  reason:
                    reasonInfo.reason && redactDiagnostic(reasonInfo.reason),
                },
              )
              await logResponseBody(debugContext, response, 429)
              trackers.health.recordRateLimit(account.index)

              const _accountLabel =
                account.email || `Account ${account.index + 1}`

              if (
                backoff.attempt === 1 &&
                rateLimitReason !== 'QUOTA_EXHAUSTED' &&
                !invalidOutputResend
              ) {
                await showToast(`Rate limited. Quick retry in 1s...`, 'warning')
                await sleep(FIRST_RETRY_DELAY_MS, abortSignal)
                if (credentials.domain === 'local') await assertAdmission()

                if (config.scheduling_mode === 'cache_first') {
                  const maxCacheFirstWaitMs =
                    config.max_cache_first_wait_seconds * 1000
                  if (effectiveDelayMs <= maxCacheFirstWaitMs) {
                    pushDebug(
                      `cache_first: waiting ${effectiveDelayMs}ms for same account to recover`,
                    )
                    await showToast(
                      REQUEST_NOTICES.waiting(effectiveDelayMs),
                      'info',
                    )
                    accountManager.markRateLimitedWithReason(
                      account,
                      family,
                      model,
                      rateLimitReason,
                      serverRetryMs,
                      config.failure_ttl_seconds * 1000,
                    )
                    await routingSleep(effectiveDelayMs, 'account_limit')
                    i -= 1
                    continue
                  }
                  pushDebug(
                    `cache_first: wait ${effectiveDelayMs}ms exceeds max ${maxCacheFirstWaitMs}ms, switching account`,
                  )
                }

                if (config.switch_on_first_rate_limit && accountCount > 1) {
                  accountManager.markRateLimitedWithReason(
                    account,
                    family,
                    model,
                    rateLimitReason,
                    serverRetryMs,
                    config.failure_ttl_seconds * 1000,
                  )
                  if (routed429) {
                    const refusal = await retryAfterRoutedBackoff(
                      routed429,
                      retryAtMs,
                      response,
                    )
                    if (refusal) return refusal
                    i -= 1
                    continue
                  }
                  shouldSwitchAccount = true
                  break
                }

                i -= 1
                continue
              }

              accountManager.markRateLimitedWithReason(
                account,
                family,
                model,
                rateLimitReason,
                serverRetryMs,
                config.failure_ttl_seconds * 1000,
              )
              accountManager.requestSaveToDisk()

              if (
                invalidOutputResend &&
                rateLimitReason === 'RATE_LIMIT_EXCEEDED'
              ) {
                checkAborted()
                if (routed429)
                  routing.report({
                    ...routed429,
                    kind: 'transient_backoff',
                    retryAtMs,
                  })
                void response.body?.cancel().catch(() => {})
                return engineRefusalResponse('rate_limit_exceeded', {
                  resetAfterMs: reasonInfo.retryDelayMs ?? undefined,
                })
              }

              if (routed429 && !exhaustion) {
                const refusal = await retryAfterRoutedBackoff(
                  routed429,
                  retryAtMs,
                  response,
                )
                if (refusal) return refusal
                i -= 1
                continue
              }

              if (invalidOutputResend) {
                void response.body?.cancel().catch(() => {})
                return rateLimitReason === 'QUOTA_EXHAUSTED'
                  ? engineRefusalResponse('quota_exhausted')
                  : unconfirmedRefusal()
              }

              if (routed429 && exhaustion) {
                const { accountId, credentialId } = routed429
                continueRouting = { accountId, credentialId, ...exhaustion }
              }
              const switchAccountDelayMs = config.switch_account_delay_ms ?? 500

              if (accountCount > 1) {
                const quotaMsg = reasonInfo.quotaResetTime
                  ? ` (quota resets ${reasonInfo.quotaResetTime})`
                  : ``
                await showToast(
                  `Rate limited again. Switching account in ${formatWaitTime(switchAccountDelayMs)}...${quotaMsg}`,
                  'warning',
                )
                await sleep(switchAccountDelayMs, abortSignal)
                if (credentials.domain === 'local') await assertAdmission()
              } else if (!continueRouting || isHardEligible(account)) {
                const expBackoffMs = Math.min(
                  FIRST_RETRY_DELAY_MS * 2 ** (backoff.attempt - 1),
                  60000,
                )
                const expBackoffFormatted =
                  expBackoffMs >= 1000
                    ? `${Math.round(expBackoffMs / 1000)}s`
                    : `${expBackoffMs}ms`
                await showToast(
                  `Rate limited. Retrying in ${expBackoffFormatted} (attempt ${backoff.attempt})...`,
                  'warning',
                )
                await routingSleep(
                  expBackoffMs,
                  'rate_limited',
                  backoff.attempt,
                )
              }

              retainHttpFailure(response)
              shouldSwitchAccount = true
              break
            }

            // Google answers 404 with the structured status NOT_FOUND when
            // the requested model does not exist for this account. The prod
            // endpoint cannot serve it either: it answers 429, which would be
            // handled as a rate limit and put the account on cooldown. Skip
            // this account for this model for the rest of the request
            // without recording a rate limit, cooldown or failure. A 404 without that status (wrong
            // path, proxy page, non-JSON body) keeps the endpoint fallback
            // below.
            if (
              response.status === 404 &&
              currentEndpoint === ANTIGRAVITY_ENDPOINT_DAILY
            ) {
              const notFoundBody = boundedRefusal
                ? (boundedRefusal.text ?? '')
                : await deadline.wait(() =>
                    response
                      .clone()
                      .text()
                      .catch(() => ''),
                  )
              const unavailable = parseModelUnavailableError(notFoundBody)
              if (unavailable) {
                if (tokenConsumed) {
                  trackers.token.refund(account.index)
                  tokenConsumed = false
                }
                // Only the structured codes are logged; the body and its
                // message text never reach a log.
                const reasonCodes =
                  unavailable.reasons.length > 0
                    ? unavailable.reasons.join(',')
                    : 'none'
                const note = `model-unavailable idx=${account.index} status=${unavailable.status} reasons=${reasonCodes}`
                pushDebug(
                  `Model could not be served by account ${account.index}`,
                )
                debug.logAntigravityDebugResponse(debugContext, response, {
                  note,
                })
                log.info('model-unavailable', {
                  accountIndex: account.index,
                  family,
                  model,
                  status: unavailable.status,
                  reasons: unavailable.reasons,
                })
                void response.body?.cancel().catch(() => {})
                modelUnavailableIndexes.add(account.index)
                if (model) rememberUnavailable(availabilitySnapshot, model)
                if (invalidOutputResend)
                  return engineRefusalResponse('model_not_found')
                skippedForModelUnavailable = true
                shouldSwitchAccount = true
                break
              }
            }

            const quotaKey = getQuotaKey(family, model)
            retryState.resetRateLimitState(account.index, quotaKey)
            retryState.resetAccountFailureState(account.index)

            if (response.status === 403) {
              const errorBodyText = boundedRefusal
                ? boundedRefusal.text
                : await deadline.wait(() =>
                    response
                      .clone()
                      .text()
                      .catch(() => ''),
                  )
              const forbidden = googleForbiddenRefusal(errorBodyText)
              const suspended = forbidden === 'account_suspended'
              if (suspended && invalidOutputResend) {
                void response.body?.cancel().catch(() => {})
                return suspensionRefusal()
              }
              const extracted =
                errorBodyText === undefined ||
                suspended ||
                // The one resend is final; provider prose alone cannot turn
                // its refusal into an account reauthorization.
                (invalidOutputResend && forbidden === 'upstream_http')
                  ? undefined
                  : classifyAccessError(errorBodyText)
              const served = sendAdmission
              const reportCondition = (
                reason: VaultConditionInput['reason'],
              ) => {
                if (
                  credentials.domain !== 'vault' ||
                  !served?.reportCondition ||
                  (credentials.boundRoute && !routing.hasAccessor())
                )
                  return
                const actionUrl =
                  reason === 'provider_suspended'
                    ? undefined
                    : extracted?.structuredVerifyUrl
                waitPolicy.vaultConditions.push(() =>
                  served.reportCondition?.({
                    reason,
                    providerStatus: 403,
                    ...(actionUrl && { actionUrl }),
                  }),
                )
              }
              if (
                routedPlacement &&
                routedIdentity &&
                (suspended ||
                  extracted?.accountIneligible ||
                  extracted?.validationRequired)
              ) {
                // A signed-out observation lets routing move the session without
                // treating the access refusal as an invalid credential.
                const { accountId, credentialId } = routedIdentity
                continueRouting = {
                  accountId,
                  credentialId,
                  limitWindow: 'signed_out',
                  observedAtMs: receivedAtMs,
                }
                continueSuspension = suspended
              }

              if (suspended) {
                accountManager.markAccountIneligible(
                  account.index,
                  ACCOUNT_SUSPENDED_REASON,
                )
                trackers.health.recordFailure(account.index)
                void response.body?.cancel().catch(() => {})
                sawSuspension = true
                shouldSwitchAccount = true
                reportCondition('provider_suspended')
                break
              }

              if (extracted?.accountIneligible) {
                const ineligibleReason =
                  extracted.message ??
                  'Google marked this account as ineligible for Antigravity.'
                accountManager.markAccountIneligible(
                  account.index,
                  ineligibleReason,
                )

                if (
                  accountManager.shouldShowAccountToast(account.index, 60000)
                ) {
                  await showToast(
                    REQUEST_NOTICES.ineligible(ineligibleRemedy),
                    'warning',
                  )
                  accountManager.markToastShown(account.index)
                }

                pushDebug(
                  `account-ineligible: disabled account ${account.index}`,
                )
                trackers.health.recordFailure(account.index)
                retainHttpFailure(response)
                shouldSwitchAccount = true
                reportCondition('provider_ineligible')
                if (invalidOutputResend)
                  return engineRefusalResponse('account_reauthorize')
                if (forbidden === 'account_reauthorize' && deps.reauthorize)
                  throw deps.reauthorize()
                break
              }

              if (extracted?.validationRequired) {
                const verificationReason =
                  extracted.message ?? 'Google requires account verification.'
                const cooldownMs = 10 * 60 * 1000

                accountManager.markAccountVerificationRequired(
                  account.index,
                  verificationReason,
                  extracted.verifyUrl,
                )
                accountManager.markAccountCoolingDown(
                  account,
                  cooldownMs,
                  'validation-required',
                )
                accountManager.markRateLimited(
                  account,
                  cooldownMs,
                  family,
                  model,
                )

                if (
                  accountManager.shouldShowAccountToast(account.index, 60000)
                ) {
                  await showToast(
                    REQUEST_NOTICES.verification(verifyRemedy),
                    'warning',
                  )
                  accountManager.markToastShown(account.index)
                }

                pushDebug(
                  `verification-required: disabled account ${account.index}`,
                )
                trackers.health.recordFailure(account.index)
                retainHttpFailure(response)
                shouldSwitchAccount = true
                reportCondition('provider_verification_required')
                if (invalidOutputResend)
                  return engineRefusalResponse('account_reauthorize')
                if (forbidden === 'account_reauthorize' && deps.reauthorize)
                  throw deps.reauthorize()
                break
              }
            }

            const shouldRetryEndpoint =
              response.status === 404 || response.status >= 500

            if (
              shouldRetryEndpoint &&
              !invalidOutputResend &&
              i < ANTIGRAVITY_ENDPOINT_FALLBACKS.length - 1
            ) {
              await logResponseBody(debugContext, response, response.status)
              retainHttpFailure(response)
              continue
            }

            if (response.ok) {
              account.consecutiveFailures = 0
              trackers.health.recordSuccess(account.index)
              if (!advisoryClosing)
                accountManager.markAccountUsed(account.index)

              const proactiveThreshold =
                config.proactive_rotation_threshold_percent ?? 20
              if (
                !advisoryClosing &&
                !routingPresent &&
                proactiveThreshold > 0 &&
                accountManager.shouldProactivelyRotate(
                  family,
                  model,
                  proactiveThreshold,
                  softQuotaCacheTtlMs,
                  accountSessionIdentity,
                )
              ) {
                const rotated = accountManager.proactivelyRotateForFamily(
                  family,
                  model,
                  config.soft_quota_threshold_percent,
                  softQuotaCacheTtlMs,
                  accountSessionIdentity,
                  // Never pre-switch to an account this pass excluded, such
                  // as one whose model list forbids this model.
                  excludedIndexes,
                )
                if (rotated) {
                  const remaining =
                    account.cachedQuota?.[
                      resolveQuotaGroup(family, model, account.cachedQuota)
                    ]?.remainingFraction
                  const remainingPct =
                    remaining != null ? `${(remaining * 100).toFixed(1)}%` : '?'
                  pushDebug(
                    `[ProactiveRotation] account ${account.index} quota ${remainingPct} < ${proactiveThreshold}%, pre-switched to account ${rotated.index} for next request`,
                  )
                  pushDebug(
                    `[ProactiveRotation] ${account.index} → ${rotated.index}` +
                      ` (warm=${accountManager.wasUsedInSession(rotated.index, accountSessionIdentity)})`,
                  )
                }
              }
            }
            debug.logAntigravityDebugResponse(debugContext, response, {
              note: response.ok ? 'Success' : `Error ${response.status}`,
            })
            if (response.ok && !prepared.streaming) {
              await logResponseBody(debugContext, response, response.status)
            }
            if (!response.ok) {
              await logResponseBody(debugContext, response, response.status)

              if (response.status === 400) {
                const cloned = response.clone()
                const bodyText = await deadline.wait(() =>
                  cloned.text().catch((error: unknown) => {
                    throw markUpstreamFailure(error)
                  }),
                )
                if (
                  bodyText.includes('Prompt is too long') ||
                  bodyText.includes('prompt_too_long')
                ) {
                  await showToast(
                    'Context too long - use /compact to reduce size',
                    'warning',
                  )
                  // Classification reads only a clone. Retain the original
                  // response unless its buffered diagnostics need secret redaction.
                  void response.body?.cancel().catch(() => {})
                  return engineRefusalResponse('context_overflow')
                }
              }
            }

            if (response.ok && !prepared.streaming) {
              const maxAttempts = config.empty_response_max_attempts ?? 4
              const retryDelayMs = config.empty_response_retry_delay_ms ?? 2000

              const clonedForCheck = response.clone()
              const bodyText = await deadline.wait(() =>
                clonedForCheck.text().catch((error: unknown) => {
                  throw markUpstreamFailure(error)
                }),
              )

              if (isEmptyResponseBody(bodyText)) {
                const currentAttempts = ++emptyResponseAttempts

                pushDebug(
                  `empty-response: attempt ${currentAttempts}/${maxAttempts}`,
                )

                if (currentAttempts < maxAttempts) {
                  deadline.resume()
                  await showToast(
                    REQUEST_NOTICES.empty(currentAttempts, maxAttempts),
                    'warning',
                  )
                  await sleep(retryDelayMs, abortSignal)
                  if (credentials.domain === 'local') await assertAdmission()
                  continue
                }

                return engineRefusalResponse('empty')
              }
            }

            const routingObservation =
              credentials.domain === 'vault' &&
              sendAdmission &&
              sessionKey &&
              response.ok &&
              routing.hasAccessor()
                ? observeVaultUpstream(routing, response, abortSignal)
                : undefined
            const transformedResponse = await deadline.wait(() =>
              wire.transformResponse(
                routingObservation?.response ?? response,
                prepared.streaming,
                debugContext,
                prepared.requestedModel,
                prepared.projectId,
                prepared.endpoint,
                prepared.effectiveModel,
                prepared.sessionId,
                prepared.toolDebugMissing,
                prepared.toolDebugSummary,
                debugLines,
                dumpContext,
                displayedThinkingScope,
                false,
                sendAccessToken,
              ),
            )

            waitPolicy.bodyCleanup = getResponseCleanup(transformedResponse)
            const contextError = transformedResponse.headers.get(
              'x-antigravity-context-error',
            )
            if (contextError) {
              if (contextError === 'prompt_too_long') {
                await showToast(
                  'Context too long - use /compact to reduce size, or trim your request',
                  'warning',
                )
              } else if (contextError === 'tool_pairing') {
                await showToast(
                  'Tool call/result mismatch - use /compact to fix, or /undo last message',
                  'warning',
                )
              }
            }

            if (apiRequestCount > 1) {
              // Counts only main-request responses received on the current
              // account selection; warmups, probes, failed sends and earlier
              // selections are not included.
              pushDebug(
                `[Quota] Main-request responses on this account selection: ${apiRequestCount}`,
              )
            }
            const dailyCounts = accountManager.getDailyRequestCounts(
              account.index,
            )
            if (dailyCounts) {
              pushDebug(
                `[Quota] Account ${account.index} today: claude=${dailyCounts.claude} gemini=${dailyCounts.gemini}`,
              )
            }
            const totalToday = accountManager.getTotalDailyRequests(family)
            pushDebug(
              `[Quota] Total ${family} requests today (all accounts): ${totalToday}`,
            )

            const cachedQuota = account.cachedQuota
            if (cachedQuota) {
              const quotaFamily = resolveQuotaGroup(family, model, cachedQuota)
              const groupQuota = cachedQuota[quotaFamily]
              if (groupQuota?.remainingFraction != null) {
                const pct = Math.round(groupQuota.remainingFraction * 100)
                pushDebug(
                  `[Quota] Account ${account.index} cached ${quotaFamily} remaining: ${pct}%${groupQuota.resetTime ? ` (resets ${groupQuota.resetTime})` : ''}`,
                )
              }
            }

            const sessionSummary = accountManager.getSessionSummary()
            if (sessionSummary.durationMinutes >= 1) {
              const familyTotal =
                family === 'claude'
                  ? sessionSummary.totalClaude
                  : sessionSummary.totalGemini
              if (familyTotal > 0) {
                const ratePerHour = sessionSummary.requestsPerHour
                pushDebug(
                  `[Quota] Session: ${sessionSummary.durationMinutes}min, ${familyTotal} ${family} reqs, ~${ratePerHour} reqs/hr, ${sessionSummary.accountsUsed} accounts used`,
                )
              }
            }

            if (
              response.ok &&
              transformedResponse.ok &&
              credentials.domain === 'local' &&
              !advisoryClosing &&
              credentials.refreshQuotaAfterSuccess
            ) {
              const refresh = credentials.refreshQuotaAfterSuccess
              waitPolicy.quota = (signal) =>
                refresh(account, config.quota_refresh_interval_minutes, signal)
            }
            const served = sendAdmission
            if (
              credentials.domain === 'vault' &&
              response.ok &&
              transformedResponse.ok &&
              served?.clearCondition &&
              (!credentials.boundRoute || routing.hasAccessor())
            )
              waitPolicy.vaultConditions.push(() => served.clearCondition?.())
            const reply =
              routingObservation &&
              credentials.domain === 'vault' &&
              sendAdmission &&
              sessionKey &&
              routing.hasAccessor() &&
              response.ok
                ? observeVaultServed(
                    routing,
                    {
                      sessionId: sessionKey,
                      accountId: sendAdmission.accountIdentity,
                      credentialId: sendAdmission.credentialId,
                    },
                    transformedResponse,
                    abortSignal,
                    routingObservation,
                  )
                : transformedResponse
            if (
              !invalidOutputResend &&
              reply.ok &&
              reply.body &&
              prepared.streaming &&
              reply.headers.get('content-type')?.includes('text/event-stream')
            ) {
              // The body may ask for one more send, using this selection and
              // the serialized envelope rather than preparing new metadata.
              const refusal = yield reply
              deadline.resume()
              let resendPrepared = prepared
              if (refusal?.id === 'empty') {
                const body = appendThinkingOnlyResendInstruction(
                  prepared.init.body,
                )
                if (body === undefined) throw refusal
                resendPrepared = {
                  ...prepared,
                  init: { ...prepared.init, body },
                }
              }
              invalidOutputResend = {
                prepared: resendPrepared,
                admission: sendAdmission,
              }
              await assertAdmission()
              retainedMainAttemptFailure = null
              i -= 1
              continue
            }
            return reply
          } catch (error) {
            if (error instanceof PreResponseTimeoutError) throw error
            if (error instanceof EngineRefusalError) throw error
            if (deps.reauthorize && error instanceof HostRefusalError)
              throw error
            checkAborted()
            if (
              tokenConsumed &&
              (!isLocalGrantError(error) || !physicalAttemptStarted)
            ) {
              trackers.token.refund(account.index)
              tokenConsumed = false
            }

            // Successful headers pause the deadline while the response is
            // read. Every branch below can send again, so a failure while
            // reading must restore the original expiry first; once it has
            // passed, this throws the deadline error instead of resending.
            deadline.resume()
            // A stale pool-file grant cannot start a send. Keep an earlier
            // physical failure if there is one, otherwise report the pool refusal.
            if (
              credentials.domain === 'local' &&
              (localGrant?.captured.source === 'store' ||
                (localGrant?.captured.source === 'pool-file' &&
                  !retainedMainAttemptFailure)) &&
              isLocalGrantError(error)
            ) {
              // The one-recapture limit covers main requests, warmups and probes. A
              // superseded unsent preparation is rebuilt on the same selection
              // and request scope, without failure penalties or endpoint retry.
              if (
                localGrant.captured.source === 'store' &&
                error instanceof LocalGrantSupersededError &&
                !localRecaptureUsed &&
                !invalidOutputResend
              ) {
                localRecaptureUsed = true
                try {
                  const originalGrant = localGrant.captured
                  await deadline.wait(() => originalGrant.resolveCurrent())
                  const auth = credentials.toAuthDetails(account)
                  if (!auth.access || accessTokenExpired(auth))
                    return createNativeGoogleErrorResponse({
                      status: 412,
                      reason: 'pool_unavailable',
                    })
                  const captured = credentials.captureGrant({
                    account,
                    accessToken: auth.access,
                  })
                  localGrant = await prepareLocalGrant(auth, captured, false)
                  i = -1
                  continue
                } catch {
                  checkAborted()
                }
              }
              return createNativeGoogleErrorResponse({
                status: 412,
                reason: 'pool_unavailable',
              })
            }

            if (
              error instanceof Error &&
              error.message === 'THINKING_RECOVERY_NEEDED'
            ) {
              if (!forceThinkingRecovery) {
                deadline.resume()
                pushDebug(
                  'thinking-recovery: API error detected, retrying with forced recovery',
                )
                forceThinkingRecovery = true
                i = -1
                continue
              }

              return engineRefusalResponse('signature_recovery_failed')
            }

            if (i < ANTIGRAVITY_ENDPOINT_FALLBACKS.length - 1) {
              lastError =
                error instanceof Error ? error : new Error(String(error))
              continue
            }

            const { failures, shouldCooldown, cooldownMs } =
              retryState.trackAccountFailure(account.index)
            lastError =
              error instanceof Error ? error : new Error(String(error))
            if (shouldCooldown) {
              accountManager.markAccountCoolingDown(
                account,
                cooldownMs,
                'network-error',
              )
              accountManager.markRateLimited(account, cooldownMs, family, model)
              pushDebug(
                `endpoint-error: cooldown ${cooldownMs}ms after ${failures} failures`,
              )
            }
            shouldSwitchAccount = true
            break
          }
        }
      }

      if (shouldSwitchAccount && skippedForModelUnavailable) {
        // Selection above leaves this account out and ends the request with
        // a model-unavailable refusal once no eligible account remains.
        continue
      }

      if (shouldSwitchAccount) {
        // Unconfirmed refusals have their own request-wide retry budget.
        if (switchedForUnconfirmed) continue
        if (
          accountCount === 1 &&
          continueRouting &&
          (continueRouting.limitWindow === 'signed_out' ||
            !isHardEligible(account))
        ) {
          // Tell routing the last login signed out or exhausted its quota even
          // when the pool counts no usable logins. Asking routing sends nothing to Google.
          continueOnlyLogin = true
          continue
        }
        accountSwitchCount++

        if (accountSwitchCount > maxAccountSwitches) {
          if (continueSuspension) continue
          pushDebug(
            `account-switch-cap: exceeded max_account_switches=${maxAccountSwitches}, giving up`,
          )
          return terminalMainAttemptFailure(
            `Exceeded max account switches (${maxAccountSwitches}). All accounts rate-limited.`,
          )
        }

        if (accountCount <= 1) {
          return terminalMainAttemptFailure('All Antigravity endpoints failed')
        }

        continue
      }

      return terminalMainAttemptFailure('All Antigravity accounts failed')
    }
  }

  // Waits for every admitted request and retained body, then releases the
  // bookkeeping they use. Runs once, whether `retire` or `dispose` asks first.
  function drain(): Promise<void> {
    advisoryClosing = true
    drainPromise ??= (async () => {
      // A refresh that already exchanged tokens must finish its owned store write.
      while (inFlight.size > 0) await Promise.allSettled([...inFlight])
      while (advisoryWork.size > 0) await Promise.allSettled([...advisoryWork])
      retryState.dispose()
      warmupState.dispose()
      for (const [key, entries] of unavailableModels) {
        for (const model of entries.keys()) dropModel(key, model, 'disposed')
      }
    })()
    return drainPromise
  }

  function retire(): Promise<void> {
    retired = true
    return drain()
  }

  function dispose(): Promise<void> {
    disposePromise ??= (async () => {
      retired = true
      log.debug('The Antigravity request executor is disposed')
      shutdown.abort(
        new HostRefusalError('The Antigravity request executor is disposed'),
      )
      await drain()
    })()
    return disposePromise
  }

  return {
    execute(input, init, requestOptions) {
      if (shutdown.signal.aborted)
        return Promise.reject(
          new HostRefusalError('The Antigravity request executor is disposed'),
        )
      if (retired)
        return Promise.reject(
          new HostRefusalError('The Antigravity request executor is retired'),
        )
      const requestedSignal =
        init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const cancellation = createRequestCancellation(
        requestedSignal
          ? [requestedSignal, shutdown.signal]
          : [shutdown.signal],
        deps.typedEvents ? null : (requestedSignal ?? null),
      )
      const deadline = new PreResponseDeadline(
        cancellation.signal,
        deps.preResponseClock,
      )
      log.debug('pre-response-start', { limitMs: PRE_RESPONSE_DEADLINE_MS })
      const handoff = createAfterHandoff(
        advisoryWork,
        requestedSignal
          ? [requestedSignal, shutdown.signal]
          : [shutdown.signal],
        () => log.debug('post-response-advisory-work-failed'),
      )
      const waitPolicy: RequestCompletion = { vaultConditions: [] }
      const publishVaultConditions = () => {
        for (const operation of waitPolicy.vaultConditions.splice(0))
          runVaultCondition(operation)
      }
      const selectedCredentials = new Set<string>()
      const selectedProjectIds = new Set<string>()
      const redactFailure = (error: unknown) => {
        const redacted = redactCredentialError(
          error,
          [...selectedCredentials],
          [...selectedProjectIds],
        )
        if (
          isUpstreamFailure(error) &&
          (!cancellation.signal.aborted || error !== cancellation.signal.reason)
        ) {
          log.debug('Antigravity transport failed', { error: redacted.message })
          return new EngineRefusalError('transport_error')
        }
        return redacted
      }
      const waits = createRoutingWaitReports(routing, cancellation.signal)
      const attempts = execute(
        input,
        { ...init, signal: deadline.signal },
        requestOptions ?? {},
        selectedCredentials,
        selectedProjectIds,
        deadline,
        waitPolicy,
        waits,
      )
      // A late pull runs in the HTTP/stream consumer's context, not the
      // adapter's admission context that originally selected the account.
      const runInRequest = AsyncLocalStorage.snapshot()
      const advance = (refusal?: ResendableInvalidOutput) =>
        runInRequest(() =>
          deadline.wait(() => attempts.next(refusal)).finally(waits.finish),
        )
      const pending = advance()
        .then(({ value, done }) => {
          if (done) return value
          return forwardInvalidOutputResend(value, async (signal, refusal) => {
            try {
              deadline.follow(signal)
              return (await advance(refusal)).value
            } catch (error) {
              if (cancellation.signal.aborted)
                throw redactFailure(cancellation.signal.reason)
              if (error instanceof PreResponseTimeoutError)
                throw new EngineRefusalError('deadline')
              if (error instanceof EngineRefusalError) throw error
              log.debug('invalid-output-resend-failed', {
                error: String(redactFailure(error)),
              })
              throw new EngineRefusalError('transport_error')
            } finally {
              publishVaultConditions()
            }
          })
        })
        .catch((error: unknown) => {
          if (cancellation.signal.aborted) throw cancellation.signal.reason
          if (error instanceof PreResponseTimeoutError) {
            log.debug('pre-response-timeout', { reason: error.reason })
            return waitPolicy.refusal?.() ?? engineRefusalResponse('deadline')
          }
          throw error
        })
        .then(
          async (response) => {
            // Retain caller cancellation over the accepted response body;
            // only the pre-response timer ends at accepted headers.
            deadline.acceptTerminalResponse()
            const refusal = responseRefusal(response)
            const retained = await retainResponseLifetime(
              response,
              cancellation,
              {
                cleanup: waitPolicy.bodyCleanup,
              },
            )
            inFlight.add(retained.settled)
            void retained.settled.then(() => inFlight.delete(retained.settled))
            void retained.settled.then(() => deadline.dispose())
            const published = await redactCredentialResponse(
              preserveResponseMetadata(retained.response, response),
              [...selectedCredentials],
              undefined,
              [...selectedProjectIds],
            )
            if (refusal) rememberResponseRefusal(published, refusal)
            if (deps.typedEvents)
              attachResponseCleanup(published, retained.settled)
            if (
              published.ok &&
              waitPolicy.quota &&
              requestOptions?.onResponseHandoff
            ) {
              handoff.register(waitPolicy.quota)
              requestOptions.onResponseHandoff(handoff.acknowledge)
            } else {
              handoff.cancel()
            }
            return published
          },
          (error: unknown) => {
            handoff.cancel()
            deadline.dispose()
            cancellation.release()
            throw redactFailure(error)
          },
        )
        .then((response) => {
          if (waitPolicy.vaultConditions.length > 0) {
            // Use the host's publication point, not the end of any failed
            // attempt that may have led to a successful reply on another account.
            if (requestOptions?.onResponseHandoff) {
              try {
                requestOptions.onResponseHandoff(publishVaultConditions)
                return response
              } catch {
                // Even a failed handoff registration cannot change the reply.
              }
            }
            setImmediate(publishVaultConditions)
          }
          return response
        })
        .catch((error: unknown) => {
          if (waitPolicy.vaultConditions.length > 0)
            setImmediate(publishVaultConditions)
          handoff.cancel()
          deadline.dispose()
          cancellation.release()
          throw redactFailure(error)
        })
      inFlight.add(pending)
      void pending.then(
        () => inFlight.delete(pending),
        () => inFlight.delete(pending),
      )
      return pending
    },
    retire,
    dispose,
  }
}

interface RateLimitBodyInfo {
  retryDelayMs: number | null
  message?: string
  quotaResetTime?: string
  reason?: string
}

/** Structured codes of a Google error that says the model does not exist. */
interface ModelUnavailableError {
  status: 'NOT_FOUND'
  /** `error.details[].reason` codes; identifier-shaped values only. */
  reasons: string[]
}

/** Reason codes are identifiers; anything else may carry message text. */
const ERROR_REASON_CODE = /^[A-Za-z0-9_.-]{1,128}$/

/**
 * Reads Google's structured error status from a 404 body. Only an
 * `error.status` of `NOT_FOUND` means the requested model is unavailable to
 * the account; a non-JSON body or any other status returns null so the
 * caller keeps its ordinary 404 handling. Never returns message text.
 */
function parseModelUnavailableError(
  bodyText: string,
): ModelUnavailableError | null {
  let body: unknown
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  // Some Google endpoints wrap the error object in a one-element array.
  const envelope = Array.isArray(body) ? body[0] : body
  if (!envelope || typeof envelope !== 'object') return null
  const error = (envelope as { error?: unknown }).error
  if (!error || typeof error !== 'object') return null
  if ((error as { status?: unknown }).status !== 'NOT_FOUND') return null
  const details = (error as { details?: unknown }).details
  const reasons: string[] = []
  if (Array.isArray(details)) {
    for (const detail of details) {
      if (!detail || typeof detail !== 'object') continue
      const reason = (detail as { reason?: unknown }).reason
      if (typeof reason === 'string' && ERROR_REASON_CODE.test(reason)) {
        reasons.push(reason)
      }
    }
  }
  return { status: 'NOT_FOUND', reasons }
}

function extractRateLimitBodyInfo(
  body: unknown,
  status?: number,
  headers?: Headers | null,
): RateLimitBodyInfo {
  const errorRecord = extractAntigravityError(body)
  const message =
    errorRecord && typeof errorRecord.message === 'string'
      ? errorRecord.message
      : undefined

  const details =
    errorRecord && Array.isArray(errorRecord.details)
      ? errorRecord.details
      : undefined

  const reason = extractRateLimitErrorInfoReason(details)

  const resolved = resolveRetryMetadata({
    details,
    message,
    status,
    headers,
    // The executor keeps its historical reading of Google's body fields: an
    // upstream zero ("0s") falls through to the configured default retry
    // instead of retrying immediately, and a unitless delay such as "90"
    // still means 90 seconds.
    allowZero: false,
    allowBareSeconds: true,
  })

  const retryDelayMs =
    resolved !== null
      ? Number(
          resolved.delayMs > BigInt(Number.MAX_SAFE_INTEGER)
            ? BigInt(Number.MAX_SAFE_INTEGER)
            : resolved.delayMs,
        )
      : null

  return {
    retryDelayMs,
    message,
    quotaResetTime: resolved?.quotaResetTime,
    reason,
  }
}
