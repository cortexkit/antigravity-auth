import { HostRefusalError } from '../host-failure.ts'
import { RETIRED_AGY_MODEL_MESSAGE } from '../model-registry.ts'
import { PRE_RESPONSE_TIMEOUT_MESSAGE } from '../pre-response-deadline.ts'
import { ROUTING_REFUSED_MESSAGE } from './retry-metadata.ts'

const jsonHeaders = { 'content-type': 'application/json' } as const
const gaHeaders = { ...jsonHeaders, 'x-should-retry': 'false' } as const

/**
 * Ends a turn that waited for routing to select an account and gave up.
 * It must equal common-auth's `SELECTION_WAIT_ENDED_MESSAGE` byte for byte:
 * Thalamus recognises the whole text as an account wait.
 */
export const SELECTION_WAIT_ENDED_MESSAGE =
  'No account is available yet. The wait for an account ended; send the message again to keep waiting.'

/**
 * Ends a turn whose only usable account needs a new sign-in. It must equal
 * common-auth's `SIGN_IN_REQUIRED_MESSAGE` byte for byte, for the same reason.
 */
export const SIGN_IN_REQUIRED_MESSAGE =
  'The account for this agent needs a new sign-in. Sign in again, then send the message again.'

/** Thalamus's runner reads these codes from an OpenCode 2 runner error body. */
type RunnerProviderCode = 'account_selection_refused' | 'auth_required'

function refusal<Id extends string>(
  id: Id,
  text: string,
  status: number,
  options: {
    openCode1Status?: number
    rpcStatus?: string
    late?: boolean
    aborted?: boolean
    /**
     * Answer OpenCode 2 with a 400 runner error carrying this code instead of
     * the Google-shaped error body, so Thalamus can show the run's state.
     */
    runnerProviderCode?: RunnerProviderCode
  } = {},
) {
  return {
    id,
    text,
    openCode1: {
      status: options.openCode1Status ?? status,
      headers: jsonHeaders,
      late: options.late ?? false,
    },
    openCode2: {
      status: options.runnerProviderCode ? 400 : status,
      headers: gaHeaders,
      late: options.late ?? false,
      runnerProviderCode: options.runnerProviderCode,
    },
    pi: { event: 'error', stopReason: options.aborted ? 'aborted' : 'error' },
    rpcStatus:
      options.rpcStatus ??
      (status === 400 ? 'INVALID_ARGUMENT' : 'FAILED_PRECONDITION'),
  } as const
}

export const ENGINE_REFUSALS = {
  quota_wait_exhausted: refusal(
    'quota_wait_exhausted',
    'Antigravity refused the request without a stated reason. If this keeps happening, change the agent system prompt or wait before sending another request.',
    412,
  ),
  quota_exhausted: refusal(
    'quota_exhausted',
    'Antigravity quota has been used up.',
    429,
    { rpcStatus: 'RESOURCE_EXHAUSTED' },
  ),
  rate_limit_exceeded: refusal(
    'rate_limit_exceeded',
    'Antigravity asked to slow down. Wait before sending another request.',
    412,
  ),
  capacity_exhausted: refusal(
    'capacity_exhausted',
    'Antigravity could not obtain capacity for this request.',
    412,
  ),
  model_not_found: refusal(
    'model_not_found',
    'The requested Antigravity model was not found for the configured accounts. Choose another model.',
    412,
  ),
  account_reauthorize: refusal(
    'account_reauthorize',
    'Antigravity did not authorize the account. Reauthorize Antigravity before sending another request.',
    401,
    { rpcStatus: 'UNAUTHENTICATED' },
  ),
  account_suspended: refusal(
    'account_suspended',
    'Google has suspended Antigravity access for this account. See the antigravity-auth README for details.',
    412,
  ),
  signature_recovery_failed: refusal(
    'signature_recovery_failed',
    "Antigravity could not repair the conversation's thinking blocks. Start a new session.",
    400,
  ),
  stopped_by_google: refusal(
    'stopped_by_google',
    'Response stopped by Google',
    400,
    { late: true },
  ),
  incomplete: refusal(
    'incomplete',
    'Antigravity returned an incomplete response.',
    400,
    { late: true },
  ),
  empty: refusal('empty', 'Antigravity finished without any reply text.', 400, {
    late: true,
  }),
  embedded_error: refusal(
    'embedded_error',
    'Antigravity returned an embedded error.',
    400,
    { late: true },
  ),
  deadline: refusal('deadline', PRE_RESPONSE_TIMEOUT_MESSAGE, 412),
  transport_error: refusal(
    'transport_error',
    'Antigravity could not communicate with Google. Check the plugin log for details.',
    412,
  ),
  cancelled: refusal('cancelled', 'Antigravity request cancelled.', 412, {
    aborted: true,
  }),
  upstream_http: refusal(
    'upstream_http',
    'Google refused the Antigravity request. Check the plugin log for details.',
    400,
  ),
  retired_model: refusal('retired_model', RETIRED_AGY_MODEL_MESSAGE, 412),
  model_not_allowed: refusal(
    'model_not_allowed',
    'The account_models setting limits which accounts may serve this Antigravity model. Choose another model or change the setting in /antigravity → Accounts.',
    412,
  ),
  busy_store: refusal(
    'busy_store',
    'The Antigravity account store is busy. Try again in a moment.',
    412,
    { openCode1Status: 503 },
  ),
  vault_unreachable: refusal(
    'vault_unreachable',
    'The Claustrum vault could not be reached. No request was sent.',
    412,
  ),
  vault_grant_denied: refusal(
    'vault_grant_denied',
    'The Claustrum vault has not granted this account to Antigravity. No request was sent.',
    412,
  ),
  authority_changed: refusal(
    'authority_changed',
    'Antigravity credential authority changed. No further local account operations were performed.',
    412,
  ),
  context_overflow: refusal(
    'context_overflow',
    'Prompt is too long: context length exceeded.',
    413,
    { rpcStatus: 'INVALID_ARGUMENT' },
  ),
  // Routing has no account it can select for a session that holds none yet,
  // and the wait for one ended. Nothing was sent.
  account_wait: refusal('account_wait', SELECTION_WAIT_ENDED_MESSAGE, 412, {
    runnerProviderCode: 'account_selection_refused',
  }),
  // Routing refused to select an account for this request. Nothing was sent.
  account_selection_refused: refusal(
    'account_selection_refused',
    ROUTING_REFUSED_MESSAGE,
    412,
    { runnerProviderCode: 'account_selection_refused' },
  ),
  // Routing's only usable account needs a new sign-in. Nothing was sent.
  sign_in_required: refusal('sign_in_required', SIGN_IN_REQUIRED_MESSAGE, 412, {
    runnerProviderCode: 'auth_required',
  }),
} as const

export type EngineRefusalId = keyof typeof ENGINE_REFUSALS
type HttpHost = 'openCode1' | 'openCode2'

const googleStopCodes = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'OTHER',
  'MALFORMED_FUNCTION_CALL',
  'MALFORMED_RESPONSE',
  'UNEXPECTED_TOOL_CALL',
])

export function googleStopCode(reason: unknown): string {
  return typeof reason === 'string' && googleStopCodes.has(reason)
    ? reason
    : 'unknown'
}

function quotaMilliseconds(delayMs: number | bigint | undefined) {
  if (typeof delayMs === 'bigint') return delayMs >= 0n ? delayMs : undefined
  if (delayMs !== undefined && Number.isFinite(delayMs) && delayMs >= 0)
    return BigInt(Math.ceil(delayMs))
}

function quotaResetClause(delayMs: number | bigint | undefined): string {
  const milliseconds = quotaMilliseconds(delayMs)
  if (milliseconds === undefined) return ''
  const seconds = (milliseconds + 999n) / 1000n
  const hours = seconds / 3600n
  const minutes = (seconds % 3600n) / 60n
  const remainder = seconds % 60n
  const parts = []
  if (hours) parts.push(`${hours}h`)
  if (minutes) parts.push(`${minutes}m`)
  if (remainder || parts.length === 0) parts.push(`${remainder}s`)
  const clause = ` Quota resets in ${parts.join(' ')}.`
  // OpenCode inspects digit runs even inside a duration. Retry headers keep
  // the exact delay regardless of whether its readable form is safe.
  return /429|5\d\d/.test(clause) ? '' : clause
}

type RefusalDetails = { finishReason?: unknown; resetAfterMs?: number | bigint }

export class EngineRefusalError extends HostRefusalError {
  readonly rawStopReason?: string
  constructor(
    readonly id: EngineRefusalId,
    details: RefusalDetails = {},
  ) {
    const { text } = ENGINE_REFUSALS[id]
    super(
      id === 'stopped_by_google'
        ? `${text}: ${googleStopCode(details.finishReason)}.`
        : id === 'quota_exhausted'
          ? text + quotaResetClause(details.resetAfterMs)
          : text,
    )
    if (id === 'stopped_by_google')
      this.rawStopReason = googleStopCode(details.finishReason)
  }
}

const responseRefusals = new WeakMap<Response, EngineRefusalError>()

export function rememberResponseRefusal(
  response: Response,
  error: EngineRefusalError,
) {
  responseRefusals.set(response, error)
  return response
}

export function responseRefusal(
  response: Response,
): EngineRefusalError | undefined {
  return responseRefusals.get(response)
}

export function engineRefusalResponse(
  id: EngineRefusalId,
  details: RefusalDetails = {},
  host: HttpHost = 'openCode1',
): Response {
  const entry = ENGINE_REFUSALS[id]
  const error = new EngineRefusalError(id, details)
  const { status, headers: standardHeaders } = entry[host]
  const headers = new Headers(standardHeaders)
  const runnerProviderCode =
    host === 'openCode2' ? entry.openCode2.runnerProviderCode : undefined
  if (runnerProviderCode)
    return rememberResponseRefusal(
      new Response(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'cortexkit.runner_error',
            provider_code: runnerProviderCode,
            message: error.message,
          },
        }),
        { status, headers },
      ),
      error,
    )
  const milliseconds =
    id === 'quota_exhausted' || id === 'rate_limit_exceeded'
      ? quotaMilliseconds(details.resetAfterMs)
      : undefined
  if (milliseconds !== undefined) {
    headers.set('retry-after', ((milliseconds + 999n) / 1000n).toString())
    headers.set('retry-after-ms', milliseconds.toString())
  }
  return rememberResponseRefusal(
    new Response(
      JSON.stringify({
        error: {
          code: status,
          status: entry.rpcStatus,
          message: error.message,
        },
      }),
      { status, headers },
    ),
    error,
  )
}
