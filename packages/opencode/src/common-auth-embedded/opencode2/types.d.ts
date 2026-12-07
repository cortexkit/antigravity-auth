import type { Plugin } from '@opencode/plugin';
import type { SessionRequestKind, SessionRetryDecision } from '@opencode/plugin/promise/session';
import type { WaitCheckpoint } from '../limits/decide.js';
/** The parts of the OpenCode 2 plugin context the installer uses. */
export type OpenCode2HookContext = {
    readonly session: Pick<Plugin.Context['session'], 'hook'>;
    /** Used to forget deleted sessions and release unpinned retries when execution ends. */
    readonly event?: Pick<Plugin.Context['event'], 'subscribe'>;
};
export type RequestKind = SessionRequestKind;
/** Which request a hook call belongs to, as the host reports it. */
export interface RequestScope {
    readonly providerID: string;
    readonly modelID: string;
    readonly sessionID: string;
    readonly agent: string;
    readonly kind: RequestKind;
}
/** Where a reading or a refusal was seen. */
export type Transport = 'http' | 'ws';
/**
 * A provider refusal that should wait or move the request to another account: a rate
 * limit, an exhausted usage window, or anything else the adapter decides is
 * tied to the account rather than to the request.
 */
export interface LimitSignal {
    /** Short machine-readable reason, such as the provider's error code. */
    readonly reason: string;
    readonly status?: number;
    /** How long the provider asked the account to wait, when it said. */
    readonly retryAfterMs?: number;
}
/** What the adapter learned from one streamed event or WebSocket frame. */
export interface EventVerdict<Q> {
    /** The user has seen output from this response: a retry would repeat it. */
    readonly outputStarted?: boolean;
    readonly quota?: Q;
    readonly limit?: LimitSignal;
    /** Applies only to this attempt, after ownership and attribution checks. */
    readonly hostRetry?: RetryDisposition['hostRetry'];
    /**
     * This is the last event of the response (completed or failed); the
     * attempt ends here. On WebSocket this is the only way an attempt ends
     * normally, because the socket stays open between responses.
     */
    readonly done?: boolean;
    /**
     * The response failed with this message. Ends the attempt with
     * `error.reason` `failed`; implies `done`.
     */
    readonly error?: string;
}
/**
 * Header changes for one account. A string sets the header (replacing every
 * spelling of its name); `null` removes it.
 */
export type HeaderEdits = Readonly<Record<string, string | null>>;
interface AdapterHookInput {
    /**
     * The installer always sets this. It aborts on installation disposal, or
     * when the HTTP request is aborted for hooks with a request signal.
     * Optional for callers that invoke adapter hooks directly.
     */
    readonly signal?: AbortSignal;
}
/** Cancellation context for hooks that take positional arguments. */
interface AdapterHookContext {
    /** Aborts on installation disposal or when the associated HTTP request aborts. */
    readonly signal: AbortSignal;
}
export interface ChooseAccountInput extends RequestScope, AdapterHookInput {
    /** The retry hook's advance choice (which may hold), or a request's own choice. */
    readonly phase: 'retry' | 'request';
    /** Next-attempt label (first retry is 2); also carried by a consumed hold's wake. */
    readonly hostAttempt?: number;
    /** Revalidate the held account before dispatch, even if the target is not due. */
    readonly wake?: RetryWake;
    /**
     * Accounts refused by earlier reroutes of this logical request. Absent means
     * empty. Holds and wakes do not exclude the held account. A snapshot, not a
     * live set; supplied whether or not enforcement is enabled.
     */
    readonly excluded?: readonly string[];
    /**
     * The account of the attempt this one retries, when the retry hook just
     * asked the host to retry an attempt of this session and kind; otherwise
     * the account of the newest attempt of this session and kind.
     */
    readonly previousAccountId?: string;
    /**
     * Set when the attempt this one retries was refused for a limit before any
     * output. The adapter should not pick `accountId` again unless it has
     * nothing else; returning it, or `undefined`, keeps the host's own retry
     * decision. An explicit hold instead retains this account with its own wait.
     */
    readonly rerouteFrom?: {
        readonly accountId: string;
        readonly limit: LimitSignal;
    };
    /** Set in phase `retry` after a local 429, without a previous or refused account. */
    readonly localLimit?: RequestRateLimit['rateLimited'];
}
export interface AccountRequest extends RequestScope {
    readonly accountId: string;
}
/** The held account is ChooseAccountInput.previousAccountId. */
export interface RetryWake {
    readonly target: number;
    readonly checkpoint?: WaitCheckpoint;
    /** Terminal quota waits do not require the session's provider prompt-cache TTL. */
    readonly kind?: 'hold' | 'terminal';
}
/** An explicit retry on the refused account, without moving its routing pin. */
export interface RetryHold {
    readonly hold: {
        /**
         * Adapter-computed wait in milliseconds, including per-session jitter.
         * Finite, non-negative values up to MAX_RETRY_HOLD_MS (3_621_000) are
         * accepted, or up to MAX_TERMINAL_HOLD_MS (691_200_000) for kind 'terminal'.
         * Larger or invalid values keep the host's decision and release the choice
         * rather than dispatching before the requested wait has elapsed.
         */
        readonly delayMs: number;
        /** An absolute wake target; its presence forces a request-phase re-check. */
        readonly target?: number;
        readonly checkpoint?: WaitCheckpoint;
        /** Terminal quota waits use the longer delay bound and omit the cache bound at wake. */
        readonly kind?: RetryWake['kind'];
    };
}
/** Leave the host's retry decision alone, or forbid replay of this attempt. */
export interface RetryDisposition {
    readonly hostRetry: 'leave' | 'veto';
}
/** Wait through one host retry, then choose afresh without reserving an account. */
export interface RetryWaitThenReselect {
    readonly waitThenReselect: {
        /**
         * Finite, non-negative delay up to MAX_RETRY_HOLD_MS, or
         * MAX_TERMINAL_HOLD_MS after a local 429 with kind 'terminal'.
         */
        readonly delayMs: number;
        /** Wait until quota resets after a local 429. Ignored for a provider refusal. */
        readonly kind?: 'terminal';
    };
}
/** Ask the host to retry a request that no account can serve yet. */
export interface RequestRateLimit {
    readonly rateLimited: {
        /** Finite, positive wait in milliseconds; the HTTP headers clamp it to 1 s–15 min. */
        readonly retryAfterMs: number;
        /** Short machine-readable log code, not sent in the HTTP response. */
        readonly reason: string;
        /** Earliest reset among eligible accounts, in epoch ms. Used only in the reply message when finite and within MAX_TERMINAL_HOLD_MS in the future. */
        readonly resetAt?: number;
    };
}
/** Local 429 message when there is no usable reset time. */
export declare const LOCAL_RATE_LIMIT_MESSAGE = "No account can serve this request right now. It is tried again after a short wait.";
/** `rateLimited` is only for phase `request`; the other directives are for phase `retry`. */
export type ChooseAccountResult = string | RequestRateLimit | RetryHold | RetryDisposition | RetryWaitThenReselect | undefined;
/**
 * One physical send: created when an account is chosen for a request, and
 * handed back on every hook call and event that belongs to that send, so a
 * plugin can tie a response, a frame, a limit, a retry decision and the end
 * of the send to the credential it chose for it.
 *
 * `A` is the plugin's own per-attempt value, returned by `accountHeaders`
 * next to the headers (a served credential receipt, say); the installer
 * only carries it.
 */
export interface Attempt<A = unknown> extends AccountRequest {
    /** Unique within one installation. */
    readonly attemptId: string;
    /**
     * The transport that carried the send. `undefined` until `http.request` or
     * `experimental.ws.handshake` has run for it: an account chosen in
     * `model.request` is chosen before the host has picked the transport.
     */
    readonly transport: Transport | undefined;
    /**
     * What `accountHeaders` returned as `attempt`, if anything, or what
     * `answeredBy` replaced it with.
     */
    readonly data: A | undefined;
    /**
     * Set when `answeredBy` said another account answered this attempt's HTTP
     * response: the account `chooseAccount` picked. `accountId` is then the
     * account that answered, and everything from the response on is attributed
     * to it.
     */
    readonly reboundFrom?: string;
}
/**
 * The account that actually answered an HTTP response, as `answeredBy`
 * reports it. `data`, when the key is present, replaces the attempt's `data`
 * (the answering account's own credential receipt, say).
 */
export interface ResponseAccount<A = unknown> {
    readonly accountId: string;
    readonly data?: A;
}
/**
 * Why an attempt ended without completing.
 *
 * - `failed`: the response stream errored, or the adapter's `inspectEvent`
 *   reported the response as failed;
 * - `cancelled`: the host cancelled the HTTP response body (the user stopped
 *   the turn, say);
 * - `abandoned`: the attempt can no longer be observed: it was on WebSocket
 *   (or the retry hook had already judged it) when a newer attempt of the
 *   same session and kind began, another attempt of its session and kind
 *   went out over WebSocket, its session was forgotten, it was dropped for
 *   space, or the installation was disposed. A WebSocket closed or cancelled
 *   mid-response ends this way, since the host has no hook for either.
 */
export type AttemptEndReason = 'failed' | 'cancelled' | 'abandoned';
/** How an attempt ended, as `onAttemptEnd` reports it. */
export interface AttemptOutcome {
    /** The HTTP status of the response, when an HTTP response was seen. */
    readonly status?: number;
    /** Output from this attempt had reached the user. */
    readonly outputStarted: boolean;
    /** The account-level refusal recorded for this attempt, if any. */
    readonly limit?: LimitSignal;
    /** Absent when the response completed, whatever its status. */
    readonly error?: {
        readonly reason: AttemptEndReason;
        readonly message?: string;
    };
}
/**
 * `accountHeaders` may return the header edits alone, or the edits together
 * with a per-attempt value that the installer hands back in
 * `Attempt.data`.
 */
export interface AccountHeadersResult<A = unknown> {
    readonly headers: HeaderEdits;
    readonly attempt?: A;
}
/** A host-supplied error, as the retry hook reports it. */
export interface HostError {
    readonly type: string;
    readonly message: string;
    readonly status?: number;
}
/** The known route and host error for an identity-preserving retry. */
export interface SameAccountRetryInput extends AccountRequest, AdapterHookInput {
    readonly error: HostError;
    /** The host's retry attempt count. */
    readonly attempt: number;
    /**
     * The signal already recorded by a response/frame trigger, if any. Its reason
     * can key prepared credentials, so recovery need not refresh them twice.
     * limitFromError is not called before this callback in a mixed session.
     */
    readonly limit?: LimitSignal;
    /**
     * Set only when output had already started and our own HTTP body reader saw
     * the read fail, so the host is offering to continue the step rather than
     * retry it. The adapter approves by returning the same accountId when the
     * account and identity are still usable; it has no prepared recovery state
     * to consume, and `limit` is always absent here.
     */
    readonly continuation?: 'interrupted-read';
}
/** Request an immediate retry; a different account ID is ignored. */
export interface SameAccountRetryResult {
    readonly accountId: string;
}
/**
 * Everything provider-specific the installer needs. `Q` is the plugin's own
 * quota reading type; the installer only carries it to the `quota` event.
 * `A` is the plugin's per-attempt value (see `Attempt`).
 * `Choice` defaults to the legacy ID-only result so existing adapters' direct
 * callers still see IDs. Opt into retry directives with `ChooseAccountResult`.
 * The installer supplies a cancellation signal on every hook input (in the
 * trailing context for positional hooks); direct callers may omit it.
 */
export interface OpenCode2AuthAdapter<Q = unknown, A = unknown, Choice extends ChooseAccountResult = string | undefined> {
    /** Every hook is scoped to this provider; other providers are untouched. */
    readonly providerID: string;
    /**
     * Commits an account for one attempt. An undefined answer commits nothing
     * to routing state: no consumed retry entry, no queued choice, and no session
     * pin created, moved or deleted. Idempotent maintenance (credential refresh
     * to check usability and recording quota readings) is allowed. On a request,
     * undefined stops with kind `no-account`. In phase `request` only, return
     * `{ rateLimited: { retryAfterMs, reason } }` to answer with a local 429 instead.
     * Only HTTP on OpenCode 2.4.4+ supports that reply (the request draft must
     * have its own `response` property). Older hosts, WebSocket and Thalamus
     * treat it as undefined; on Thalamus, routing owns the wait.
     * Other non-string request results still act as undefined.
     *
     * After a provider limit before any output, the retry hook makes this call itself,
     * with `phase: 'retry'` and `rerouteFrom` set. Every returned account,
     * including the refused one, is kept for the next attempt of that session
     * and kind: it does not choose again, except for a hold with a target.
     * Another account retries at once;
     * the refused account keeps the host's decision and wait. `{ hold: { delayMs } }`
     * commits the refused account without changing its pin and replaces the host's
     * wait, even its no-retry decision, only for a recognised account limit before
     * output in a session with no foreign transport. A hold with a target releases its queued
     * choice and calls again in phase `request` with `wake` and `hostAttempt`
     * before fetching account headers. The adapter must check that the account
     * is still eligible, still represents the same login, is still available
     * from the credential store and has any required provider prompt-cache TTL
     * remaining, then choose normally if invalid.
     * A hold without a target takes the queued account as before.
     * `{ hostRetry: 'veto' }` forbids replay; `'leave'` preserves the host's decision
     * without reserving an account. `{ waitThenReselect: { delayMs } }` asks for one
     * delayed host retry, then chooses afresh. It commits no account or routing pin.
     * Its delay must fit MAX_RETRY_HOLD_MS and the host retry budget.
     * After a local 429, phase `retry` supplies `localLimit` instead of
     * `rerouteFrom` or `previousAccountId`. There is no account to hold; an
     * eligible account can still retry at once. Only here can
     * `waitThenReselect` with `kind: 'terminal'` wait up to MAX_TERMINAL_HOLD_MS
     * before choosing afresh in phase `request`. `undefined`, a throw, or
     * `'leave'` keeps the host's decision and commits nothing. All retry
     * directives obey the same ownership, attribution and output fences.
     */
    chooseAccount(input: ChooseAccountInput): Promise<Choice> | Choice;
    /**
     * Releases a kept retry choice that will not be used: no retry, a changed
     * model or agent, a user interrupt, a non-shutdown terminal event for a retry
     * that isn't pinned to the account that started producing output, session
     * forgetting/deletion, record eviction or a targeted hold's wake re-check.
     * A hold releases the refused account's choice.
     * Called once with the original choose input plus its returned accountId,
     * never for a used choice. Awaited before any later chooseAccount for the
     * same session; errors are logged and swallowed. A model/agent change
     * releases the old choice before choosing afresh.
     */
    dropChoice?(input: ChooseAccountInput & {
        readonly accountId: string;
    }): Promise<void> | void;
    /**
     * The credential and per-account headers for an account, applied in
     * `model.request`, `http.request` and `experimental.ws.handshake`. The last
     * two run after the host has applied its own credential, so these headers
     * win on the wire. With `gateOnPlaceholder`, only the transport hook applies
     * them, and only to owned requests. Put per-account and session headers here
     * rather than in a separate `model.request` hook.
     *
     * Called once per attempt, when the account is chosen. Returning
     * `{headers, attempt}` instead of the bare edits stores `attempt` as the
     * attempt's `data`, handed back on everything that belongs to the attempt.
     */
    accountHeaders(input: AccountRequest & AdapterHookInput): Promise<HeaderEdits | AccountHeadersResult<A>> | HeaderEdits | AccountHeadersResult<A>;
    /**
     * Optional request rewrite (URL, body) before the account headers are
     * applied. Return `undefined` to keep the request. With `gateOnPlaceholder`,
     * runs only for owned requests; move endpoint and body edits here rather
     * than changing `model.request`.
     */
    rewriteRequest?(input: AccountRequest & AdapterHookInput & {
        readonly request: Request;
        readonly attempt: Attempt<A>;
    }): Promise<Request | undefined> | Request | undefined;
    /**
     * Optional response rewrite (body stream, status). It receives the
     * response after quota, limit and output detection have been attached, so
     * detection always sees the provider's own events.
     */
    rewriteResponse?(input: AccountRequest & AdapterHookInput & {
        readonly request: Request;
        readonly response: Response;
        readonly attempt: Attempt<A>;
    }): Promise<Response | undefined> | Response | undefined;
    /**
     * Optional retry policy for the final HTTP response. Runs immediately after
     * `rewriteResponse` (or on the unchanged response when no rewrite is returned).
     * Return `veto` to forbid host replay of a refusal the adapter formatted,
     * even without a recognised limit. A veto is sticky for this attempt.
     * Ownership and attribution checks still run first: a veto cannot affect a
     * foreign request, a session with mixed ownership, or a retry whose attempt is
     * ambiguous. `leave` or `undefined` preserves the existing retry policy,
     * including an earlier veto.
     */
    responseRetry?(input: AccountRequest & AdapterHookInput & {
        readonly request: Request;
        readonly response: Response;
        readonly attempt: Attempt<A>;
    }): Promise<'leave' | 'veto' | undefined> | 'leave' | 'veto' | undefined;
    /**
     * Optional. For an adapter whose own sender can move a request to another
     * account after `rewriteRequest` (a bridge that answers a 401 or 403 by
     * retrying on the next account, say): runs first in `http.response`,
     * before quota, refusal, output or end detection, and returns the account
     * that actually answered, or `undefined` when the attempt's own account
     * did. A different account rebinds the attempt to it (`Attempt.accountId`
     * becomes that account and `reboundFrom` the one chosen), so the response's
     * quota, refusal, stream events, end and any retry reroute are attributed
     * to the answering account, once, and never to the chosen one. What the
     * sender saw from the chosen account before it moved on (the 401 itself)
     * never reaches the installer: the adapter accounts for it itself.
     * Throwing ends the attempt as `failed` and fails the response hook.
     */
    answeredBy?(input: AdapterHookInput & {
        readonly request: Request;
        readonly response: Response;
        readonly attempt: Attempt<A>;
    }): Promise<ResponseAccount<A> | undefined> | ResponseAccount<A> | undefined;
    /**
     * Optional WebSocket URL rewrite. With `gateOnPlaceholder`, runs only for
     * handshakes whose prepared credential belongs to this plugin's login.
     * Return `undefined` to keep the URL.
     */
    rewriteHandshakeURL?(input: AccountRequest & AdapterHookInput & {
        readonly url: string;
        readonly attempt: Attempt<A>;
    }): string | undefined;
    /**
     * Optional rewrite of each outgoing WebSocket frame of this provider,
     * from `experimental.ws.send`. Return the frame to send, or `undefined` to
     * send it unchanged.
     *
     * The rewrite must be a deterministic function of the frame (stable for
     * the session): the host chains turns with `previous_response_id` by
     * diffing its own request as it was before this hook ran, so the server
     * only stays in step when every frame is rewritten the same way. Never
     * alter, drop or reorder the `input` items the host put in the frame, and
     * never touch `previous_response_id`: the host's next frame assumes the
     * server holds exactly what it sent. Adding items to `input`, or adding or
     * changing settings fields, keeps the host's order and continuation when
     * done the same way for every frame: the added items become part of the
     * server's history and the follow-up turn stays incremental.
     *
     * What inserting `input` items into every frame does not keep is the
     * equivalence of the two ways a history reaches the server (settings
     * fields carry no history, so they are not affected). Incrementally, each
     * frame carries only
     * the new items, so an item the rewrite inserts into every frame lands at
     * every network boundary of the accumulated history. After a reconnect the
     * host replays the whole history in one frame, and the same rewrite
     * inserts that item once. The two server-side histories, and their cache
     * prefixes, then differ. A rewrite that only adds or changes settings
     * fields is unaffected. An adapter that inserts `input` items must show,
     * for its own insertion, that the accumulated incremental history equals
     * the rewritten full replay (including across tool loops), or accept the
     * divergence and name what it costs (a cache miss and a different prompt
     * after every reconnect).
     *
     * It runs for every frame, including one no attempt can be tied to
     * (`attempt` is then `undefined`), so the rewrite never depends on
     * attribution. With `gateOnPlaceholder`, it runs only after an owned
     * handshake, including frames after that socket's attempt has ended.
     */
    rewriteWebSocketFrame?(input: RequestScope & AdapterHookInput & {
        readonly attempt: Attempt<A> | undefined;
        readonly frame: string;
    }): Promise<string | undefined> | string | undefined;
    /** Quota carried in HTTP response headers. */
    quotaFromHeaders?(headers: Headers, status: number, attempt: Attempt<A>, context?: AdapterHookContext): Q | undefined;
    /**
     * Recognises an account-level refusal from an HTTP response before its
     * body is streamed. `body()` reads a copy, so the host still gets the body.
     */
    limitFromResponse?(input: AdapterHookInput & {
        readonly status: number;
        readonly headers: Headers;
        readonly body: () => Promise<string>;
        readonly attempt: Attempt<A>;
    }): Promise<LimitSignal | undefined> | LimitSignal | undefined;
    /**
     * Inspects one server-sent event (`data` payload) or one WebSocket frame.
     * Detects output, quota, refusals and the end of the response inside the
     * stream.
     */
    inspectEvent?(input: AdapterHookInput & {
        readonly transport: Transport;
        readonly data: string;
        readonly event?: string;
        readonly attempt: Attempt<A>;
    }): EventVerdict<Q> | undefined;
    /**
     * Recognises an account-level refusal from the error the host hands the
     * retry hook, for refusals no other hook saw. `attempt` is the attempt
     * the retry hook judged.
     */
    limitFromError?(error: HostError, attempt: Attempt<A>, context?: AdapterHookContext): LimitSignal | undefined;
    /**
     * Optional recovery on the same route before account failover is considered.
     * May only use a newer record version of the same credentialId and accountIdentity,
     * a different local access token for the same subject, or another path to the
     * same provider with the same credential. The adapter must
     * preserve those identities; opaque credential material is not inspected here.
     * Return {accountId: input.accountId} to retry immediately, or undefined to decline.
     * A different accountId is ignored. Never move a routing pin or select another
     * account here: use chooseAccount for failover and holds.
     *
     * Runs for an attributable attempt before output, and, when gated, only
     * while the latest transport is owned. Unlike failover and holds, it also runs
     * in mixed-ownership sessions. The next matching owned request skips selection
     * and calls accountHeaders again for this account, so newer credentials or a
     * changed transport path can take effect without changing accounts. Runs at
     * most once per attempt, never on the attempt sent by this recovery, so retries
     * cannot chain. Use input.limit to consume state prepared by a response/frame
     * trigger; without one, the callback may handle input.error itself. Do not
     * refresh again when the trigger has already prepared the new credential.
     * No choice was committed through chooseAccount; unused recovery state is
     * released through dropSameAccountRetry instead of dropChoice.
     * Errors are logged and treated as declining the retry.
     * After output it also gates a host-approved continuation when the attributed
     * HTTP body reader failed, no limit or veto exists, ownership is unmixed and
     * the host retry budget remains. The host's decision and delay are preserved;
     * the callback must decline if the account is no longer usable or its identity
     * changed. Native WebSocket failures and clean but incomplete streams lack
     * the structured host error fields needed to allow this exception.
     */
    retrySameAccount?(input: SameAccountRetryInput): Promise<SameAccountRetryResult | undefined> | SameAccountRetryResult | undefined;
    /**
     * Releases a returned same-account recovery that will not be sent: a rejected
     * account ID, selection revocation, changed model/agent, a user interrupt,
     * a non-shutdown terminal event for a retry without an output pin,
     * forgetting/deletion or eviction. Receives the original callback
     * input and returned accountId, once, never for a consumed recovery.
     * Awaited before later selection for the session; errors are logged and swallowed.
     * A callback that declines or throws must clean up its own uncommitted state.
     */
    dropSameAccountRetry?(input: SameAccountRetryInput & SameAccountRetryResult): Promise<void> | void;
    /**
     * Called once per attempt when it ends: an HTTP response body finished,
     * errored or was cancelled; an HTTP response with an error status or no
     * body arrived; an event's verdict said `done` or `error`; or the attempt
     * was abandoned (see `AttemptEndReason`). Errors are logged and never
     * reach the host. The retry hook waits for this call to settle before it
     * decides, so a plugin that records a refusal here has it in place when
     * `chooseAccount` runs again.
     */
    onAttemptEnd?(attempt: Attempt<A>, outcome: AttemptOutcome, context?: AdapterHookContext): Promise<void> | void;
}
export interface OpenCode2AuthLogger {
    warn(message: string, data?: unknown): void;
    /** Retry decisions and local 429 replies, without account details or provider error contents. */
    info?(message: string, data?: unknown): void;
}
export interface InstallOpenCode2AuthOptions {
    /**
     * Opt in to acting only on this plugin's login. Extract the request-bound
     * prepared secret from the host's transport headers (not global connection
     * state). The installer compares it byte for byte with
     * `placeholderSecret(adapter.providerID)`; any other value passes untouched.
     * `model.request` becomes a no-op; selection and rewrites happen at transport.
     */
    readonly gateOnPlaceholder?: {
        readonly credential: (headers: Headers) => string | undefined;
        /**
         * Refuse misplaced placeholders before selecting an account. The placeholder
         * must occur in exactly one header and be the extracted secret. Receives a
         * carrier header name for the refusal message. Also runs the handshake URL
         * rewrite before applying account headers to the draft. Opt-in only.
         */
        readonly refuseMisplaced?: (header: string) => string;
    };
    /**
     * Values that must never reach the wire, normally the placeholder the host
     * holds as its credential. Defaults to the placeholder secret for the
     * adapter's provider. With `gateOnPlaceholder`, that placeholder is always
     * forbidden, even if this list is customized.
     */
    readonly hostCredentials?: readonly string[];
    /** Most attempts kept before the oldest is abandoned and dropped. */
    readonly maxRecords?: number;
    /**
     * Number of host retries, default 10 (next-attempt labels 2 through 11).
     * Remaining retries, including the one being decided, are
     * hostRetryLimit + 2 - hostAttempt. With none available, limit holds and
     * reroutes keep the host's decision and release their choice.
     */
    readonly hostRetryLimit?: number;
    /**
     * Reject chooser results naming a request-excluded account (default false).
     * A rejected choice warns and acts like undefined: the host decides in retry,
     * and request selection stops with no-account. Without this option, chooser
     * results retain their existing meaning, except that local 429 retries always
     * reject excluded accounts.
     *
     * The host supplies no logical request id. The first later attempt of the
     * same session and kind consumes a queued retry's exclusions. If another
     * attempt is in flight, that binding warns but keeps the exclusions. A new
     * concurrent request can therefore inherit them; if it consumes the retry
     * first, the actual retry instead starts a fresh token without them.
     */
    readonly enforceRequestExclusion?: boolean;
    readonly logger?: OpenCode2AuthLogger;
}
/**
 * Why the retry hook decided as it did:
 *
 * - `reroute`: after a local or provider rate limit before any output,
 *   `chooseAccount` picked an account to retry on at once;
 * - `output-started`: output reached the user without a safe continuation, so no retry;
 * - `continue-same-account`: a witnessed transport read failure after output, with
 *   adapter-approved identity preservation; keeps the host's continuation and delay;
 * - `no-account`: the attempt had no account, so no retry;
 * - `local-limit-host-decides`: no retry was arranged after a local 429, so the
 *   host's own decision stands and a retry chooses afresh;
 * - `host-decides-last-account`: refused for a limit before any output, but
 *   no other account can serve the next attempt, so the host's own decision
 *   (its wait, or its refusal to retry) stands and the next attempt may go
 *   to the refused account again;
 * - `hold`: an explicit adapter wait on the refused account, before output;
 * - `wait-then-reselect`: wait without reserving the next account;
 * - `adapter-veto`: the attributed adapter disposition forbids host replay;
 * - `same-account`: the adapter requested immediate recovery on the same route,
 *   without account selection, before output;
 * - `host-decides`: no limit was recognised, or the failing call cannot be
 *   attributed safely (ambiguous attempts or mixed ownership in a gated
 *   session), so the host's decision stands.
 */
export type RetryReason = 'reroute' | 'hold' | 'wait-then-reselect' | 'adapter-veto' | 'same-account' | 'continue-same-account' | 'output-started' | 'no-account' | 'local-limit-host-decides' | 'host-decides-last-account' | 'host-decides';
/**
 * The hook that picked an account. Normally `model.request`; a transport hook
 * picks only when the host skipped `model.request` for that request, which a
 * plugin may want to log as a host change.
 */
export type SelectingHook = 'model.request' | 'http.request' | 'experimental.ws.handshake';
/**
 * Every event that belongs to one attempt carries it as `handle` (the
 * `retry` event already uses `attempt` for the host's retry count).
 */
export interface OpenCode2AuthEvents<Q, A = unknown> {
    /** An account was picked for a model request. */
    readonly select: AccountRequest & {
        readonly hook: SelectingHook;
        readonly previousAccountId?: string;
        readonly rerouteFrom?: ChooseAccountInput['rerouteFrom'];
        readonly handle: Attempt<A>;
    };
    /** A quota reading, attributed through this installer's own record. */
    readonly quota: AccountRequest & {
        readonly transport: Transport;
        readonly status?: number;
        readonly quota: Q;
        readonly handle: Attempt<A>;
    };
    /**
     * An account-level refusal. The retry hook waits for every listener of
     * this event before asking the host to retry, so a plugin that marks the
     * account limited here has the mark in place when `chooseAccount` runs.
     */
    readonly limit: AccountRequest & {
        readonly via: Transport | 'error';
        readonly limit: LimitSignal;
        readonly outputStarted: boolean;
        readonly handle: Attempt<A>;
    };
    /** The retry hook ran for this provider. */
    readonly retry: {
        readonly sessionID: string;
        readonly accountId?: string;
        readonly kind?: RequestKind;
        readonly attempt: number;
        readonly reason: RetryReason;
        readonly hostDecision: SessionRetryDecision;
        readonly decision: SessionRetryDecision;
        /** The attempt the decision was about, when it had an account. */
        readonly handle?: Attempt<A>;
    };
}
export type OpenCode2AuthEventName = keyof OpenCode2AuthEvents<unknown>;
export interface OpenCode2AuthInstallation<Q, A = unknown> {
    /**
     * Listens to an event. Listener errors are logged and never reach the
     * host. Returns a function that removes the listener.
     */
    on<E extends OpenCode2AuthEventName>(event: E, listener: (payload: OpenCode2AuthEvents<Q, A>[E]) => void | Promise<void>): () => void;
    /**
     * The account of the newest attempt of a session and request kind (after
     * any `answeredBy` rebind). With several attempts of one session and kind
     * in flight it names only the newest; each attempt's own account is on its
     * handle.
     */
    accountFor(sessionID: string, kind: RequestKind): string | undefined;
    /**
     * Drops every attempt and revokes in-flight auth selections of a session.
     * Session deletion does this itself. Later requests may reuse the session id.
     * Foreign transport history survives until dispose: an old foreign call can
     * still retry under that reused id, so forgetting cannot clear retry taint.
     */
    forgetSession(sessionID: string): void;
    /** Number of attempts held. */
    readonly size: number;
    /**
     * Aborts hook signals, abandons open attempts and waits up to two seconds
     * for adapter work before removing hooks. Late owned HTTP responses are
     * refused unless the installer produced a local 429. Only onAttemptEnd is
     * called during disposal, once per open attempt with an aborted signal.
     * Plugins must release any reserved choices
     * in their own dispose; the installer does not call the drop hooks here.
     */
    dispose(): Promise<void>;
}
export {};
