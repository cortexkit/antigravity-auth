/**
 * Optional THALAMUS routing for vault mode, billing, wait and fallback reports,
 * and advisory turn notes. Account ids are vault account ids, not local pool
 * rows. Nothing is persisted here; plugins on routes the runner does not serve
 * get no turn notes.
 */
import { type CacheChainReason, type CacheWarmStopReason } from './cache-policy.js';
export type { CacheChainReason, CacheTouchInput, CacheWarmStoppedInput, CacheWarmStopReason, SessionCacheHours, SessionCachePolicy, SessionCacheTtl, SessionKeepWarmMode, SessionToolWait, } from './cache-policy.js';
export { CACHE_WARM_STOP_REASONS, isCacheWarmStopReason, reportCacheTouch, reportCacheWarmStopped, sessionCachePolicy, sessionToolWait, } from './cache-policy.js';
/** An eligible vault route, not a local pool row. */
export interface RoutingCandidate {
    /** Vault account id, not the plugin's route id. */
    accountId: string;
    credentialId: string;
}
type ContinueExhaustion = {
    /** Vault account id, not the plugin's route id. */
    accountId: string;
    credentialId: string;
    /** When the limit or sign-in signal was observed, in Unix milliseconds. */
    observedAtMs: number;
} & ({
    limitWindow: 'five_hour' | 'seven_day';
    /** Scoped quota group matching `^[a-z0-9._-]{1,64}$`. */
    pool?: string;
    /** Reset time in Unix milliseconds. */
    resetsAtMs?: number;
    /** Non-negative seconds until retry, rounded down. */
    retryAfterS?: number;
} | {
    limitWindow: 'signed_out';
    pool?: never;
    resetsAtMs?: never;
    retryAfterS?: never;
});
export type AskRoutingInput<Candidate extends RoutingCandidate = RoutingCandidate, Refusals extends boolean = false> = {
    sessionId: string;
    provider: string;
    modelId: string;
    /**
     * Marks the run's own model step for Thalamus's per-step spending check.
     * Leave it out for side requests (titles, summaries, compaction, warms) and forks.
     */
    step?: 'main';
    /**
     * The routable set: routes the vault allows, minus any the user's own rules
     * exclude. It is not the account the plugin's local selection would choose,
     * so it can include routes that selection would skip for model or quota
     * reasons; routing picks among them.
     */
    candidates: readonly Candidate[];
    /** Defaults to 1500 ms, above routing's normal tail; clamped to 1–2000 ms. */
    deadlineMs?: number;
    /** Cancels the ask and rejects with the signal's abort reason. */
    signal?: AbortSignal;
    /** Opt in to refusals, which stop the request instead of using a local choice. */
    refusals?: Refusals;
    /**
     * Longest same-account hold, in seconds, that routing may advise. The
     * holdWaitMaxS helper from `./limits` caps it by the setting and the current
     * account's cache expiry, returning 0 when there is no accepted prompt cache
     * worth waiting for. Fractions are floored and negatives become 0. Omit it to leave
     * routing's default cap in force.
     */
    holdWaitMaxS?: number;
    /** Plugin sticky choice's vault credential id; an eligible-account hint, not a pin. */
    warmCredentialId?: string;
} & ({
    mode?: never;
    /** One id per question (e.g. a fresh UUID); reuse it only to retry that same question. */
    requestId?: string;
    exhausted?: never;
    /**
     * Set this only when the run holds no account yet. Routing then answers
     * "no account can be selected right now" with an
     * `account_selection_refused` / `account_selection_unavailable` refusal
     * instead of silence, and `askRoutingUntilCapacity` waits and re-asks
     * until an account is selected. While it waits, the plugin must not send
     * on its own login. Only `askRoutingUntilCapacity` sends
     * `waits_for_selection: true`; plain `askRouting` cannot wait, so it
     * ignores this field and sends the ask without it.
     */
    waitsForSelection?: boolean;
} | {
    /**
     * Ask routing whether a run should move off its pinned account. Send to
     * the selected account, or wait on it if the answer includes a hold.
     * With `refusals: true`, a `{refused}` answer means keep the run paused
     * on its account until the reset or, for `signed_out`, until the user
     * signs in. Use `askRoutingUntilCapacity` to retry capacity waits.
     */
    mode: 'continue';
    /** One id per question (e.g. a fresh UUID); reuse it only to retry that same question. */
    requestId: string;
    /** Required on a continue: a proved usage limit or a definite sign-in signal. */
    exhausted: ContinueExhaustion;
    /** A continue ask always comes from a run that already holds an account. */
    waitsForSelection?: never;
});
export interface RoutingHold {
    /** Uncapped advice from routing. The plugin must apply its own hold cap. */
    retry_after_ms: number;
}
export interface RoutingSelection<Candidate extends RoutingCandidate = RoutingCandidate> {
    /** The original eligible candidate, including any plugin-specific metadata. */
    candidate: Candidate;
    hold?: RoutingHold;
}
export type RoutingRefusal = {
    refused: {
        code: 'account_limit_exhausted' | 'account_selection_refused' | 'account_selection_final' | 'concurrency_full';
        routingCode?: string;
        reason?: string;
        retryAfterSecs?: number;
        resetsAtMs?: number;
    };
};
interface RoutingReportIdentity {
    sessionId: string;
    accountId: string;
    credentialId?: string;
}
export type BillingRequestKind = 'primary' | 'title' | 'compaction' | 'generate' | 'keep_warm' | 'prime';
export type BillingOutcome = 'completed' | 'cut' | 'failed';
/** Omit unread counts; zero represents a measured count, not a default. */
export interface BillingUsage {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cacheWrite5m?: number;
    cacheWrite1h?: number;
    reasoning?: number;
    reasoningIncludedInOutput?: boolean;
}
type FallbackBy = 'client' | 'provider';
type FallbackCause = 'refused_here' | 'round';
type BillingFallbackInput = {
    hostRequestId: string;
    requestedModel: string;
    category?: string;
    round?: {
        steps: number;
        steps_left: number;
    };
} & ({
    role: 'refused';
    by: FallbackBy;
    cause?: never;
    credited?: never;
} | {
    role: 'answer';
    by: 'client';
    cause: FallbackCause;
    credited?: boolean;
} | {
    role: 'answer';
    by: 'provider';
    cause: FallbackCause;
    credited?: never;
});
/** Keep this closed list aligned with the routing contract when adding a reason. */
export declare const PLUGIN_WAIT_REASONS: readonly ['account_limit', 'account_free', 'rate_limited', 'server_busy', 'quota_reading', 'routing_hold'];
export type PluginWaitReason = (typeof PLUGIN_WAIT_REASONS)[number];
/**
 * The exact message a plugin throws when its own cap ends a selection wait, or
 * returns as the `message` of a structured 400 error body instead. Plugins
 * throw it on a host that can only surface a thrown error (OpenCode 2's
 * pre-send hooks). Thalamus's runner recognises this whole message, in either
 * form, and nothing else, as an account wait
 * (`provider_code: "account_selection_refused"`), so the apps show the run
 * waiting for an account. Never edit it without updating Thalamus's recogniser
 * first, and never reuse it for another refusal.
 */
export declare const SELECTION_WAIT_ENDED_MESSAGE = "No account is available yet. The wait for an account ended; send the message again to keep waiting.";
/**
 * The exact message a plugin throws when routing answers that the only usable
 * account needs a new sign-in, or returns as the `message` of a structured 400
 * error body instead. Thalamus recognises this whole message, in either form,
 * as `provider_code: "auth_required"`, so the apps say to sign in again. The
 * same rules as `SELECTION_WAIT_ENDED_MESSAGE` apply.
 */
export declare const SIGN_IN_REQUIRED_MESSAGE = "The account for this agent needs a new sign-in. Sign in again, then send the message again.";
export type ReportRoutingInput = (RoutingReportIdentity & ({
    outcome: 'served';
    /**
     * Pass only rate-limit headers, never the whole response headers.
     * Values are forwarded unchanged; do not include tokens, emails or labels.
     */
    headers: Readonly<Record<string, string>>;
} | {
    outcome: 'exhausted';
    /** The exhausted quota window; keep scoped quota groups in `pool`. */
    window: '5h' | '7d';
    /**
     * Scoped quota group, such as Antigravity's `3p` or `gemini`.
     * Must match `^[a-z0-9._-]{1,64}$`. Routing compares names exactly, so
     * callers must lowercase names from elsewhere (e.g. `Fable` to `fable`).
     * Names are never rewritten here. Omit or pass `undefined` to block the
     * whole account; include to block only this pool.
     */
    pool?: string;
    /** Optional reset time in epoch milliseconds. */
    resetsAt?: number;
} | {
    /**
     * A provider's typed refusal that condemns the API key until it is
     * topped up, such as an exhausted prepaid balance. Never use for
     * 401, 403 or short rate limits.
     */
    outcome: 'credential_refused';
    credentialId: string;
    /**
     * What the provider actually sent: its own code from the structured
     * error (OpenRouter's `openrouter_credits`). When the body carries
     * no code, `http_<status>`, but only for a status the provider
     * documents with a single balance meaning (DeepSeek's `http_402`).
     * Never message text, and never a status with several meanings such
     * as 403 or 429. Must match `^[a-z0-9._-]{1,64}$`.
     */
    providerCode: string;
})) | (RoutingReportIdentity & {
    /**
     * Report a 429 or similar response that isn't a proved quota limit. With
     * no provider retry time, use the final attempt's receipt time + 5,000 ms.
     * Routing blocks only new admissions on the account until `retryAtMs`.
     * The session's pin stays: wait until `retryAtMs` and retry the run on
     * the same account. For a proved quota limit, report `exhausted` and ask
     * routing to continue with the exhausted window. Use `credential_refused`
     * for an API key refused for any use.
     */
    kind: 'transient_backoff';
    /** Absolute retry time in Unix milliseconds. */
    retryAtMs: number;
    providerCode?: string;
}) | {
    sessionId: string;
    kind: 'turn_notes_supported';
    model: string;
    supported: boolean;
} | {
    sessionId: string;
    kind: 'turn_note_skipped';
    after_tool_use_id: string;
    reason: 'anchor_missing' | 'before_user_message' | 'unsupported_model' | 'not_oauth';
} | {
    sessionId: string;
    kind: 'wait';
    phase: 'start' | 'end';
    waitId: string;
    reason: PluginWaitReason;
    /** Absolute epoch-millisecond time of the next attempt. */
    nextMs?: number;
    attempt?: number;
    /** Fixed plugin text, never provider text, an account label or an id. */
    message?: string;
    outcome?: 'resumed' | 'cancelled' | 'abandoned';
} | {
    sessionId: string;
    kind: 'fallback_attempt';
    requestId: string;
    by: FallbackBy;
    cause: FallbackCause;
} | {
    sessionId: string;
    kind: 'billing';
    attemptId: string;
    requestKind: BillingRequestKind;
    credentialId: string;
    accountId?: string;
    provider: string;
    model: string;
    outcome: BillingOutcome;
    providerRequestId?: string;
    providerResponseId?: string;
    userMessageId?: string;
    status?: number;
    attempt?: number;
    chargeBasis?: 'subscription_included' | 'metered_api';
    usage?: BillingUsage;
    usageByModel?: readonly {
        modelUsed: string;
        usage: BillingUsage;
    }[];
    cache?: {
        ttlMs?: number;
        implicit?: true;
        warming?: {
            on: boolean;
            stopReason?: CacheWarmStopReason;
        };
        /**
         * Whether this request extended the session's server-side
         * conversation chain (a message thread, a previous_response_id
         * chain), and, when it did not, why it was sent in full.
         */
        chain?: {
            continued: boolean;
            reason?: CacheChainReason;
        };
    };
    fallback?: BillingFallbackInput;
};
/**
 * Read advisory input for request shaping, in landing order, without persisting
 * it. If no routing handle is available or the runner does not serve the route,
 * returns [].
 */
export declare function turnNotes(sessionId: string): readonly {
    afterToolUseId: string;
    text: string;
}[];
/**
 * Ask routing for an eligible vault route. Bridge failures and unfamiliar answers
 * yield undefined so the plugin can keep its own choice. Aborting rejects with
 * the signal's reason after the bridge settles or the join grace passes.
 * Opted-in routing refusals withhold selection. This does not admit routes. Callers never
 * pass an account the vault refused. Beyond that, a plugin may leave accounts
 * out only under a user-configured eligibility rule, such as a killswitch floor
 * the user turned on (the minimum share of a quota window an account must keep
 * to be offered) or a per-model account list. Plugins ship no floors of
 * their own by default. Routing's pick is final: never reject it under a local
 * floor or choose another account afterwards.
 */
export declare function askRouting<Candidate extends RoutingCandidate, Refusals extends boolean = false>(input: AskRoutingInput<Candidate, Refusals>): Promise<RoutingSelection<Candidate> | (Refusals extends true ? RoutingRefusal : never) | undefined>;
export type RoutingCapacityWaitReason = 'capacity' | 'no_answer' | 'selection';
/**
 * Retry the same routing question until capacity opens or routing gives a
 * different answer. An initial missing answer returns undefined as usual.
 * After a capacity refusal, retry a missing answer after one second: routing
 * already reported a full cap, and silence does not show capacity has opened.
 * A custom `sleep(ms, signal, { reason })` gets `capacity` after a capacity
 * refusal, `no_answer` after a missing answer during the wait, and `selection`
 * while routing has no account to select.
 * There is no overall deadline. Pass an AbortSignal when available; OpenCode 2's
 * WebSocket handshake has no AbortSignal.
 *
 * Each ask sends `waits_for_capacity: true`. Without that flag, the relay
 * maps a capacity refusal to `account_selection_final` so a caller that
 * cannot wait does not send past the cap.
 *
 * With `waitsForSelection: true` (only for a run that holds no account yet),
 * each ask also sends `waits_for_selection: true`. Routing then answers
 * "no account can be selected right now" with an `account_selection_refused`
 * refusal whose routing code is `account_selection_unavailable`, instead of
 * silence. The helper waits `retryAfterSecs` (clamped to 1–30 seconds, or one
 * second when missing) and asks again with the same request id, with no
 * overall cap. While it waits, the plugin must not send on its own login.
 * The wait ends on a selected account, any other refusal, a missing answer
 * outside a capacity wait, or cancellation. Without the flag that refusal is
 * returned as-is.
 */
export declare function askRoutingUntilCapacity<Candidate extends RoutingCandidate>(input: AskRoutingInput<Candidate, boolean>, options: {
    signal?: AbortSignal;
    now?: () => number;
    sleep?: (ms: number, signal: AbortSignal | undefined, details: {
        reason: RoutingCapacityWaitReason;
    }) => Promise<void>;
}): Promise<RoutingSelection<Candidate> | RoutingRefusal | undefined>;
/**
 * Report a vault request, account backoff, billing result, fallback attempt,
 * plugin wait or turn-note event without waiting for routing. Only contract
 * fields are sent, and all accessor failures are ignored. Headers must already
 * be limited to rate-limit headers by the caller; values are not filtered or
 * redacted here.
 */
export declare function reportRouting(input: ReportRoutingInput): void;
