/**
 * OpenCode 2 (2.0.22) server plugin. It sends the host's Google model
 * requests carrying the common-auth placeholder to Antigravity accounts through a
 * loopback bridge, and serves the `antigravity-auth` v1 RPC with each
 * location's account state and commands. `createGaAntigravityPlugin` is the
 * plugin the host loads; `createGaPluginFromServices` builds one over a
 * given location-services factory. Host SDK imports are type-only.
 */

import { randomUUID } from 'node:crypto'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import {
  AccountStoreBusyError,
  type AgyTransportOptions,
  type authorizeAntigravity,
  buildAntigravityHarnessUserAgent,
  DEFAULT_AGY_IDLE_TIMEOUT_MS,
  type ensureProjectContext,
  type exchangeAntigravity,
  type FetchAvailableModelsOptions,
  fetchWithAgyCliTransport,
  getHostedPublicModelDefinitions,
  HostRefusalError,
  hostFailure,
  isRetiredAgyModel,
  isUpstreamFailure,
  loadCommonAuthClaustrum,
  loadCommonAuthCommands,
  type loadManagedProject,
  markUpstreamFailure,
  type OpencodeModelDefinition,
  redactCredentialText,
  type refreshAntigravityToken,
} from '@cortexkit/antigravity-auth-core'
import {
  callerAbortReason,
  collectForwardedHeaders,
  deriveRetryHeaderPairFromMs,
  ENGINE_REFUSALS,
  EngineRefusalError,
  engineRefusalResponse,
  extractModelFromUrl,
  InvalidOutputResendFailure,
  isCanonicalGoogleOrigin,
  resolveRetryMetadata,
  responseRefusal,
} from '@cortexkit/antigravity-auth-core/engine'
import type { Model, Plugin } from '@opencode/plugin'
import type { ProviderEditor } from '@opencode/plugin/promise/provider'
import type { Registration } from '@opencode/plugin/promise/registration'
import type { RpcHandlers, RpcRegistration } from '@opencode/plugin/promise/rpc'
import type {
  SessionHttpRequest,
  SessionHttpResponse,
  SessionRequestKind,
  SessionRetry,
} from '@opencode/plugin/promise/session'
import { placeholderSecret } from '../../common-auth-embedded/opencode2/index.js'
import { createGaLocationServices } from '../../plugin/ga-location-services.ts'
import type { persistAccountPool } from '../../plugin/persist-account-pool.ts'
import { openCodeRetryHint } from '../../plugin/shared/opencode-retry-hints.ts'
import {
  createLocationRuntime,
  type LocationRuntime,
  type LocationRuntimeOptions,
} from '../../plugin/shared/runtime.ts'
import { accountFileForVault } from '../../plugin/storage.ts'
import { startRuntimeProcessHeartbeat } from '../../process-heartbeat.ts'
import type {
  CommandApplyRequest,
  CommandApplyResult,
  RpcNotificationPayload,
} from '../../rpc/protocol.ts'
import { RuntimeLayoutRefusal } from '../../runtime-layout.ts'
import {
  redactAccountForSidebar,
  type SidebarAccountRedactionInput,
  type SidebarRoutingEntry,
} from '../../sidebar-state.ts'
import { prepareVaultFolder } from '../../vault-folder.ts'
import {
  assertLoopbackProxyGuard,
  type LoopbackProxyEnv,
  LoopbackProxyGuardError,
} from '../proxy-guard.ts'
import {
  ANTIGRAVITY_MENU_COMMAND_NAME,
  ANTIGRAVITY_RPC_DEFINITION,
  ANTIGRAVITY_RPC_LIMITS,
  ANTIGRAVITY_RPC_VERSION,
  type AntigravityAccountDto,
  type AntigravityAccountsStatus,
  AntigravityApplyInputSchema,
  type AntigravityApplyOutput,
  AntigravityApplyOutputSchema,
  AntigravityApplyResultSchema,
  type AntigravityChangedEvent,
  type AntigravityNotificationDto,
  AntigravityNotificationPayloadSchema,
  type AntigravityQuotaEntryDto,
  type AntigravityRouteDto,
  type AntigravityRpcIssue,
  type AntigravityRpcScope,
  type AntigravitySettingsDto,
  AntigravityStateInputSchema,
  type AntigravityStateOutput,
  AntigravityStateOutputSchema,
  type AntigravityStateReset,
  type AntigravityStatusDto,
} from '../rpc/protocol.ts'
import { registerGaAuthMethods } from './auth.ts'
import type { GaLocalLogin } from './pool-login.ts'

// Overrides

/**
 * The host's request kinds for a model request, declared without the SDK so
 * the override types stay SDK-free. The binding below checks it equals the
 * SDK's `SessionRequestKind`.
 */
export type GaRequestKind = 'primary' | 'compaction' | 'title' | 'generate'

/**
 * Synchronous diagnostic that receives the AbortSignal handed to the
 * production raw sender. Its return type is `undefined`, not `void`, so an
 * async function (`Promise<undefined>`) is not assignable to it.
 */
export type ObserveRawSenderSignal = (signal: AbortSignal) => undefined

/**
 * The fixed fields of one Antigravity request envelope as it goes on the
 * wire. The shared request pipeline builds it; the sender only serializes it.
 */
export interface GaAgyEnvelope {
  readonly project: string
  readonly requestId: string
  readonly request: Readonly<Record<string, unknown>>
  readonly model: string
  readonly userAgent: 'antigravity'
  readonly requestType: 'agent'
}

export interface GaSendInput {
  readonly envelope: GaAgyEnvelope
  /** The access token sent in the Authorization header; no refresh token or expiry is available here. */
  readonly auth: { readonly access: string }
  /** One of the Antigravity endpoint origins, without a trailing path. */
  readonly endpoint: string
  readonly signal: AbortSignal
  readonly kind: GaRequestKind
}

/** Waits for the OAuth redirect carrying `expectedState`; resolves the code. */
export type GaWaitForOAuthCode = (
  expectedState: string,
  options?: { port?: number; timeoutMs?: number },
) => Promise<string>

/** How the account's provider metadata looked in the read. */
export type HarnessMetadataStatus =
  | 'present'
  | 'absent'
  | 'dropped-uncovered'
  | 'dropped-invalid'

/**
 * The account's access block. `unknown` when the metadata is absent or was
 * dropped, so a block cannot be ruled out; `invalid` when the flags are not
 * booleans or both blocks are set at once.
 */
export type HarnessAccessBlock =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'verification-required'
      readonly reason: 'validation-required' | 'other' | 'unrecorded'
    }
  | {
      readonly kind: 'ineligible'
      readonly reason: 'account-ineligible' | 'other' | 'unrecorded'
    }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'invalid' }

/**
 * One account as an out-of-process test harness observes it. It carries no
 * email, label, token, project id, identity, row id or credential epoch.
 */
export interface HarnessAccountObservation {
  readonly selector: string
  readonly position: number
  readonly enabled: boolean
  readonly usable: boolean
  readonly metadataStatus: HarnessMetadataStatus
  readonly accessBlock: HarnessAccessBlock
  /** Routing slots whose stored account reference is exactly this row's. */
  readonly currentFor: readonly ('active' | 'claude' | 'gemini')[]
  readonly cooldownUntil: number | null
}

/**
 * Diagnostic view of one `state` read, built from the same repository read
 * as the answer with the same `readSeq`.
 */
export interface HarnessAccountsObservation {
  readonly generation: string
  readonly readSeq: number
  readonly status:
    | 'ready'
    | 'pending-migration'
    | 'management-pending'
    | 'error'
  readonly accountsStatus: 'complete' | 'over-limit'
  readonly accounts: readonly HarnessAccountObservation[]
  /** Selectors that stopped working at this read. */
  readonly retiredSelectors: readonly string[]
}

/**
 * Synchronous diagnostic receiving each `state` read's observation. Like
 * `ObserveRawSenderSignal`, it returns `undefined` so an async function is
 * not assignable; a throw is ignored.
 */
export type ObserveAccountSnapshot = (
  observation: HarnessAccountsObservation,
) => undefined

/** Dependency overrides for tests; production passes none. */
export interface GaPluginOverrides {
  /**
   * Replaces the production raw sender. When given, the production sender is
   * never called, so `observeRawSenderSignal` is never invoked.
   */
  send?: (input: GaSendInput) => Promise<Response>
  /**
   * Observes the exact AbortSignal on the transport-options object that the
   * production raw sender receives. Called synchronously, never awaited; a
   * throw is ignored and cannot change the dispatch. Only the default sender
   * branch calls it.
   */
  observeRawSenderSignal?: ObserveRawSenderSignal
  /**
   * Receives a redacted observation of each `state` read, for test
   * harnesses that drive a real host. Absent in normal operation; the
   * location's services call it synchronously from the same read.
   */
  observeAccountSnapshot?: ObserveAccountSnapshot
  persistAccountPool?: typeof persistAccountPool
  refreshAccessToken?: typeof refreshAntigravityToken
  ensureProjectContext?: typeof ensureProjectContext
  loadManagedProject?: typeof loadManagedProject
  oauth?: {
    authorize?: typeof authorizeAntigravity
    exchange?: typeof exchangeAntigravity
    waitForCode?: GaWaitForOAuthCode
  }
  /** Transport for quota and model-list fetches. */
  quotaFetch?: NonNullable<FetchAvailableModelsOptions['fetchVia']>
}

// Raw request sender

/** Use the same body-idle budget as the other Antigravity hosts. */
export const GA_RAW_IDLE_TIMEOUT_MS = DEFAULT_AGY_IDLE_TIMEOUT_MS

/** The Antigravity streaming endpoint path appended to an endpoint origin. */
export const GA_STREAM_PATH = '/v1internal:streamGenerateContent?alt=sse'

export type GaRawSender = (input: GaSendInput) => Promise<Response>

/**
 * Choose the dispatch for one activation. With a `send` override, requests
 * go to it and the observer is never called. Otherwise each request builds
 * one transport-options object, hands its `signal` property to the observer
 * synchronously, and passes that same object to the unchanged production
 * sender. The observer cannot change the dispatch: its result is ignored
 * and a synchronous throw is swallowed.
 */
export function createGaRawSender(
  overrides: Pick<GaPluginOverrides, 'send' | 'observeRawSenderSignal'> = {},
): GaRawSender {
  const send = overrides.send
  if (send) return (input) => send(input)
  const observe = overrides.observeRawSenderSignal
  return (input) => {
    input.signal.throwIfAborted()
    const transportOptions = {
      signal: input.signal,
      idleTimeoutMs: GA_RAW_IDLE_TIMEOUT_MS,
    } satisfies AgyTransportOptions
    if (observe) {
      try {
        observe(transportOptions.signal)
      } catch {
        // A diagnostic failure must not change or delay the dispatch.
      }
    }
    return fetchWithAgyCliTransport(
      `${input.endpoint}${GA_STREAM_PATH}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${input.auth.access}`,
          'Content-Type': 'application/json',
          'Accept-Encoding': 'gzip',
          'User-Agent': buildAntigravityHarnessUserAgent(),
        },
        body: JSON.stringify(input.envelope),
      },
      transportOptions,
    )
  }
}

// Loopback bridge

/**
 * Native Google content requests the request hook may rewrite: POST to
 * `…/models/<id>:generateContent` or `…:streamGenerateContent`.
 */
export const GA_GOOGLE_CONTENT_PATH =
  /^\/[^?#]*\/models\/[^/:]+:(generateContent|streamGenerateContent)$/

const BRIDGE_HOST = '127.0.0.1'
/**
 * Job ids are lowercase RFC 4122 UUIDs. End-to-end tests that measure how the
 * host sends the rewritten request match its path against
 * `^/agy/[0-9a-f-]{36}$` (`packages/e2e-tests/docker/ga-loopback-request-contract.ts`),
 * so a different id format would no longer be recognised as a bridge job.
 */
const JOB_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const JOB_PATH_PATTERN = /^\/agy\/([^/]+)$/
/** A registered job the host never dispatched is dropped after this long. */
export const GA_UNCLAIMED_JOB_TTL_MS = 60_000

export function isGaGoogleContentRequest(request: Request): boolean {
  if (request.method !== 'POST') return false
  try {
    return GA_GOOGLE_CONTENT_PATH.test(new URL(request.url).pathname)
  } catch {
    return false
  }
}

/** What the request hook recorded about one Google request it rewrote. */
export interface GaBridgeJob {
  readonly sessionID: string
  /** Set only when the host supplied a parent session. */
  readonly parentSessionID: string | null
  readonly kind: GaRequestKind
  readonly modelID: string
  /**
   * The selected variant of a registered model, from the host's model
   * reference; `null` for the default variant and for title requests on
   * models this plugin did not register.
   */
  readonly variant: string | null
  /** The host's original request URL. */
  readonly url: string
  /** The host's original JSON body, unmodified. */
  readonly body: string
}

export interface GaJobContext {
  /**
   * Aborts when the host abandons the loopback request or the activation is
   * disposed. The executor passes it to `send`.
   */
  readonly signal: AbortSignal
  readonly send: GaRawSender
  /** Registers lazy success work for this job's flushed response head. */
  readonly onResponseHandoff?: (acknowledge: () => void) => void
}

/**
 * Runs one job: request transformation, account selection, retries and the
 * response adaptation to native Gemini SSE or JSON. The shared request
 * pipeline provides it. A thrown error before a Response exists becomes an
 * HTTP 502 answer; a Response body is streamed back unchanged.
 */
export type GaJobExecutor = (
  job: GaBridgeJob,
  context: GaJobContext,
) => Promise<Response>

export interface GaLoopbackBridge {
  readonly port: number
  /** `http://127.0.0.1:<port>` */
  readonly origin: string
  /**
   * Register a job and build its replacement request. The proxy guard runs
   * first, against the actual bridge URL; a refusal throws
   * `LoopbackProxyGuardError` and registers nothing. The replacement copies
   * no original header, has only `content-type: application/json`, body
   * `{}`, and the original request's AbortSignal.
   */
  rewrite(original: Request, job: GaBridgeJob, env: LoopbackProxyEnv): Request
  /**
   * For the host's `http.response` hook. When `request` is one of this
   * bridge's job requests, return a response whose body reads the original
   * bytes and then, if the upstream body failed after headers, fails with
   * the error the bridge captured for that job (the genuine upstream cause)
   * instead of ending. Any other request returns `null` and its response is
   * left alone.
   */
  adaptResponse(request: Request, response: Response): Response | null
  /** Jobs registered or running (diagnostics and tests). */
  pendingJobs(): number
  /** Read-only bridge-tracked response counts; no bodies, errors or credentials. */
  retainedResponses(): {
    unclaimed: number
    claimed: number
    failures: number
    timers: number
  }
  /**
   * Stop accepting connections, abort every running job, close every
   * socket, drain running readers and clear response ownership. Idempotent.
   */
  dispose(): Promise<void>
}

export interface GaLoopbackBridgeOptions {
  execute: GaJobExecutor
  send: GaRawSender
  /** Receives bridge failures; never request bodies or credentials. */
  onError?: (message: string) => void
}

/**
 * The shared executor answers an account wait or an expired sign-in with the
 * Google-shaped refusal that OpenCode 1 and Pi show. OpenCode 2 instead gets
 * the runner error body that Thalamus reads to show the run's state.
 */
async function gaRunnerRefusal(upstream: Response): Promise<Response> {
  const refusal = responseRefusal(upstream)
  if (!refusal || !ENGINE_REFUSALS[refusal.id].openCode2.runnerProviderCode)
    return upstream
  await upstream.body?.cancel().catch(() => {})
  return engineRefusalResponse(refusal.id, {}, 'openCode2')
}

/** The HTTP error answer for a terminal failure before upstream headers. */
export function gaPreHeaderFailureResponse(
  error: unknown,
  report: (diagnostic: string) => void = (message) =>
    stderrLogSink({ service: 'bridge', level: 'warn', message }),
): Response {
  if (error instanceof EngineRefusalError)
    return engineRefusalResponse(error.id, {}, 'openCode2')
  if (error instanceof AccountStoreBusyError)
    return engineRefusalResponse('busy_store', {}, 'openCode2')
  // Bridge plumbing can also throw before the engine owns a response. Keep
  // its validated HTTP metadata, but never turn upstream prose into UI text.
  const err = error as Record<string, unknown> | null
  const rawStatus =
    typeof err?.statusCode === 'number' && Number.isSafeInteger(err.statusCode)
      ? err.statusCode
      : err?.status
  const rpcStatuses: Readonly<Record<number, string>> = {
    400: 'INVALID_ARGUMENT',
    401: 'UNAUTHENTICATED',
    403: 'PERMISSION_DENIED',
    404: 'NOT_FOUND',
    412: 'FAILED_PRECONDITION',
    429: 'RESOURCE_EXHAUSTED',
    502: 'UNAVAILABLE',
    503: 'UNAVAILABLE',
    504: 'UNAVAILABLE',
  }
  const status =
    typeof rawStatus === 'number' && rpcStatuses[rawStatus] ? rawStatus : 502
  const rawMessage = typeof err?.message === 'string' ? err.message : undefined
  const retry = resolveRetryMetadata({
    details: err?.details,
    message: rawMessage,
    status,
    headers: err?.headers as Parameters<
      typeof resolveRetryMetadata
    >[0]['headers'],
    retryAfterMs: err?.retryAfterMs,
    resetAfterMs: err?.resetAfterMs,
    retryAfterSeconds: err?.retryAfterSeconds,
    allowZero: true,
  })
  const upstream = isUpstreamFailure(error)
  const message = upstream
    ? ENGINE_REFUSALS[
        rawStatus === undefined ? 'transport_error' : 'upstream_http'
      ].text
    : gaHostFailure(error, report).message
  if (upstream)
    report(redactCredentialText(rawMessage ?? 'Antigravity transport failure'))
  if (status === 429 && !(error instanceof HostRefusalError))
    return engineRefusalResponse(
      'quota_exhausted',
      { resetAfterMs: retry?.delayMs },
      'openCode2',
    )
  return new Response(
    JSON.stringify({
      error: { code: status, message, status: rpcStatuses[status] },
    }),
    {
      status,
      headers: {
        'content-type': 'application/json',
        'x-should-retry': 'false',
        ...(retry ? deriveRetryHeaderPairFromMs(retry.delayMs) : {}),
      },
    },
  )
}

export async function startGaLoopbackBridge(
  options: GaLoopbackBridgeOptions,
): Promise<GaLoopbackBridge> {
  const queued = new Map<string, { job: GaBridgeJob; release: () => void }>()
  const running = new Set<AbortController>()
  const reads = new Set<Promise<void>>()
  const sockets = new Set<Socket>()
  interface ResponseLifetime {
    id: string
    failure: Error | undefined
    claimed: boolean
    released: boolean
    reference?: WeakRef<ResponseLifetime>
  }
  // Responses not yet wrapped by adaptResponse stay in this map with a bounded
  // hold after completion. Once wrapped, the body's closure keeps the upstream
  // Error available to slow readers without an expiring global error record.
  const unclaimed = new Map<
    string,
    { state: ResponseLifetime; timer?: ReturnType<typeof setTimeout> }
  >()
  // Weak references let disposal detach its bookkeeping without keeping
  // abandoned response bodies (and their errors) alive.
  const lifetimes = new Set<WeakRef<ResponseLifetime>>()
  const finalized = new FinalizationRegistry<WeakRef<ResponseLifetime>>(
    (reference) => lifetimes.delete(reference),
  )
  const release = (state: ResponseLifetime, discardFailure = true): void => {
    state.released = true
    if (discardFailure) state.failure = undefined
    const entry = unclaimed.get(state.id)
    if (entry?.state === state) {
      clearTimeout(entry.timer)
      unclaimed.delete(state.id)
    }
    if (state.reference) lifetimes.delete(state.reference)
    finalized.unregister(state)
  }
  const takeFailure = (state: ResponseLifetime): Error | undefined => {
    const failure = state.failure
    release(state)
    return failure
  }
  let closing = false
  let disposal: Promise<void> | null = null
  const report = (message: string): void => {
    try {
      options.onError?.(message)
    } catch {
      // Reporting is best-effort.
    }
  }

  const server: Server = createServer((request, response) => {
    const pending = handle(request, response).catch((error) => {
      report(`bridge request failed: ${errorMessage(error)}`)
      if (!response.headersSent) {
        writeResponseHead(response, 500, 'application/json')
        response.end(JSON.stringify({ error: { message: 'bridge failure' } }))
      } else {
        response.destroy()
      }
    })
    reads.add(pending)
    void pending.finally(() => reads.delete(pending))
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })

  const handle = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const match = JOB_PATH_PATTERN.exec(
      new URL(request.url ?? '/', 'http://bridge').pathname,
    )
    const candidate = match?.[1]
    const id =
      candidate !== undefined && isGaJobId(candidate) ? candidate : null
    const entry = id ? queued.get(id) : undefined
    // The body is always `{}`; read and ignore it so the socket stays usable.
    request.resume()
    if (request.method !== 'POST' || !id || !entry || closing) {
      writeResponseHead(response, 404, 'application/json')
      response.end(JSON.stringify({ error: { message: 'unknown job' } }))
      return
    }
    // A job runs at most once.
    entry.release()

    const state: ResponseLifetime = {
      id,
      failure: undefined,
      claimed: false,
      released: false,
    }
    const reference = new WeakRef(state)
    state.reference = reference
    lifetimes.add(reference)
    finalized.register(state, reference, state)
    unclaimed.set(id, { state })

    const controller = new AbortController()
    running.add(controller)
    response.once('close', () => {
      if (!response.writableFinished) {
        controller.abort(new Error('The host closed the loopback request'))
      }
    })
    try {
      let upstream: Response
      let acknowledge: (() => void) | undefined
      try {
        upstream = await options.execute(entry.job, {
          signal: controller.signal,
          send: async (...args) => {
            try {
              return await options.send(...args)
            } catch (error) {
              throw markUpstreamFailure(error)
            }
          },
          onResponseHandoff: (callback) => {
            acknowledge = callback
          },
        })
      } catch (error) {
        acknowledge = undefined
        upstream = gaPreHeaderFailureResponse(error, report)
      }
      upstream = await gaRunnerRefusal(upstream)
      await pipeResponse(
        upstream,
        response,
        (error) => {
          // An adapted body owns its error even while disposal drains its reader.
          // Unadapted jobs must not create retained failures after closing starts.
          if (!state.released && (state.claimed || !closing))
            state.failure =
              error instanceof EngineRefusalError
                ? error
                : new EngineRefusalError('transport_error')
          if (!(error instanceof EngineRefusalError))
            report(redactCredentialText(error.message))
        },
        () => {
          if (!response.destroyed && !controller.signal.aborted && !closing) {
            const callback = acknowledge
            acknowledge = undefined
            callback?.()
          }
        },
      )
    } finally {
      running.delete(controller)
      if (!closing && !state.claimed && !state.released) {
        const entry = unclaimed.get(id)
        if (entry) {
          entry.timer = setTimeout(
            () => release(state),
            GA_UNCLAIMED_JOB_TTL_MS,
          )
          entry.timer.unref?.()
        }
      }
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, BRIDGE_HOST, () => {
      server.off('error', reject)
      resolve()
    })
  })
  // The bridge must never be what keeps an idle host process alive.
  server.unref()
  const address = server.address() as AddressInfo
  const origin = `http://${BRIDGE_HOST}:${address.port}`

  return {
    port: address.port,
    origin,
    rewrite(original, job, env) {
      if (closing) throw new Error('The Antigravity bridge is disposed')
      const signal = original.signal
      signal.throwIfAborted()
      const id = randomUUID()
      const target = `${origin}/agy/${id}`
      assertLoopbackProxyGuard({ env, target })
      const rewritten = new Request(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal,
      })
      const release = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', release)
        queued.delete(id)
      }
      const timer = setTimeout(release, GA_UNCLAIMED_JOB_TTL_MS)
      timer.unref?.()
      queued.set(id, { job, release })
      signal.addEventListener('abort', release, { once: true })
      return rewritten
    },
    adaptResponse(request, response) {
      let url: URL
      try {
        url = new URL(request.url)
      } catch {
        return null
      }
      if (url.origin !== origin) return null
      const candidate = JOB_PATH_PATTERN.exec(url.pathname)?.[1]
      if (candidate === undefined || !isGaJobId(candidate)) return null
      const id = candidate
      const source = response.body
      if (!source) return null
      const reader = source.getReader()
      const entry = unclaimed.get(id)
      const state: ResponseLifetime = entry?.state ?? {
        id,
        failure: undefined,
        claimed: false,
        released: true,
      }
      state.claimed = true
      clearTimeout(entry?.timer)
      unclaimed.delete(id)
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (done) {
              // The bridge ends a failed job's loopback body cleanly after
              // its last byte and records the failure first, so the end of
              // the body is where the genuine error is delivered.
              const failure = takeFailure(state)
              reader.releaseLock()
              if (request.signal.aborted)
                controller.error(callerAbortReason(request.signal))
              else if (failure) controller.error(failure)
              else controller.close()
              return
            }
            controller.enqueue(value)
          } catch (error) {
            const failure = takeFailure(state)
            controller.error(
              request.signal.aborted
                ? callerAbortReason(request.signal)
                : (failure ?? error),
            )
            reader.releaseLock()
          }
        },
        async cancel(reason) {
          release(state)
          try {
            await reader.cancel(reason)
          } finally {
            reader.releaseLock()
          }
        },
      })
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    },
    pendingJobs: () => queued.size + running.size,
    retainedResponses() {
      let claimed = 0
      let failures = 0
      let timers = 0
      for (const reference of lifetimes) {
        const state = reference.deref()
        if (!state || state.released) continue
        if (state.claimed) claimed++
        if (state.failure) failures++
      }
      for (const entry of unclaimed.values()) {
        if (entry.timer) timers++
      }
      return { unclaimed: unclaimed.size, claimed, failures, timers }
    },
    dispose() {
      if (!disposal) {
        closing = true
        disposal = (async () => {
          for (const entry of queued.values()) entry.release()
          const closed = new Promise<void>((resolve) => {
            server.close(() => resolve())
          })
          for (const controller of running) {
            controller.abort(new EngineRefusalError('cancelled'))
          }
          for (const socket of sockets) socket.destroy()
          await Promise.allSettled([...reads])
          await closed
          for (const reference of lifetimes) {
            const state = reference.deref()
            // Detach every bridge owner, but leave an adapted body's terminal
            // error in its own closure until EOF, cancellation or collection.
            if (state) release(state, !state.claimed)
          }
          lifetimes.clear()
          unclaimed.clear()
        })()
      }
      return disposal
    },
  }
}

/** Accept only job IDs produced by request rewrite. */
export function isGaJobId(value: string): boolean {
  return JOB_ID_PATTERN.test(value)
}

export { collectForwardedHeaders }

function writeResponseHead(
  response: ServerResponse,
  status: number,
  contentType: string,
  extraHeaders?: Record<string, string>,
): void {
  response.writeHead(status, {
    'content-type': contentType,
    'cache-control': 'no-cache',
    ...extraHeaders,
  })
}

/**
 * Stream a Response to the loopback client. Bytes pass through unchanged,
 * except that an event stream ending without its final blank line gets one,
 * so the host's SSE reader sees the last frame.
 *
 * Deterministic refusals are native Google error events. When a transport
 * error cuts the body off, the failure is handed to `onFailure` first,
 * and then the loopback response is ended normally: the status, the headers
 * and every byte already written still reach the host. The job's
 * `http.response` adapter turns that end into the genuine error, so the host
 * receives the real content followed by the original failure, and never a
 * fabricated success. Setup registers that adapter before the request hook,
 * so every rewritten job has it.
 *
 * The response is not destroyed on failure. Bun's `ServerResponse` calls a
 * write's callback while the bytes are still in the response's own buffer
 * (its `writableLength` has not dropped yet), and destroying it then
 * discards those bytes and the unsent headers. The host's fetch would then
 * fail with a connection reset before any response exists, and its
 * `http.response` hook would never run.
 */
async function pipeResponse(
  upstream: Response,
  response: ServerResponse,
  onFailure: (error: Error) => void,
  onHandoff: () => void,
): Promise<void> {
  const contentType =
    upstream.headers.get('content-type') ?? 'application/octet-stream'
  if (response.destroyed) {
    await upstream.body?.cancel().catch(() => {})
    return
  }
  const extraHeaders = collectForwardedHeaders(upstream.headers)
  // Only owned requests become bridge jobs. The executor has already handled
  // retries; OpenCode's session.generate retry loop skips the retry hook.
  if (upstream.status >= 400) extraHeaders['x-should-retry'] = 'false'
  writeResponseHead(response, upstream.status, contentType, extraHeaders)
  response.flushHeaders()
  onHandoff()
  if (!upstream.body) {
    response.end()
    return
  }
  const eventStream = contentType.startsWith('text/event-stream')
  const reader = upstream.body.getReader()
  let tail = ''
  let wroteAny = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength === 0) continue
      wroteAny = true
      if (eventStream) {
        tail = (tail + Buffer.from(value).toString('latin1')).slice(-2)
      }
      if (response.destroyed) {
        await reader.cancel().catch(() => {})
        return
      }
      if (!response.write(value) && !response.destroyed) {
        await new Promise<void>((resolve) => {
          const resume = () => {
            response.off('drain', resume)
            response.off('close', resume)
            resolve()
          }
          response.once('drain', resume)
          response.once('close', resume)
        })
      }
      if (response.destroyed) {
        await reader.cancel().catch(() => {})
        return
      }
    }
  } catch (caught) {
    const error = caught instanceof Error ? caught : new Error(String(caught))
    if (
      eventStream &&
      error instanceof EngineRefusalError &&
      error.id !== 'cancelled' &&
      (error instanceof InvalidOutputResendFailure ||
        (error.id !== 'transport_error' && error.id !== 'deadline'))
    ) {
      // OpenCode maps a socket read error to a retryable transport failure.
      // A Google error event with a client status is a final provider refusal.
      if (wroteAny && tail !== '\n\n')
        response.write(tail.endsWith('\n') ? '\n' : '\n\n')
      response.end(
        `data: ${JSON.stringify({
          error: {
            code: 400,
            status: 'INVALID_ARGUMENT',
            message: error.message,
          },
        })}\n\n`,
      )
      return
    }
    // Preserve the native read-failure path for a genuine stream cut-off.
    // The captured upstream body error is recorded before the loopback body
    // ends, so the job's `http.response` hook adapter (`adaptResponse`) finds
    // it when the host reads the end of the body and fails the read with it.
    onFailure(error)
    response.end()
    return
  } finally {
    reader.releaseLock()
  }
  if (eventStream && wroteAny && tail !== '\n\n') {
    response.write(tail.endsWith('\n') ? '\n' : '\n\n')
  }
  response.end()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// Setup context check

/** Context capabilities setup requires, by property path. */
export const GA_REQUIRED_CONTEXT_CAPABILITIES = [
  'location.directory',
  'session.hook',
  'rpc.register',
  'provider.transform',
  'command.transform',
] as const

export class GaSetupContextError extends Error {
  override readonly name = 'GaSetupContextError'
  constructor(readonly missing: readonly string[]) {
    super(
      `OpenCode GA plugin context is missing: ${missing.join(', ')}. ` +
        'The Antigravity GA plugin cannot start in this host.',
    )
  }
}

/**
 * Validate host setup capabilities before allocating resources. Only
 * `session` and `location` are read before deciding:
 * - neither present: `'legacy'`, an OpenCode 1 core loader; setup returns
 *   `undefined` with no side effect;
 * - exactly one present, or both with a required capability missing: throws
 *   `GaSetupContextError` naming what is missing;
 * - otherwise `'ga'`.
 */
export function classifyGaSetupContext(context: object): 'legacy' | 'ga' {
  const record = context as Record<string, unknown>
  const session = record.session
  const location = record.location
  if (session === undefined && location === undefined) return 'legacy'
  const missing: string[] = []
  if (!isObject(location) || typeof location.directory !== 'string') {
    missing.push('location.directory')
  }
  if (!isObject(session) || typeof session.hook !== 'function') {
    missing.push('session.hook')
  }
  if (session !== undefined && location !== undefined && missing.length === 0) {
    const rpc = record.rpc
    if (
      (!isObject(rpc) && typeof rpc !== 'function') ||
      typeof Reflect.get(rpc, 'register') !== 'function'
    ) {
      missing.push('rpc.register')
    }
    const provider = record.provider
    if (!isObject(provider) || typeof provider.transform !== 'function') {
      missing.push('provider.transform')
    }
    const command = record.command
    if (!isObject(command) || typeof command.transform !== 'function') {
      missing.push('command.transform')
    }
  }
  if (missing.length > 0) throw new GaSetupContextError(missing)
  return 'ga'
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

// RPC store per activation

/**
 * A new opaque generation token. Each activation gets its own, so a client
 * still holding an older activation's token is detected and reset.
 */
export function createGaGeneration(): string {
  return `g-${randomUUID()}`
}

/**
 * Read side of one location's state, supplied by the location's services.
 * Rows are the sidebar projection's input; the activation redacts them with
 * `redactAccountForSidebar`, so raw account records never reach a client.
 */
export interface GaStateSource {
  /**
   * One snapshot for one `state` call, from a single repository read. The
   * source serializes its reads per activation, so `readSeq` increases in
   * the order the answers are built. `signal` aborts when the activation is
   * disposed or the client gives up; an aborted read must not change the
   * source's selector registry.
   */
  read(input: {
    readonly scope: AntigravityRpcScope
    readonly signal: AbortSignal
  }): Promise<GaStateRead>
}

/** The accounts of one read: the whole roster, or only its size. */
export type GaAccountsRead =
  | {
      readonly kind: 'complete'
      /** At most `ANTIGRAVITY_RPC_LIMITS.accounts` rows, in roster order. */
      readonly rows: readonly {
        readonly selector: string
        readonly row: SidebarAccountRedactionInput
      }[]
    }
  /** The roster is larger than the limit; no selectors were issued. */
  | { readonly kind: 'over-limit'; readonly count: number }

export interface GaStateRead {
  /** Strictly increasing per activation; sent to the client unchanged. */
  readonly readSeq: number
  readonly accounts: GaAccountsRead
  /** The requesting session's route; `null` for the sessionless scope. */
  readonly route: SidebarRoutingEntry | null
  readonly status: AntigravityStatusDto
  /** Read from the same location's runtime after the repository read. */
  readonly settings: AntigravitySettingsDto
}

/**
 * One Antigravity menu action for this location's command service.
 * `request` has passed the `parseApplyRequest` of the same
 * `@cortexkit/common-auth/commands` module the location's menu was built
 * with; for a session scope its `sessionId` was set from the GA apply
 * input's scope.
 */
export interface GaApplyRequest {
  readonly request: CommandApplyRequest
  readonly scope: AntigravityRpcScope
  /**
   * Aborts when the activation is disposed. The service must not start new
   * effects once it aborts.
   */
  readonly signal: AbortSignal
}

/**
 * The per-location command service: it runs one action through this
 * location's Antigravity menu and returns the menu's answer. The activation
 * that owns this location's generation validates the answer before it
 * reaches a client.
 */
export interface GaCommandService {
  apply(request: GaApplyRequest): Promise<CommandApplyResult>
}

/**
 * Opens the Antigravity menu for the native `/antigravity` command: the
 * location's menu is built for `scope` and queued there as a notification,
 * which the client pulls with its next `state` request.
 */
export interface GaMenuOpener {
  open(input: {
    readonly scope: AntigravityRpcScope
    /** Aborts when the activation is disposed. */
    readonly signal: AbortSignal
  }): Promise<void>
}

export interface GaRpcActivationOptions {
  state: GaStateSource
  commands: GaCommandService
  /**
   * `parseApplyRequest` of the `@cortexkit/common-auth/commands` module
   * the location's Antigravity menu was built with. Every GA apply request
   * passes it after the wire schema, so the menu receives only what that
   * module itself accepts.
   */
  parseApplyRequest: (value: unknown) => CommandApplyRequest | undefined
  /** Defaults to `createGaGeneration()`. */
  generation?: string
  /** Called after a notification is queued, e.g. to emit `changed`. */
  onChanged?: (event: AntigravityChangedEvent) => void
  now?: () => number
  /** Notifications retained per scope before the oldest are evicted. */
  notificationsPerScope?: number
  /** Scopes retained before the least recently used is forgotten. */
  maxScopes?: number
}

/** Raised for input that fails the portable schema; carries no input value. */
export class GaRpcInputError extends Error {
  override readonly name = 'GaRpcInputError'
  constructor(readonly issues: readonly AntigravityRpcIssue[]) {
    super(
      `Invalid Antigravity RPC input: ${issues
        .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
        .join('; ')}`,
    )
  }
}

/** Raised when a collaborator produced a value that fails the contract. */
export class GaRpcContractError extends Error {
  override readonly name = 'GaRpcContractError'
}

/** Account state and RPC handlers belong to this location activation. */
export interface GaRpcActivation {
  readonly generation: string
  /**
   * The two RPC handlers, taking raw (unvalidated) input and the host call's
   * abort signal.
   */
  readonly handlers: {
    state(input: unknown, signal?: AbortSignal): Promise<AntigravityStateOutput>
    apply(input: unknown, signal?: AbortSignal): Promise<AntigravityApplyOutput>
  }
  /**
   * Queue a notification (the Antigravity menu payload, or a toast) in one
   * scope and return its cursor. A payload that fails the wire contract is
   * refused with `GaRpcContractError`. After disposal it does nothing and
   * returns `null`.
   */
  notify(
    scope: AntigravityRpcScope,
    payload: RpcNotificationPayload,
  ): number | null
  /** Whether a client pulled this scope's state within the last 3 s. */
  isConnected(scope: AntigravityRpcScope): boolean
  readonly disposed: boolean
  /**
   * Stop serving: later calls answer `disposed`, running state reads and
   * applies are aborted and awaited, and queued notifications are
   * discarded. Idempotent.
   */
  dispose(): Promise<void>
}

const CONNECTION_TTL_MS = 3_000
const DEFAULT_NOTIFICATIONS_PER_SCOPE = 100
const DEFAULT_MAX_SCOPES = 256

interface ScopeQueue {
  readonly id: string
  /** Last cursor issued in this scope; 0 before the first. */
  lastIssued: number
  /** Highest cursor evicted unacknowledged; 0 when none. */
  evictedThrough: number
  notifications: AntigravityNotificationDto[]
  lastPullAt: number
}

function scopeKey(scope: AntigravityRpcScope): string {
  return scope.kind === 'session' ? `session:${scope.sessionID}` : 'sessionless'
}

function routeDto(
  entry: SidebarRoutingEntry | null,
): AntigravityRouteDto | null {
  if (!entry) return null
  return {
    accountId: entry.accountId,
    modelFamily: entry.modelFamily,
    headerStyle: entry.headerStyle,
    strategy: entry.strategy ?? null,
    updatedAt: entry.updatedAt,
  }
}

/** Sidebar optionals must be omitted, not sent as own undefined JSON fields. */
function omitUndefinedFields<T>(value: T): T {
  if (Array.isArray(value)) return value.map(omitUndefinedFields) as T
  if (value === null || typeof value !== 'object') return value
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, field]) => field !== undefined)
      .map(([key, field]) => [key, omitUndefinedFields(field)]),
  ) as T
}

export function createGaRpcActivation(
  options: GaRpcActivationOptions,
): GaRpcActivation {
  const generation = options.generation ?? createGaGeneration()
  const now = options.now ?? Date.now
  const perScope =
    options.notificationsPerScope ?? DEFAULT_NOTIFICATIONS_PER_SCOPE
  const maxScopes = options.maxScopes ?? DEFAULT_MAX_SCOPES
  const scopes = new Map<string, ScopeQueue>()
  const running = new Set<{
    controller: AbortController
    done: Promise<unknown>
  }>()
  let lastReadSeq = 0
  let disposed = false
  let disposal: Promise<void> | null = null

  const disposedOutput = () =>
    ({
      version: ANTIGRAVITY_RPC_VERSION,
      kind: 'disposed',
      generation,
    }) as const

  const queueFor = (scope: AntigravityRpcScope): ScopeQueue => {
    const key = scopeKey(scope)
    let queue = scopes.get(key)
    if (queue) {
      // Refresh recency so the least recently used scope is evicted first.
      scopes.delete(key)
    } else {
      queue = {
        id: randomUUID(),
        lastIssued: 0,
        evictedThrough: 0,
        notifications: [],
        lastPullAt: 0,
      }
    }
    scopes.set(key, queue)
    while (scopes.size > maxScopes) {
      const oldest = scopes.keys().next().value
      if (oldest === undefined) break
      scopes.delete(oldest)
    }
    return queue
  }

  /**
   * Run one collaborator call that disposal aborts and waits for. The host
   * call's own signal is forwarded, so a client that leaves aborts it too.
   */
  const track = async <T>(
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const controller = new AbortController()
    const forward = () => controller.abort(new EngineRefusalError('cancelled'))
    if (signal?.aborted) forward()
    else signal?.addEventListener('abort', forward, { once: true })
    const done = run(controller.signal)
    const entry = { controller, done }
    running.add(entry)
    try {
      return await done
    } finally {
      running.delete(entry)
      signal?.removeEventListener('abort', forward)
    }
  }

  const accountsDto = (
    accounts: GaAccountsRead,
  ): {
    accountsStatus: AntigravityAccountsStatus
    accounts: AntigravityAccountDto[]
  } => {
    if (accounts.kind === 'over-limit') {
      return {
        accountsStatus: {
          kind: 'over-limit',
          count: accounts.count,
          limit: ANTIGRAVITY_RPC_LIMITS.accounts,
        },
        accounts: [],
      }
    }
    // A complete read longer than the wire limit would have to be shortened;
    // the source must report it as over the limit instead.
    if (accounts.rows.length > ANTIGRAVITY_RPC_LIMITS.accounts) {
      throw new GaRpcContractError(
        'State source returned more accounts than the limit',
      )
    }
    return {
      accountsStatus: { kind: 'complete' },
      accounts: accounts.rows.map(({ selector, row }) => ({
        selector,
        ...gaAccountFields(redactAccountForSidebar(row)),
      })),
    }
  }

  /**
   * The sidebar file carries email and unrounded fractions for owner-only
   * machine readers. The GA client renders, so it receives only the
   * contract's display fields.
   */
  const gaAccountFields = (
    account: ReturnType<typeof redactAccountForSidebar>,
  ) => {
    const { email: _email, quota, ...rest } = account
    const entry = (
      value: (typeof quota)[keyof typeof quota],
    ): AntigravityQuotaEntryDto | undefined => {
      if (value === undefined) return undefined
      const { remainingFraction: _fraction, windows, ...fields } = value
      return windows === undefined
        ? fields
        : {
            ...fields,
            windows: windows.map(
              ({ remainingFraction: _windowFraction, ...window }) => window,
            ),
          }
    }
    const gemini = entry(quota.gemini)
    const nonGemini = entry(quota['non-gemini'])
    const argon = entry(quota['gemini-argon'])
    return omitUndefinedFields({
      ...rest,
      quota: {
        ...(gemini ? { gemini } : {}),
        ...(nonGemini ? { 'non-gemini': nonGemini } : {}),
        // Carried only when the account reports the Argon pool, so other
        // accounts answer byte-identical to before.
        ...(argon ? { 'gemini-argon': argon } : {}),
      },
    })
  }

  const state = async (
    input: unknown,
    signal?: AbortSignal,
  ): Promise<AntigravityStateOutput> => {
    const parsed = AntigravityStateInputSchema.parse(input)
    if (!parsed.ok) throw new GaRpcInputError(parsed.issues)
    if (disposed) return disposedOutput()
    const request = parsed.value
    let read: GaStateRead
    try {
      read = await track(signal, (readSignal) =>
        options.state.read({ scope: request.scope, signal: readSignal }),
      )
    } catch (error) {
      if (disposed) return disposedOutput()
      throw error
    }
    // A read that finishes after disposal is not reported.
    if (disposed) return disposedOutput()
    if (!Number.isSafeInteger(read.readSeq) || read.readSeq <= lastReadSeq) {
      throw new GaRpcContractError('State source returned a stale readSeq')
    }
    lastReadSeq = read.readSeq
    const queue = queueFor(request.scope)
    queue.lastPullAt = now()

    let reset: AntigravityStateReset | null = null
    if (request.generation === null) reset = 'initial'
    else if (request.generation !== generation) reset = 'generation-changed'
    else if (
      request.queueID !== undefined &&
      request.queueID !== queue.id &&
      (request.queueID !== null || request.cursor !== 0)
    )
      reset = 'queue-changed'
    else if (request.cursor > queue.lastIssued) reset = 'cursor-ahead'
    const acknowledged = reset === null ? request.cursor : 0

    // Acknowledged notifications are no longer retained.
    queue.notifications = queue.notifications.filter(
      (notification) => notification.cursor > acknowledged,
    )
    const delivered = queue.notifications.slice(
      0,
      ANTIGRAVITY_RPC_LIMITS.notificationsPerState,
    )
    const last = delivered.at(-1)
    const cursor = last
      ? last.cursor
      : Math.max(acknowledged, queue.evictedThrough)
    const claustrum = await loadCommonAuthClaustrum()
    const output: AntigravityStateOutput = {
      ...(claustrum.hasVaultHost()
        ? { vaultHostStatus: claustrum.VAULT_HOST_STATUS }
        : {}),
      version: ANTIGRAVITY_RPC_VERSION,
      kind: 'snapshot',
      generation,
      scope: request.scope,
      reset,
      cursor,
      ...(request.queueID !== undefined ? { queueID: queue.id } : {}),
      dropped: Math.max(0, queue.evictedThrough - acknowledged),
      more: queue.notifications.length > delivered.length,
      notifications: delivered,
      readSeq: read.readSeq,
      ...accountsDto(read.accounts),
      route: request.scope.kind === 'session' ? routeDto(read.route) : null,
      status: read.status,
      settings: read.settings,
    }
    const checked = AntigravityStateOutputSchema.parse(output)
    if (!checked.ok) {
      throw new GaRpcContractError('State source produced an invalid snapshot')
    }
    return output
  }

  const apply = async (
    input: unknown,
    signal?: AbortSignal,
  ): Promise<AntigravityApplyOutput> => {
    const parsed = AntigravityApplyInputSchema.parse(input)
    if (!parsed.ok) throw new GaRpcInputError(parsed.issues)
    if (disposed) return disposedOutput()
    const request = parsed.value
    if (request.generation !== generation) {
      return {
        version: ANTIGRAVITY_RPC_VERSION,
        kind: 'stale-generation',
        generation,
      }
    }
    const menuRequest = options.parseApplyRequest({
      ...request.request,
      ...(request.scope.kind === 'session'
        ? { sessionId: request.scope.sessionID }
        : {}),
    })
    if (!menuRequest) {
      throw new GaRpcInputError([
        { path: ['request'], message: 'not a menu action the menu accepts' },
      ])
    }
    let result: CommandApplyResult
    try {
      result = await track(signal, (applySignal) =>
        options.commands.apply({
          request: menuRequest,
          scope: request.scope,
          signal: applySignal,
        }),
      )
    } catch (error) {
      if (disposed) return disposedOutput()
      throw error
    }
    // A completion that arrives after disposal is not reported as applied.
    if (disposed) return disposedOutput()
    const checked = AntigravityApplyResultSchema.parse(result)
    if (!checked.ok || result.command !== ANTIGRAVITY_MENU_COMMAND_NAME) {
      throw new GaRpcContractError(
        'Command service produced a result that is not a menu answer',
      )
    }
    const output: AntigravityApplyOutput = {
      version: ANTIGRAVITY_RPC_VERSION,
      kind: 'applied',
      generation,
      scope: request.scope,
      result,
    }
    if (!AntigravityApplyOutputSchema.parse(output).ok) {
      throw new GaRpcContractError('Apply output failed the contract')
    }
    return output
  }

  return {
    generation,
    handlers: { state, apply },
    notify(scope, payload) {
      if (disposed) return null
      if (!AntigravityNotificationPayloadSchema.parse(payload).ok) {
        throw new GaRpcContractError('Notification payload failed the contract')
      }
      const queue = queueFor(scope)
      queue.lastIssued += 1
      const cursor = queue.lastIssued
      queue.notifications.push({ cursor, payload })
      while (queue.notifications.length > perScope) {
        const evicted = queue.notifications.shift()
        if (evicted) queue.evictedThrough = evicted.cursor
      }
      try {
        options.onChanged?.({ version: ANTIGRAVITY_RPC_VERSION, generation })
      } catch {
        // The event is a wake-up hint; clients still pull on their timer.
      }
      return cursor
    },
    isConnected(scope) {
      if (disposed) return false
      const queue = scopes.get(scopeKey(scope))
      return (
        queue !== undefined &&
        queue.lastPullAt > 0 &&
        now() - queue.lastPullAt < CONNECTION_TTL_MS
      )
    },
    get disposed() {
      return disposed
    },
    dispose() {
      if (!disposal) {
        disposed = true
        disposal = (async () => {
          scopes.clear()
          const pending = [...running]
          for (const entry of pending) {
            entry.controller.abort(
              new Error('The Antigravity activation was disposed'),
            )
          }
          await Promise.allSettled(pending.map((entry) => entry.done))
        })()
      }
      return disposal
    },
  }
}

// Host binding

/** The plugin id this adapter registers with the host. */
export const GA_PLUGIN_ID = 'cortexkit.antigravity-auth'

/** The host provider whose requests the hooks handle. */
export const GA_PROVIDER_ID = 'google'

// OpenCode 2 uses `default` to mean that no explicit thinking variant is selected.
const GA_HOST_DEFAULT_VARIANT = 'default'

// Compile-time guard: the SDK-free kind union must equal the host's.
type SameType<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const REQUEST_KIND_MATCHES_HOST: SameType<GaRequestKind, SessionRequestKind> =
  true
void REQUEST_KIND_MATCHES_HOST

/** Session headers the host sets on a model request. */
const PARENT_SESSION_HEADERS = [
  'x-opencode-parent-session-id',
  'x-parent-session-id',
] as const

// Like the sidebar poll, the request hook cannot wait indefinitely for the host.
const GA_PARENT_SESSION_LOOKUP_DEADLINE_MS = 10_000

/**
 * What the location runtime needs from the account service: the quota
 * snapshot store (in memory for an OpenCode 2 location) and the functions
 * that use credentials to fetch quota, look up the plan tier and refresh
 * tokens.
 */
export type GaRuntimeCollaborators = Omit<
  LocationRuntimeOptions,
  'directory' | 'logSink'
>

/** What a location's services serve once the runtime is built. */
export interface GaServingServices {
  /** Runs one bridged request: transformation, account rotation, retries. */
  readonly execute: GaJobExecutor
  /** Accounts, routes and status for the RPC `state` method. */
  readonly state: GaStateSource
  /**
   * Applies Antigravity menu actions for the RPC `apply` method and opens
   * the menu for the native `/antigravity` command.
   */
  readonly commands: GaCommandService & GaMenuOpener
}

/**
 * One activation's request, account and command services. The shared
 * request pipeline, account integration and command modules implement it;
 * `setupGaActivation` decides when they start and stop.
 */
export interface GaLocationServices {
  readonly runtime: GaRuntimeCollaborators
  /** Rechecks local authority and persists logins using this location's own repository. */
  readonly localLogin?: GaLocalLogin
  /**
   * Start serving on the built runtime. `notify` and `isConnected` belong to
   * this activation's RPC store, for opening the Antigravity menu and toasts.
   */
  start(input: {
    readonly runtime: LocationRuntime
    /** This activation's generation, for diagnostics the services emit. */
    readonly generation: string
    readonly send: GaRawSender
    readonly notify: GaRpcActivation['notify']
    readonly isConnected: GaRpcActivation['isConnected']
  }): Promise<GaServingServices>
  /** Release the services' own resources. Called after hooks and RPC stop. */
  dispose(): Promise<void>
}

/** Builds one activation's services for a host-owned location directory. */
export type GaLocationServicesFactory = (input: {
  readonly directory: string
  readonly overrides: GaPluginOverrides
  readonly connections?: Pick<
    Plugin.Context['integration']['connection'],
    'active' | 'resolve'
  >
}) => Promise<GaLocationServices>

/**
 * The fields the request hook reads and writes. The host's
 * `SessionHttpRequest` is passed in directly; `request` is the one field the
 * hook may replace.
 */
export interface GaHttpRequestEvent {
  readonly sessionID: string
  readonly kind: GaRequestKind
  readonly model: {
    readonly id: string
    readonly providerID: string
    readonly variant?: string | undefined
  }
  request: Request
}

/** The fields the response hook reads and writes (`SessionHttpResponse`). */
export interface GaHttpResponseEvent {
  readonly request: Request
  response: Response
}

/** The fields the retry hook reads and writes. */
export interface GaRetryEvent {
  readonly sessionID: string
  readonly model: { readonly id: string; readonly providerID: string }
  decision: { retry: false } | { retry: true; delay: number }
}

/** Ownership follows the host-prepared credential, never the active connection. */
export function isGaOwnedRequest(
  event: Pick<GaHttpRequestEvent, 'request'>,
): boolean {
  return (
    event.request.headers.get('x-goog-api-key') === placeholderSecret('google')
  )
}

export const GA_RETRY_OWNERSHIP_LIMIT = 512
export const GA_NON_CONTENT_REQUEST_MESSAGE =
  "This Google request isn't a model reply that Antigravity can serve."
export const GA_CUSTOM_GOOGLE_ORIGIN_MESSAGE =
  'Antigravity pool requests need the default Google base URL. Remove the custom baseURL from the Google provider settings.'

/**
 * The retry API has no attempt identity, so only the latest Google transport
 * per session is known. Updating an entry makes it newest; eviction makes
 * ownership unknown rather than assuming a retry belongs to Antigravity.
 */
export class GaRequestOwnership {
  private readonly latest = new Map<string, boolean>()

  record(sessionID: string, owned: boolean): void {
    this.latest.delete(sessionID)
    this.latest.set(sessionID, owned)
    if (this.latest.size > GA_RETRY_OWNERSHIP_LIMIT) {
      const oldest = this.latest.keys().next().value
      if (oldest !== undefined) this.latest.delete(oldest)
    }
  }

  get(sessionID: string): boolean | undefined {
    return this.latest.get(sessionID)
  }

  delete(sessionID: string): void {
    this.latest.delete(sessionID)
  }

  clear(): void {
    this.latest.clear()
  }
}

/**
 * Request hook body: record an owned Google content request as a bridge job
 * and replace it with the bridge request. The original body is read from a
 * clone, so the host's request is never consumed when the rewrite is
 * refused. A proxy-guard refusal throws before any replacement; the host
 * then records it as the request's error and dispatches nothing.
 */
export async function rewriteGaHttpRequest(
  event: GaHttpRequestEvent,
  input: {
    readonly bridge: Pick<GaLoopbackBridge, 'rewrite'>
    readonly isRegisteredModel: (modelID: string) => boolean
    readonly env: LoopbackProxyEnv
    readonly ownership: GaRequestOwnership
    readonly parentSession?: (
      sessionID: string,
      signal: AbortSignal,
    ) => Promise<string | null>
  },
): Promise<void> {
  if (event.model.providerID !== GA_PROVIDER_ID) return
  const owned = isGaOwnedRequest(event)
  input.ownership.record(event.sessionID, owned)
  if (!owned) return
  const original = event.request
  if (!isGaGoogleContentRequest(original)) {
    throw new HostRefusalError(GA_NON_CONTENT_REQUEST_MESSAGE)
  }
  if (!isCanonicalGoogleOrigin(original.url)) {
    throw new HostRefusalError(GA_CUSTOM_GOOGLE_ORIGIN_MESSAGE)
  }
  const originalModel = extractModelFromUrl(original.url)
  const retired =
    isRetiredAgyModel(event.model.id) ||
    (originalModel !== null && isRetiredAgyModel(originalModel))

  // Retired selectors use the bridge's native Google refusal. The catalog
  // check is only for other requests; foreign titles have a text fallback.
  if (
    !retired &&
    event.kind !== 'title' &&
    !input.isRegisteredModel(event.model.id)
  ) {
    throw new HostRefusalError(
      offCatalogModelRefusal(event.model.id, input.isRegisteredModel),
    )
  }
  // The request hook has no parent field. Use host session info when the
  // request headers don't already supply the parent.
  let parentSessionID = headerValue(original, PARENT_SESSION_HEADERS)
  if (parentSessionID === null && event.sessionID && input.parentSession) {
    original.signal.throwIfAborted()
    const deadline = new AbortController()
    const signal = AbortSignal.any([original.signal, deadline.signal])
    const abandoned = Promise.withResolvers<null>()
    const stop = () => abandoned.resolve(null)
    signal.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(
      () => deadline.abort(),
      GA_PARENT_SESSION_LOOKUP_DEADLINE_MS,
    )
    try {
      parentSessionID = await Promise.race([
        input.parentSession(event.sessionID, signal).catch(() => null),
        abandoned.promise,
      ])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
    }
  }
  original.signal.throwIfAborted()
  const job: GaBridgeJob = {
    sessionID: event.sessionID,
    parentSessionID,
    kind: event.kind,
    modelID: event.model.id,
    variant:
      event.model.variant === GA_HOST_DEFAULT_VARIANT
        ? null
        : (event.model.variant ?? null),
    url: original.url,
    body: await original.clone().text(),
  }
  event.request = input.bridge.rewrite(original, job, input.env)
}

function offCatalogModelRefusal(
  modelID: string,
  isRegisteredModel: (modelID: string) => boolean,
): string {
  // The host catalog can contain custom IDs. Keep retry hints and non-ID
  // characters out of the refusal even though the name came from the host.
  const safeID = (id: string) =>
    /^[A-Za-z0-9._/-]{1,128}$/.test(id) && !openCodeRetryHint(id)
  if (!safeID(modelID)) {
    return 'This request cannot use Antigravity. Choose a google/antigravity- model.'
  }
  const twin = modelID.startsWith('antigravity-')
    ? null
    : `antigravity-${modelID}`
  const suggestion =
    twin && safeID(twin) && isRegisteredModel(twin)
      ? `Use google/${twin}.`
      : 'Choose a google/antigravity- model.'
  return `This request cannot use Antigravity: google/${modelID} is not an Antigravity model. ${suggestion}`
}

/** Adapt only responses whose request belongs to a recognized bridge job. */
export function adaptGaHttpResponse(
  event: GaHttpResponseEvent,
  bridge: Pick<GaLoopbackBridge, 'adaptResponse'>,
): void {
  const adapted = bridge.adaptResponse(event.request, event.response)
  if (adapted) event.response = adapted
}

/**
 * Retry hook body. The bridge's job runner rotates accounts and retries
 * endpoints itself; a host retry on top would repeat that whole sequence.
 * Response adaptation cannot clear ownership: the host classifies status and
 * consumes the body only after its response hook has run.
 */
export function decideGaRetry(
  event: GaRetryEvent,
  ownership: Pick<GaRequestOwnership, 'get'>,
): void {
  if (
    event.model.providerID === GA_PROVIDER_ID &&
    ownership.get(event.sessionID) === true
  ) {
    event.decision = { retry: false }
  }
}

/**
 * Whether the host filters plugin event subscriptions by type at the bus.
 * OpenCode 2.2.0 added the `types` subscribe option and honors it in the
 * plugin host, so only those hosts receive a filtered subscription. Older
 * hosts silently ignore the option and stream every public event, and an
 * unknown or pre-release version may predate the release, so those keep the
 * unfiltered call. The comparison parses dotted numbers; it is not a string
 * comparison, so 2.10.0 counts as newer than 2.2.0.
 */
export function hostSupportsEventTypesFilter(version: unknown): boolean {
  if (typeof version !== 'string') return false
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\+.*)?$/.exec(version.trim())
  if (!match) return false
  return (
    Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 2)
  )
}

/**
 * The `types` filter OpenCode 2.2.0 added to the plugin event subscription.
 * The pinned 2.0.22 plugin types predate the option, so it is declared here
 * structurally and spread into the subscribe options only for hosts whose
 * reported version passes hostSupportsEventTypesFilter.
 */
export interface SessionDeletedEventFilter {
  readonly types: readonly ['session.deleted']
}

/**
 * The parts of the host context setup uses, taken from the published
 * `Plugin.Context` type. Tests pass an object of this type; the host passes
 * its full context.
 */
export interface GaHostContext {
  readonly location: Pick<Plugin.Context['location'], 'directory'>
  readonly app?: Pick<Plugin.Context['app'], 'version'>
  readonly session: Pick<Plugin.Context['session'], 'hook'> &
    Partial<Pick<Plugin.Context['session'], 'get'>>
  readonly rpc: Pick<Plugin.Context['rpc'], 'register'>
  readonly provider: Pick<Plugin.Context['provider'], 'transform' | 'reload'>
  readonly command: Pick<Plugin.Context['command'], 'transform' | 'reload'>
  readonly integration?: Pick<Plugin.Context['integration'], 'connection'> &
    Partial<Pick<Plugin.Context['integration'], 'transform'>>
  readonly event?: Plugin.Context['event']
}

// Model registration

/**
 * Convert one shared public catalog entry to the host's model record for the
 * Google provider. Only enabled variants are offered; a variant carries only
 * its id, which reaches the request hook as the model reference's `variant`
 * and is resolved by the request pipeline, the same way the OpenCode 1
 * adapter resolves variant suffixes. Title wire aliases are not catalog
 * entries and are never registered.
 *
 * The host's branded id types are plain strings at runtime. This module
 * loads no host schema code, so the brands are applied by type assertion on
 * values taken from the shared catalog.
 */
export function toGaModelInfo(
  id: string,
  definition: OpencodeModelDefinition,
): Model.Info {
  const variants = Object.entries(definition.variants ?? {})
    .filter(([, variant]) => variant.disabled !== true)
    .map(([variantID]) => ({ id: variantID as Model.VariantID }))
  const released = Date.parse(definition.release_date)
  return {
    id: id as Model.ID,
    modelID: id as Model.ID,
    providerID: GA_PROVIDER_ID as Model.Info['providerID'],
    // Without a package, OpenCode 2.4.4 can send these models to Interactions,
    // which the bridge cannot serve. Leave native Google models untouched.
    package: '@opencode/ai/providers/google',
    name: definition.name,
    capabilities: {
      tools: definition.tool_call,
      input: [...definition.modalities.input],
      output: [...definition.modalities.output],
    },
    variants,
    time: { released: Number.isFinite(released) ? released : 0 },
    cost: [],
    status: 'active',
    enabled: true,
    limit: {
      context: definition.limit.context,
      output: definition.limit.output,
    },
  }
}

/** The host records for every public catalog model, keyed by model id. */
export function gaCatalogModels(): ReadonlyMap<string, Model.Info> {
  return new Map(
    Object.entries(getHostedPublicModelDefinitions()).map(
      ([id, definition]) => [id, toGaModelInfo(id, definition)],
    ),
  )
}

/**
 * Provider transform body: add the catalog models to the Google provider,
 * keeping every model the provider already has under another id. When the
 * host has no Google provider record, nothing is registered.
 */
export function registerGaModels(
  editor: {
    get(
      providerID: string,
    ): { readonly models: ReadonlyMap<string, Model.Info> } | undefined
    readonly models: Pick<ProviderEditor['models'], 'set'>
  },
  catalog: ReadonlyMap<string, Model.Info>,
): void {
  const record = editor.get(GA_PROVIDER_ID)
  if (!record) return
  const kept = [...record.models.values()].filter(
    (model) => !catalog.has(model.id),
  )
  editor.models.set(GA_PROVIDER_ID, [...kept, ...catalog.values()])
}

/**
 * Writes a location's log records to stderr: the OpenCode 2 plugin context
 * offers plugins no log sink.
 */
function stderrLogSink(record: {
  service: string
  level: string
  message: string
}): void {
  try {
    process.stderr.write(
      `[antigravity] ${record.level} ${record.service}: ${record.message}\n`,
    )
  } catch {
    // Logging must never break a request.
  }
}

function gaHostFailure(
  error: unknown,
  report: (diagnostic: string) => void,
): Error {
  if (
    error instanceof RuntimeLayoutRefusal ||
    error instanceof LoopbackProxyGuardError ||
    error instanceof GaSetupContextError
  )
    return error
  return hostFailure(error, report)
}

function headerValue(
  request: Request,
  names: readonly string[],
): string | null {
  for (const name of names) {
    const value = request.headers.get(name)
    if (value) return value
  }
  return null
}

/**
 * Set up one activation. Returns `undefined` with no side effect for a
 * legacy context without `session` and `location`, and throws
 * `GaSetupContextError` for a partial one. Otherwise it builds the services,
 * the location runtime, the RPC activation and the loopback bridge for the
 * host-owned location directory; registers the `antigravity-auth` RPC, the
 * public catalog models on the Google provider, the `http.request` rewrite,
 * the `http.response` post-header error adapter and the latest-owned-session
 * retry policy (all scoped to the Google provider);
 * and returns a Cleanup that removes only this activation's hooks and RPC
 * and stops everything else: producers are stopped and awaited, queued
 * quota snapshot writes drain, and then the remaining handles close.
 *
 * Any failure before the Cleanup is returned releases everything acquired
 * so far before the error propagates, so a failed setup leaves no hook,
 * port, timer or file handle behind.
 */
export async function setupGaActivation(
  context: GaHostContext,
  factory: GaLocationServicesFactory,
  overrides: GaPluginOverrides = {},
): Promise<Plugin.Cleanup | undefined> {
  return setupGaActivationRuntime(context, factory, overrides).catch(
    (error: unknown) => {
      throw gaHostFailure(error, (message) =>
        stderrLogSink({ service: 'setup', level: 'error', message }),
      )
    },
  )
}

async function setupGaActivationRuntime(
  context: GaHostContext,
  factory: GaLocationServicesFactory,
  overrides: GaPluginOverrides,
): Promise<Plugin.Cleanup | undefined> {
  if (classifyGaSetupContext(context) === 'legacy') return undefined
  const directory = context.location.directory
  const send = createGaRawSender(overrides)

  // Settle where this process keeps its vault files, moving them out of
  // OpenCode's config folder when that is safe, before the services bind
  // custody to them. Every location of the process gets the same answer:
  // the vault folder, or the refusal that custody then shows in the Vault
  // section while it serves neither vault nor local accounts.
  await prepareVaultFolder({
    accountFile: accountFileForVault(),
    log: {
      info: (message) =>
        stderrLogSink({ service: 'runtime-layout', level: 'info', message }),
      warn: (message) =>
        stderrLogSink({ service: 'runtime-layout', level: 'warn', message }),
    },
  })

  const services = await factory({
    directory,
    overrides,
    ...(context.integration && { connections: context.integration.connection }),
  })
  const runtime = await createLocationRuntime(
    {
      ...services.runtime,
      directory,
      logSink: stderrLogSink,
    },
    services,
  )
  runtime.logger
    .createLogger('settings')
    .debug(
      'auto_update does not apply on OpenCode 2; the host manages plugin updates.',
    )

  // Everything below is registered on the runtime scope as a producer. The
  // scope stops producers newest first, so teardown runs: request, retry
  // and response hooks, model registration, RPC, activation, bridge,
  // quota and token-refresh tasks, then account services; queued snapshot
  // writes drain and the runtime's files and handles close.
  try {
    // Tell other plugin versions on this machine that this process is live,
    // and where it keeps the vault files of its config folder (settled
    // above). Each location is one owner of the process's single heartbeat.
    // Best-effort: a failed write is logged, never thrown.
    const heartbeat = await startRuntimeProcessHeartbeat(
      runtime.logger.createLogger('process-heartbeat'),
    )
    runtime.scope.add({ dispose: () => heartbeat.release() }, 'consumer')
    if (context.integration?.transform) {
      runtime.scope.add(
        await registerGaAuthMethods(
          {
            integration: { transform: context.integration.transform },
          },
          undefined,
          { local: services.localLogin, oauth: overrides.oauth },
        ),
        'producer',
      )
    }
    let serving: GaServingServices | null = null
    const requireServing = (): GaServingServices => {
      if (!serving) throw new Error('Antigravity services are not started')
      return serving
    }
    let rpcRegistration: RpcRegistration<
      typeof ANTIGRAVITY_RPC_DEFINITION
    > | null = null
    const commandsModule = await loadCommonAuthCommands()
    const activation = createGaRpcActivation({
      state: {
        read: (input) => requireServing().state.read(input),
      },
      commands: {
        apply: (request) => requireServing().commands.apply(request),
      },
      parseApplyRequest: commandsModule.parseApplyRequest,
      onChanged: (event) => {
        void rpcRegistration?.events.emit('changed', event).catch(() => {
          // A missed changed notification delays the client's next state request.
        })
      },
    })

    serving = await services.start({
      runtime,
      generation: activation.generation,
      send,
      notify: activation.notify,
      isConnected: activation.isConnected,
    })
    const started = serving
    const catalog = gaCatalogModels()
    const isRegisteredModel = (modelID: string) => catalog.has(modelID)

    const bridge = await startGaLoopbackBridge({
      execute: started.execute,
      send,
      onError: (message) => runtime.logger.createLogger('bridge').warn(message),
    })
    runtime.scope.add(bridge, 'producer')
    runtime.scope.add(activation, 'producer')

    const ownership = new GaRequestOwnership()
    const events = new AbortController()
    const eventSurface = context.event
    // The bus filter exists only from OpenCode 2.2.0; older hosts would
    // silently ignore it and stream every public event, so only new-enough
    // hosts are asked for just the session deletions this loop acts on.
    const sessionDeletedFilter: SessionDeletedEventFilter | undefined =
      hostSupportsEventTypesFilter(context.app?.version)
        ? { types: ['session.deleted'] as const }
        : undefined
    const eventTask = eventSurface
      ? (async () => {
          try {
            for await (const event of eventSurface.subscribe({
              signal: events.signal,
              ...sessionDeletedFilter,
            })) {
              if (event.type === 'session.deleted') {
                const id = event.data.sessionID
                ownership.delete(id)
                runtime.agySessions.delete(id)
                for (const kind of ['title', 'compaction', 'generate'])
                  runtime.agySessions.delete(`${id}#${kind}`)
              }
            }
          } catch {
            if (!events.signal.aborted) {
              runtime.logger
                .createLogger('ownership')
                .warn('Session cleanup subscription stopped')
            }
          }
        })()
      : undefined
    runtime.scope.add(
      {
        dispose: async () => {
          events.abort()
          await eventTask
          ownership.clear()
        },
      },
      'producer',
    )

    const handlers: RpcHandlers<typeof ANTIGRAVITY_RPC_DEFINITION> = {
      state: (input, call) => activation.handlers.state(input, call.signal),
      apply: (input, call) => activation.handlers.apply(input, call.signal),
    }
    rpcRegistration = await context.rpc.register(
      ANTIGRAVITY_RPC_DEFINITION,
      handlers,
    )
    runtime.scope.add(rpcRegistration, 'producer')

    const modelRegistration: Registration = await context.provider.transform(
      (editor) => registerGaModels(editor, catalog),
    )
    runtime.scope.add(modelRegistration, 'producer')
    await context.provider.reload()

    // The native `/antigravity` command opens the menu in the session that
    // ran it. Its runs stop starting new work once the activation is torn
    // down: the abort is registered before the command, so teardown (newest
    // first) removes the command, then aborts what is still running.
    const commandRuns = new AbortController()
    runtime.scope.add(
      {
        dispose: async () => {
          commandRuns.abort(
            new Error('The Antigravity activation was disposed'),
          )
        },
      },
      'producer',
    )
    const commandRegistration: Registration = await context.command.transform(
      (editor) =>
        editor.add({
          name: ANTIGRAVITY_MENU_COMMAND_NAME,
          description:
            'Open the Antigravity menu: accounts, quota, routing, limits and diagnostics.',
          execute: ({ sessionID }) =>
            started.commands.open({
              scope: { kind: 'session', sessionID },
              signal: commandRuns.signal,
            }),
        }),
    )
    runtime.scope.add(commandRegistration, 'producer')
    await context.command.reload()

    const responseHook: Registration = await context.session.hook(
      'http.response',
      (event: SessionHttpResponse) => adaptGaHttpResponse(event, bridge),
      { providerID: GA_PROVIDER_ID },
    )
    runtime.scope.add(responseHook, 'producer')

    const retryHook: Registration = await context.session.hook(
      'retry',
      (event: SessionRetry) => decideGaRetry(event, ownership),
      { providerID: GA_PROVIDER_ID },
    )
    runtime.scope.add(retryHook, 'producer')

    // The `http.request` hook, which rewrites requests to the bridge, is
    // installed last, so every request it rewrites already has the
    // `http.response` adapter and the retry policy in place. Teardown removes
    // producers newest first, so this hook is removed first.
    const requestHook: Registration = await context.session.hook(
      'http.request',
      (event: SessionHttpRequest) =>
        rewriteGaHttpRequest(event, {
          bridge,
          isRegisteredModel,
          env: process.env,
          ownership,
          parentSession: async (sessionID, signal) =>
            (await context.session.get?.({ sessionID }, { signal }))
              ?.parentID ?? null,
        }).catch((error: unknown) => {
          if (
            event.request.signal.aborted &&
            error === event.request.signal.reason
          )
            throw error
          throw gaHostFailure(error, (message) =>
            runtime.logger.createLogger('request').warn(message),
          )
        }),
      { providerID: GA_PROVIDER_ID },
    )
    runtime.scope.add(requestHook, 'producer')
  } catch (error) {
    await runtime.dispose().catch(() => {
      // Preserve the initialization error if disposal also throws.
    })
    throw error
  }

  let cleanup: Promise<void> | null = null
  return () => {
    cleanup ??= runtime.dispose()
    return cleanup
  }
}

/** Build the OpenCode 2 plugin over the given services factory. */
export function createGaPluginFromServices(
  factory: GaLocationServicesFactory,
  overrides: GaPluginOverrides = {},
): Plugin.Plugin {
  return {
    id: GA_PLUGIN_ID,
    setup: (context: Plugin.Context) =>
      setupGaActivation(context, factory, overrides),
  }
}

/**
 * The plugin the OpenCode 2 host loads: setup over the production location
 * services (`createGaLocationServices`), which open the location's account
 * store, keep its quota snapshots in memory and run the shared request
 * pipeline. `overrides` exist for tests; the host passes none.
 */
export function createGaAntigravityPlugin(
  overrides: GaPluginOverrides = {},
): Plugin.Plugin {
  return createGaPluginFromServices(createGaLocationServices, overrides)
}
