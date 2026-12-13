/**
 * Optional THALAMUS routing for vault mode, billing, wait and fallback reports,
 * and advisory turn notes. Account ids are vault account ids, not local pool
 * rows. Nothing is persisted here; plugins on routes the runner does not serve
 * get no turn notes.
 */
import { createHash, randomUUID } from 'node:crypto';
import { isCacheWarmStopReason, } from './cache-policy.js';
import { routingHandle } from './handle.js';
const REQUEST_ID_MAX_LENGTH = 128;
// Give the bridge time to abandon the ask without waiting forever on a broken bridge.
const ASK_JOIN_GRACE_MS = 500;
const CAPACITY_RETRY_MS = 1_000;
// Bounds on routing's advice while no account can be selected; routing's own
// backoff starts at one second and doubles up to thirty.
const SELECTION_RETRY_MIN_MS = 1_000;
const SELECTION_RETRY_MAX_MS = 30_000;
export { CACHE_WARM_STOP_REASONS, isCacheWarmStopReason, reportCacheTouch, reportCacheWarmStopped, sessionCachePolicy, sessionToolWait, } from './cache-policy.js';
/** Keep this closed list aligned with the routing contract when adding a reason. */
export const PLUGIN_WAIT_REASONS = [
    'account_limit',
    'account_free',
    'rate_limited',
    'server_busy',
    'quota_reading',
    'routing_hold',
];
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
export const SELECTION_WAIT_ENDED_MESSAGE = 'No account is available yet. The wait for an account ended; send the message again to keep waiting.';
/**
 * The exact message a plugin throws when routing answers that the only usable
 * account needs a new sign-in, or returns as the `message` of a structured 400
 * error body instead. Thalamus recognises this whole message, in either form,
 * as `provider_code: "auth_required"`, so the apps say to sign in again. The
 * same rules as `SELECTION_WAIT_ENDED_MESSAGE` apply.
 */
export const SIGN_IN_REQUIRED_MESSAGE = 'The account for this agent needs a new sign-in. Sign in again, then send the message again.';
function isObject(value) {
    return typeof value === 'object' && value !== null;
}
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}
function isBoundedControlFreeString(value, maxLength) {
    return (isNonEmptyString(value) &&
        value.length <= maxLength &&
        !/\p{Cc}/u.test(value));
}
function isRoutingCode(value) {
    return typeof value === 'string' && /^[a-z0-9._-]{1,64}$/.test(value);
}
function isFallbackBy(value) {
    return value === 'client' || value === 'provider';
}
function isFallbackCause(value) {
    return value === 'refused_here' || value === 'round';
}
function continueExhaustion(value) {
    if (!isObject(value) || Array.isArray(value))
        return undefined;
    const { accountId, credentialId, limitWindow, observedAtMs } = value;
    if (!isBoundedControlFreeString(accountId, 256) ||
        !isBoundedControlFreeString(credentialId, 256) ||
        typeof observedAtMs !== 'number' ||
        !Number.isSafeInteger(observedAtMs) ||
        observedAtMs <= 0 ||
        (limitWindow !== 'five_hour' &&
            limitWindow !== 'seven_day' &&
            limitWindow !== 'signed_out'))
        return undefined;
    const exhausted = {
        account: accountId,
        credential_id: credentialId,
        limit_window: limitWindow,
        observed_at_ms: observedAtMs,
    };
    if (limitWindow === 'signed_out') {
        if ('pool' in value || 'resetsAtMs' in value || 'retryAfterS' in value)
            return undefined;
        return exhausted;
    }
    const { pool, resetsAtMs, retryAfterS } = value;
    if ((pool !== undefined && !isRoutingCode(pool)) ||
        (resetsAtMs !== undefined &&
            (typeof resetsAtMs !== 'number' ||
                !Number.isSafeInteger(resetsAtMs) ||
                resetsAtMs <= 0)) ||
        (retryAfterS !== undefined &&
            (typeof retryAfterS !== 'number' ||
                !Number.isFinite(retryAfterS) ||
                retryAfterS < 0)))
        return undefined;
    return {
        ...exhausted,
        ...(pool !== undefined ? { pool } : {}),
        ...(resetsAtMs !== undefined ? { resets_at_ms: resetsAtMs } : {}),
        ...(retryAfterS !== undefined
            ? { retry_after_s: Math.floor(retryAfterS) }
            : {}),
    };
}
// Readers class an unknown reason as unexplained, so a reason a plugin adds
// later passes as long as it is a plain code.
function billingChain(value) {
    if (!isObject(value) || Array.isArray(value))
        return;
    const { continued, reason } = value;
    if (typeof continued !== 'boolean')
        return;
    // A continued request was not sent in full, so a reason contradicts it.
    if (continued)
        return reason === undefined ? { continued } : undefined;
    return {
        continued,
        ...(typeof reason === 'string' && /^[a-z0-9_]{1,64}$/.test(reason)
            ? { reason }
            : {}),
    };
}
function billingCache(value) {
    if (!isObject(value) || Array.isArray(value))
        return;
    const { ttlMs, implicit, warming, chain } = value;
    const cache = {};
    // Conflicting lifetime claims cannot prove what the request cached.
    if (!(ttlMs !== undefined && implicit !== undefined)) {
        if (typeof ttlMs === 'number' && Number.isSafeInteger(ttlMs) && ttlMs > 0) {
            cache.ttl_ms = ttlMs;
        }
        else if (implicit === true) {
            cache.implicit = true;
        }
    }
    if (isObject(warming) && !Array.isArray(warming)) {
        const { on, stopReason } = warming;
        if (typeof on === 'boolean') {
            cache.warming = {
                on,
                ...(!on && isCacheWarmStopReason(stopReason)
                    ? { stop_reason: stopReason }
                    : {}),
            };
        }
    }
    const sentChain = billingChain(chain);
    if (sentChain)
        cache.chain = sentChain;
    return Object.keys(cache).length > 0 ? cache : undefined;
}
function billingFallbackRound(value) {
    if (!isObject(value) || Array.isArray(value))
        return;
    const { steps, steps_left } = value;
    if (typeof steps !== 'number' ||
        typeof steps_left !== 'number' ||
        !Number.isSafeInteger(steps) ||
        !Number.isSafeInteger(steps_left) ||
        steps_left < 0 ||
        steps_left > steps)
        return;
    return { steps, steps_left };
}
function billingFallback(value) {
    if (!isObject(value) || Array.isArray(value))
        return;
    const { hostRequestId, role, by, requestedModel, category, cause, credited } = value;
    if (!isBoundedControlFreeString(hostRequestId, 256) ||
        !isNonEmptyString(requestedModel) ||
        !isFallbackBy(by) ||
        (role !== 'refused' && role !== 'answer'))
        return;
    if (role === 'answer' ? !isFallbackCause(cause) : 'cause' in value)
        return;
    const round = billingFallbackRound(value.round);
    return {
        host_request_id: hostRequestId,
        role,
        by,
        requested_model: requestedModel,
        ...(typeof category === 'string' && /^[a-z0-9_-]{1,64}$/.test(category)
            ? { category }
            : {}),
        ...(role === 'answer' ? { cause } : {}),
        ...(role === 'answer' && by === 'client' && typeof credited === 'boolean'
            ? { credited }
            : {}),
        ...(round ? { round } : {}),
    };
}
function billingUsage(value) {
    if (!isObject(value) || Array.isArray(value))
        return;
    const usage = {};
    for (const [inputKey, payloadKey] of [
        ['input', 'input'],
        ['output', 'output'],
        ['cacheRead', 'cache_read'],
        ['cacheWrite', 'cache_write'],
        ['cacheWrite5m', 'cache_write_5m'],
        ['cacheWrite1h', 'cache_write_1h'],
        ['reasoning', 'reasoning'],
    ]) {
        const count = value[inputKey];
        if (typeof count === 'number' &&
            Number.isSafeInteger(count) &&
            count >= 0) {
            usage[payloadKey] = count;
        }
    }
    const reasoningIncludedInOutput = value.reasoningIncludedInOutput;
    if (typeof reasoningIncludedInOutput === 'boolean') {
        usage.reasoning_included_in_output = reasoningIncludedInOutput;
    }
    return Object.keys(usage).length > 0 ? usage : undefined;
}
/**
 * Read advisory input for request shaping, in landing order, without persisting
 * it. If no routing handle is available or the runner does not serve the route,
 * returns [].
 */
export function turnNotes(sessionId) {
    try {
        const handle = routingHandle(sessionId);
        if (!handle)
            return [];
        const read = handle.turn_notes;
        if (typeof read !== 'function')
            return [];
        const answer = read.call(handle);
        if (isObject(answer) && typeof answer.then === 'function') {
            void Promise.resolve(answer).catch(() => { });
            return [];
        }
        if (!Array.isArray(answer))
            return [];
        const notes = [];
        const encoder = new TextEncoder();
        for (const entry of answer) {
            try {
                if (!isObject(entry) || Array.isArray(entry))
                    continue;
                const afterToolUseId = entry.after_tool_use_id;
                const text = entry.text;
                if (typeof afterToolUseId !== 'string' ||
                    afterToolUseId.length === 0 ||
                    typeof text !== 'string' ||
                    // A whitespace-only note says nothing and a provider may refuse it.
                    text.trim().length === 0 ||
                    encoder.encode(text).byteLength > 16_384)
                    continue;
                notes.push({ afterToolUseId, text });
            }
            catch {
                // One unreadable note entry must not hide its valid neighbours.
            }
        }
        return notes;
    }
    catch {
        // Turn notes are optional and must not break request shaping.
        return [];
    }
}
function candidateView(candidates) {
    const accounts = [];
    for (const { accountId, credentialId } of candidates) {
        if (isNonEmptyString(accountId) &&
            isBoundedControlFreeString(credentialId, 256)) {
            accounts.push({ account_id: accountId, credential_id: credentialId });
        }
    }
    const lines = accounts
        .map(({ account_id, credential_id }) => Buffer.from(`${account_id}\t${credential_id}\n`, 'utf8'))
        .sort(Buffer.compare);
    const hash = createHash('sha256');
    for (const line of lines)
        hash.update(line);
    return { view_digest: hash.digest('hex'), accounts };
}
function selectionFor(answer, candidates) {
    if (!isObject(answer))
        return undefined;
    const accountId = answer.account_id;
    const credentialId = answer.credential_id;
    if (typeof accountId !== 'string')
        return undefined;
    if (credentialId !== undefined && typeof credentialId !== 'string') {
        return undefined;
    }
    const candidate = candidates.find((route) => route.accountId === accountId &&
        (credentialId === undefined || route.credentialId === credentialId));
    if (!candidate)
        return undefined;
    const hold = answer.hold;
    const retryAfterMs = isObject(hold) ? hold.retry_after_ms : undefined;
    if (typeof retryAfterMs === 'number' &&
        Number.isFinite(retryAfterMs) &&
        retryAfterMs >= 0) {
        return { candidate, hold: { retry_after_ms: retryAfterMs } };
    }
    return { candidate };
}
function refusalFor(value) {
    if (!isObject(value))
        return undefined;
    const code = value.code;
    if (code !== 'account_limit_exhausted' &&
        code !== 'account_selection_refused' &&
        code !== 'account_selection_final' &&
        code !== 'concurrency_full') {
        return undefined;
    }
    const refused = { code };
    const { routing_code: routingCode, reason } = value;
    if (isRoutingCode(routingCode))
        refused.routingCode = routingCode;
    if (isRoutingCode(reason))
        refused.reason = reason;
    const retryAfterSecs = value.retry_after_secs;
    if (typeof retryAfterSecs === 'number' &&
        Number.isFinite(retryAfterSecs) &&
        retryAfterSecs >= 0) {
        refused.retryAfterSecs = retryAfterSecs;
    }
    const resetsAtMs = value.resets_at_ms;
    if (typeof resetsAtMs === 'number' &&
        Number.isSafeInteger(resetsAtMs) &&
        resetsAtMs > 0) {
        refused.resetsAtMs = resetsAtMs;
    }
    else if (code === 'concurrency_full') {
        return undefined;
    }
    return { refused };
}
export function askRouting(input) {
    return askRoutingOnce(input, false);
}
async function askRoutingOnce(input, waitsForCapacity) {
    const interrupted = Symbol();
    let signal;
    let timer;
    let onAbort;
    try {
        signal = input.signal;
        signal?.throwIfAborted();
        const request = {
            provider: input.provider,
            modelId: input.modelId,
        };
        const { requestId } = input;
        if (input.mode === 'continue') {
            if (!isBoundedControlFreeString(requestId, REQUEST_ID_MAX_LENGTH))
                return undefined;
            const exhausted = continueExhaustion(input.exhausted);
            if (!exhausted)
                return undefined;
            request.mode = 'continue';
            request.request_id = requestId;
            request.exhausted = exhausted;
        }
        else if (input.mode === undefined &&
            isBoundedControlFreeString(requestId, REQUEST_ID_MAX_LENGTH)) {
            request.request_id = requestId;
        }
        if (input.step === 'main')
            request.step = 'main';
        const handle = routingHandle(input.sessionId);
        if (!handle)
            return undefined;
        const accountFor = handle.accountFor;
        if (typeof accountFor !== 'function')
            return undefined;
        const requested = input.deadlineMs ?? 1500;
        const deadlineMs = Number.isNaN(requested)
            ? 1500
            : Math.min(2000, Math.max(1, requested));
        const stopped = new Promise((resolve) => {
            const stop = () => resolve(interrupted);
            if (signal) {
                onAbort = stop;
                signal.addEventListener('abort', onAbort, { once: true });
            }
            timer = setTimeout(stop, deadlineMs);
            timer.unref();
        });
        const cap = input.holdWaitMaxS;
        if (typeof cap === 'number' && Number.isFinite(cap)) {
            request.hold_wait_max_s = Math.max(0, Math.floor(cap));
        }
        if (input.refusals === true)
            request.refusals = true;
        if (waitsForCapacity)
            request.waits_for_capacity = true;
        if (waitsForCapacity && sendsSelectionWait(input))
            request.waits_for_selection = true;
        const warmCredentialId = input.warmCredentialId;
        if (isBoundedControlFreeString(warmCredentialId, 256) &&
            input.candidates.some((candidate) => candidate.credentialId === warmCredentialId)) {
            request.warm_credential = warmCredentialId;
        }
        const candidates = candidateView(input.candidates);
        // A first ask with nothing usable sends no view, so routing is unrestricted
        // as before. A continue ask always sends one: an empty view after the only
        // account was refused tells routing nothing is left to offer, where a
        // missing view would let it hand back the refused account.
        if (candidates.accounts.length > 0 || request.mode === 'continue')
            request.candidates = candidates;
        signal?.throwIfAborted();
        const pending = accountFor.call(handle, request, signal ? { deadlineMs, signal } : { deadlineMs });
        if (!isObject(pending) || typeof pending.then !== 'function')
            return undefined;
        const bridge = Promise.resolve(pending);
        const answer = await Promise.race([bridge, stopped]);
        if (answer === interrupted) {
            clearTimeout(timer);
            const grace = new Promise((resolve) => {
                timer = setTimeout(resolve, ASK_JOIN_GRACE_MS);
                timer.unref();
            });
            await Promise.race([bridge, grace]);
            return undefined;
        }
        signal?.throwIfAborted();
        if (input.refusals === true && isObject(answer) && 'refused' in answer) {
            return refusalFor(answer.refused);
        }
        return selectionFor(answer, input.candidates);
    }
    catch {
        // The process-global bridge is optional and must not break authentication.
        return undefined;
    }
    finally {
        clearTimeout(timer);
        if (onAbort)
            signal?.removeEventListener('abort', onAbort);
        signal?.throwIfAborted();
    }
}
/**
 * Whether the waiting helper puts `waits_for_selection: true` on the wire for
 * this ask. A continue ask is excluded at runtime as well as by type, because
 * its run already holds an account.
 */
function sendsSelectionWait(input) {
    return input.waitsForSelection === true && input.mode !== 'continue';
}
function selectionRetryMs(retryAfterSecs) {
    if (retryAfterSecs === undefined)
        return SELECTION_RETRY_MIN_MS;
    return Math.min(SELECTION_RETRY_MAX_MS, Math.max(SELECTION_RETRY_MIN_MS, retryAfterSecs * 1000));
}
async function sleepForCapacity(ms, signal) {
    do {
        signal?.throwIfAborted();
        // A delay above the platform timer limit would fire almost immediately.
        const delay = Math.min(ms, 2_147_483_647);
        await new Promise((resolve, reject) => {
            function onAbort() {
                clearTimeout(timer);
                reject(signal?.reason);
            }
            const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
            }, delay);
            timer.unref();
            signal?.addEventListener('abort', onAbort, { once: true });
        });
        ms -= delay;
    } while (ms > 0);
}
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
export async function askRoutingUntilCapacity(input, options) {
    const { signal = input.signal, now = Date.now, sleep = sleepForCapacity, } = options;
    signal?.throwIfAborted();
    const request = input.mode === 'continue'
        ? { ...input, refusals: true, signal }
        : {
            ...input,
            refusals: true,
            signal,
            requestId: isBoundedControlFreeString(input.requestId, REQUEST_ID_MAX_LENGTH)
                ? input.requestId
                : randomUUID(),
        };
    const waitsForSelection = sendsSelectionWait(request);
    let waitingForCapacity = false;
    while (true) {
        signal?.throwIfAborted();
        const answer = await askRoutingOnce(request, true);
        signal?.throwIfAborted();
        let waitMs = CAPACITY_RETRY_MS;
        let reason;
        if (answer &&
            'refused' in answer &&
            answer.refused.code === 'concurrency_full' &&
            answer.refused.resetsAtMs !== undefined) {
            waitingForCapacity = true;
            const remainingMs = answer.refused.resetsAtMs - now();
            waitMs = remainingMs < 0 ? CAPACITY_RETRY_MS : remainingMs;
            reason = 'capacity';
        }
        else if (waitsForSelection &&
            answer &&
            'refused' in answer &&
            answer.refused.code === 'account_selection_refused' &&
            answer.refused.routingCode === 'account_selection_unavailable') {
            waitMs = selectionRetryMs(answer.refused.retryAfterSecs);
            reason = 'selection';
        }
        else if (answer === undefined && waitingForCapacity) {
            reason = 'no_answer';
        }
        else {
            return answer;
        }
        signal?.throwIfAborted();
        try {
            await sleep(waitMs, signal, { reason });
        }
        finally {
            signal?.throwIfAborted();
        }
    }
}
/**
 * Report a vault request, account backoff, billing result, fallback attempt,
 * plugin wait or turn-note event without waiting for routing. Only contract
 * fields are sent, and all accessor failures are ignored. Headers must already
 * be limited to rate-limit headers by the caller; values are not filtered or
 * redacted here.
 */
export function reportRouting(input) {
    try {
        const sessionId = input.sessionId;
        const handle = routingHandle(sessionId);
        if (!handle)
            return;
        const report = handle.report;
        if (typeof report !== 'function')
            return;
        let payload;
        if ('kind' in input) {
            switch (input.kind) {
                case 'transient_backoff': {
                    const { accountId, credentialId, retryAtMs, providerCode } = input;
                    if (!isNonEmptyString(sessionId) ||
                        !isNonEmptyString(accountId) ||
                        !Number.isSafeInteger(retryAtMs) ||
                        retryAtMs <= 0 ||
                        (credentialId !== undefined &&
                            !isBoundedControlFreeString(credentialId, 256)) ||
                        (providerCode !== undefined &&
                            !isBoundedControlFreeString(providerCode, 128)))
                        return;
                    payload = {
                        kind: 'transient_backoff',
                        account_id: accountId,
                        ...(credentialId !== undefined
                            ? { credential_id: credentialId }
                            : {}),
                        retry_at_ms: retryAtMs,
                        ...(providerCode !== undefined
                            ? { provider_code: providerCode }
                            : {}),
                    };
                    break;
                }
                case 'wait': {
                    const { phase, waitId, reason, nextMs, attempt, message, outcome } = input;
                    if (!isNonEmptyString(sessionId) ||
                        (phase !== 'start' && phase !== 'end') ||
                        !isNonEmptyString(waitId) ||
                        waitId.length > 64 ||
                        /[^A-Za-z0-9._:-]/.test(waitId) ||
                        !PLUGIN_WAIT_REASONS.includes(reason))
                        return;
                    payload = {
                        kind: 'wait',
                        phase,
                        wait_id: waitId,
                        reason,
                        ...(typeof nextMs === 'number' &&
                            Number.isSafeInteger(nextMs) &&
                            nextMs > 0
                            ? { next_ms: nextMs }
                            : {}),
                        ...(typeof attempt === 'number' &&
                            Number.isInteger(attempt) &&
                            attempt >= 1
                            ? { attempt }
                            : {}),
                        ...(typeof message === 'string' &&
                            message.length >= 1 &&
                            message.length <= 160 &&
                            !/\p{Cc}/u.test(message)
                            ? { message }
                            : {}),
                        ...(phase === 'end' &&
                            (outcome === 'resumed' ||
                                outcome === 'cancelled' ||
                                outcome === 'abandoned')
                            ? { outcome }
                            : {}),
                    };
                    break;
                }
                case 'fallback_attempt': {
                    const { requestId, by, cause } = input;
                    if (!isNonEmptyString(sessionId) ||
                        !isBoundedControlFreeString(requestId, 256) ||
                        !isFallbackBy(by) ||
                        !isFallbackCause(cause))
                        return;
                    payload = {
                        kind: 'fallback_attempt',
                        request_id: requestId,
                        by,
                        cause,
                    };
                    break;
                }
                case 'billing': {
                    const { attemptId, requestKind, credentialId, provider, model, outcome, accountId, providerRequestId, providerResponseId, userMessageId, status, attempt, chargeBasis, usage: inputUsage, usageByModel: inputUsageByModel, cache: inputCache, } = input;
                    if (!isNonEmptyString(attemptId) ||
                        !isNonEmptyString(credentialId) ||
                        !isNonEmptyString(provider) ||
                        !isNonEmptyString(model) ||
                        (requestKind !== 'primary' &&
                            requestKind !== 'title' &&
                            requestKind !== 'compaction' &&
                            requestKind !== 'generate' &&
                            requestKind !== 'keep_warm' &&
                            requestKind !== 'prime') ||
                        (outcome !== 'completed' &&
                            outcome !== 'cut' &&
                            outcome !== 'failed'))
                        return;
                    const usage = billingUsage(inputUsage);
                    const cache = billingCache(inputCache);
                    let fallback;
                    try {
                        fallback = billingFallback(input.fallback);
                    }
                    catch {
                        // Unreadable fallback metadata must not suppress billing.
                    }
                    const usageByModel = [];
                    if (Array.isArray(inputUsageByModel)) {
                        for (const entry of inputUsageByModel) {
                            if (!isObject(entry) || Array.isArray(entry))
                                continue;
                            const modelUsed = entry.modelUsed;
                            if (!isNonEmptyString(modelUsed))
                                continue;
                            const modelUsage = billingUsage(entry.usage);
                            // Thalamus rejects the whole report when an entry has no usage
                            // object, so an entry without a valid reading is dropped.
                            if (!modelUsage)
                                continue;
                            usageByModel.push({ model_used: modelUsed, usage: modelUsage });
                        }
                    }
                    payload = {
                        kind: 'billing',
                        attempt_id: attemptId,
                        request_kind: requestKind,
                        credential_id: credentialId,
                        provider,
                        model,
                        outcome,
                        ...(isNonEmptyString(accountId) ? { account_id: accountId } : {}),
                        ...(isNonEmptyString(providerRequestId)
                            ? { provider_request_id: providerRequestId }
                            : {}),
                        ...(isNonEmptyString(providerResponseId)
                            ? { provider_response_id: providerResponseId }
                            : {}),
                        ...(isNonEmptyString(userMessageId)
                            ? { user_message_id: userMessageId }
                            : {}),
                        ...(typeof status === 'number' &&
                            Number.isInteger(status) &&
                            status >= 0
                            ? { status }
                            : {}),
                        ...(typeof attempt === 'number' &&
                            Number.isInteger(attempt) &&
                            attempt >= 1
                            ? { attempt }
                            : {}),
                        ...(chargeBasis === 'subscription_included' ||
                            chargeBasis === 'metered_api'
                            ? { charge_basis: chargeBasis }
                            : {}),
                        ...(usage ? { usage } : {}),
                        ...(usageByModel.length > 0
                            ? { usage_by_model: usageByModel }
                            : {}),
                        ...(cache ? { cache } : {}),
                        ...(fallback ? { fallback } : {}),
                    };
                    break;
                }
                case 'turn_notes_supported': {
                    const { model, supported } = input;
                    if (typeof model !== 'string' ||
                        model.length === 0 ||
                        typeof supported !== 'boolean')
                        return;
                    payload = {
                        kind: 'turn_notes_supported',
                        model,
                        supported,
                    };
                    break;
                }
                case 'turn_note_skipped': {
                    const { after_tool_use_id, reason } = input;
                    if (typeof after_tool_use_id !== 'string' ||
                        after_tool_use_id.length === 0 ||
                        (reason !== 'anchor_missing' &&
                            reason !== 'before_user_message' &&
                            reason !== 'unsupported_model' &&
                            reason !== 'not_oauth'))
                        return;
                    payload = {
                        kind: 'turn_note_skipped',
                        after_tool_use_id,
                        reason,
                    };
                    break;
                }
                default:
                    return;
            }
        }
        else {
            const identity = {
                account_id: input.accountId,
                ...(input.credentialId !== undefined
                    ? { credential_id: input.credentialId }
                    : {}),
            };
            switch (input.outcome) {
                case 'served':
                    payload = { ...identity, outcome: 'served', headers: input.headers };
                    break;
                case 'exhausted': {
                    const { window, pool } = input;
                    if (window !== '5h' && window !== '7d')
                        return;
                    // An undefined pool means the whole account, as an omitted one does.
                    if (pool !== undefined && !isRoutingCode(pool))
                        return;
                    payload = {
                        ...identity,
                        outcome: 'exhausted',
                        window,
                        ...(pool ? { pool } : {}),
                        ...(input.resetsAt !== undefined
                            ? { resets_at: input.resetsAt }
                            : {}),
                    };
                    break;
                }
                case 'credential_refused': {
                    const { credentialId, providerCode } = input;
                    if (!isNonEmptyString(credentialId) ||
                        typeof providerCode !== 'string' ||
                        !/^[a-z0-9._-]{1,64}$/.test(providerCode))
                        return;
                    payload = {
                        ...identity,
                        outcome: 'credential_refused',
                        provider_code: providerCode,
                    };
                    break;
                }
                default:
                    return;
            }
        }
        // A broken bridge may return a rejected promise despite its void contract.
        const pending = report.call(handle, payload);
        if (isObject(pending) && typeof pending.then === 'function') {
            void Promise.resolve(pending).catch(() => { });
        }
    }
    catch {
        // Reporting must never change the result of an auth request.
    }
}
