import { MAX_TERMINAL_HOLD_MS } from '../limits/hold-bounds.js';
import { OpenCode2AuthError } from './errors.js';
import { placeholderSecret } from './integration.js';
import { watchServerSentEvents } from './sse.js';
export const DEFAULT_MAX_RECORDS = 512;
/** Cache-bound holds allow a one-hour cache lifetime plus maximum session jitter. */
export const MAX_RETRY_HOLD_MS = 3_621_000;
export { MAX_TERMINAL_HOLD_MS };
/**
 * The request header `model.request` sets to the attempt it started. The
 * host builds the HTTP request and the WebSocket handshake from the headers
 * `model.request` leaves, so `http.request` and `experimental.ws.handshake`
 * read it to find their own attempt among several of one session and kind,
 * and remove it: it never reaches the wire.
 */
export const ATTEMPT_HEADER = 'x-common-auth-attempt';
const keyOf = (sessionID, kind) => JSON.stringify([sessionID, kind]);
const scopeOf = (draft) => ({
    providerID: draft.model.providerID,
    modelID: draft.model.id,
    sessionID: draft.sessionID,
    agent: draft.agent,
    kind: draft.kind,
});
// A header value is a string or null, so an object under `headers` can only
// be the `{headers, attempt}` form.
function isHeadersResult(value) {
    const headers = value.headers;
    return typeof headers === 'object' && headers !== null;
}
/**
 * Forwards a response body and reports how it ended: read to the end
 * (`undefined`), errored, or cancelled by whoever was reading it.
 */
function trackBody(source, onEnd) {
    const reader = source.getReader();
    return new ReadableStream({
        async pull(controller) {
            let chunk;
            try {
                chunk = await reader.read();
            }
            catch (error) {
                onEnd({
                    reason: 'failed',
                    message: error instanceof Error ? error.message : String(error),
                });
                controller.error(error);
                return;
            }
            if (chunk.done) {
                onEnd();
                controller.close();
            }
            else {
                controller.enqueue(chunk.value);
            }
        },
        async cancel(reason) {
            onEnd({
                reason: 'cancelled',
                ...(reason === undefined ? {} : { message: String(reason) }),
            });
            await reader.cancel(reason);
        },
    });
}
/** Applies edits to a plain header record, replacing every spelling of each name. */
export function applyHeaderEdits(target, edits) {
    for (const [name, value] of Object.entries(edits)) {
        const lower = name.toLowerCase();
        for (const existing of Object.keys(target)) {
            if (existing.toLowerCase() === lower)
                delete target[existing];
        }
        if (value !== null)
            target[name] = value;
    }
}
function applyHeaderEditsTo(target, edits) {
    for (const [name, value] of Object.entries(edits)) {
        if (value === null)
            target.delete(name);
        else
            target.set(name, value);
    }
}
/**
 * Installs multi-account auth on OpenCode 2's own provider drivers. Every
 * hook is scoped to `adapter.providerID`:
 *
 * - `model.request` picks the account for one model call of a session and
 *   request kind, which starts a new attempt, sets its headers and marks the
 *   request with the attempt (`ATTEMPT_HEADER`);
 * - `http.request` and `experimental.ws.handshake` find the attempt by that
 *   mark, remove it and set the account headers again, because the host
 *   applies its own credential after `model.request`;
 * - `experimental.ws.send` (only when the adapter rewrites frames) rewrites
 *   each outgoing frame;
 * - `http.response` and `experimental.ws.receive` read quota, refusals,
 *   whether output has started and when the response ended, attributed to
 *   an attempt by the rules below;
 * - `retry` asks the host to retry at once when an account was refused
 *   before any output and `chooseAccount` names another account for the
 *   next attempt, keeps the host's decision when the refused account was the
 *   last one that can serve. After output, only a witnessed HTTP read failure
 *   with adapter-approved same-account continuation can keep the host's retry.
 *
 * Attribution. A send belongs to the attempt named by the mark
 * `model.request` left on it, so several attempts of one session and kind
 * can be in flight at once, each on its own account. An HTTP response
 * belongs to the attempt whose `http.request` produced its request object,
 * and to nothing else. The host hands `http.response` the request object the
 * `http.request` hooks left, so a different object means a later hook
 * replaced it; nothing then proves which send the response answers, and its
 * feedback is dropped rather than guessed by recency. A WebSocket frame
 * names no attempt, so frames go to the newest open attempt of their session
 * and kind that went out over WebSocket, and an older one is abandoned as
 * soon as a newer attempt of that session and kind begins or goes out over
 * WebSocket: the host runs one exchange at a time on a session's socket.
 * Anything else is attributed to no attempt and reaches no adapter callback
 * or listener.
 *
 * With `gateOnPlaceholder`, `model.request` is a no-op. Each transport hook
 * compares the host-prepared secret exactly, then selects a fresh attempt only
 * for an owned send. Request-object attribution therefore needs no attempt
 * header. Frames are owned by the latest handshake of their session and kind;
 * retry runs only when the session's latest transport was owned. The host's
 * retry hook has no request identity, so a session that has mixed owned and
 * foreign transports leaves failover and holds to the host. Identity-preserving
 * retries through `retrySameAccount` do not select an account and remain allowed.
 */
export async function installOpenCode2Auth(ctx, adapter, options = {}) {
    const registrations = [];
    try {
        return await installAuth(ctx, adapter, options, registrations);
    }
    catch (error) {
        // A failed install leaves no handle for the caller to clean up. A disposal
        // failure must neither skip another hook nor hide the installation error.
        await Promise.allSettled(registrations.map(async (registration) => registration.dispose()));
        throw error;
    }
}
async function installAuth(ctx, adapter, options, registrations) {
    const { providerID } = adapter;
    const ownership = options.gateOnPlaceholder;
    const owns = (headers) => ownership === undefined ||
        ownership.credential(headers) === placeholderSecret(providerID);
    const logger = options.logger;
    const maxRecords = Math.max(1, options.maxRecords ?? DEFAULT_MAX_RECORDS);
    const hostRetryLimit = options.hostRetryLimit ?? 10;
    // Retry labels start at 2; count the retry being decided as still available.
    const remainingHostRetries = (attempt) => hostRetryLimit + 2 - attempt;
    const forbidden = [
        ...(options.hostCredentials ?? [placeholderSecret(providerID)]),
        // An owned request must replace its placeholder even if a caller customizes
        // the list of other host credentials forbidden on the wire.
        ...(ownership ? [placeholderSecret(providerID)] : []),
    ].filter((value) => value !== '');
    /** Every attempt still held, oldest first. */
    const attempts = new Map();
    const byRequest = new WeakMap();
    /** Retries the retry hook asked for, by `sessionID:kind`. */
    const pendingRetries = new Map();
    // OpenCode can fall back to HTTP after a WebSocket handshake. The HTTP hook
    // carries no link to it, so keep the output account by session and kind.
    // An ambiguous send failure can leave the next request pinned or refused.
    // A terminal may belong to an earlier run, so only a user interrupt clears
    // the guard without an attributable reply, local refusal or session cleanup.
    const fallbackGuards = new Map();
    let warnedFallbackLimit = false;
    // A shared clock orders retries and terminal observations without retaining session state.
    let retryOrder = 0;
    // The host names only session/kind for frames and only session for retry.
    // A transport's prepared credential, never global login state, owns these.
    const ownedSockets = new Set();
    const latestTransportOwned = new Map();
    const transportSeen = new Map();
    const mixed = (sessionID) => {
        const seen = transportSeen.get(sessionID);
        return seen?.ownedSeen === true && seen.foreignSeen;
    };
    const recordTransport = (sessionID, owned) => {
        latestTransportOwned.set(sessionID, owned);
        const seen = transportSeen.get(sessionID) ?? {
            ownedSeen: false,
            foreignSeen: false,
        };
        if (owned)
            seen.ownedSeen = true;
        else
            seen.foreignSeen = true;
        transportSeen.set(sessionID, seen);
    };
    const transportOwned = (scope, headers) => {
        const refuse = ownership?.refuseMisplaced;
        const carriers = refuse
            ? [...headers].filter(([, value]) => value.includes(placeholderSecret(providerID)))
            : [];
        const owned = owns(headers) && (!refuse || carriers.length > 0);
        if (refuse) {
            if (carriers.length > 0 && (carriers.length !== 1 || !owned)) {
                recordTransport(scope.sessionID, false);
                throw new OpenCode2AuthError({
                    kind: 'placement-refused',
                    providerID,
                    sessionID: scope.sessionID,
                    requestKind: scope.kind,
                    message: refuse(carriers[0]?.[0] ?? ''),
                });
            }
        }
        recordTransport(scope.sessionID, owned);
        return owned;
    };
    let warnedUnprovenResponse = false;
    let warnedUnmarkedSend = false;
    const listeners = new Map();
    let seq = 0;
    let attemptOrder = 0;
    let disposed = false;
    /** Only active hook calls are held; forgetting never leaves a session tombstone. */
    const inFlight = new Map();
    const warn = (message, data) => {
        try {
            logger?.warn(message, data);
        }
        catch { }
    };
    const describe = (error) => error instanceof Error ? error.message : String(error);
    const retireRequest = (request) => {
        request.excluded.clear();
        delete request.outputRoute;
    };
    const exclusions = (request) => request.excluded.size === 0 ? {} : { excluded: [...request.excluded] };
    const rejectsExcluded = (accountId, input, request) => {
        if (!options.enforceRequestExclusion ||
            accountId === undefined ||
            !request.excluded.has(accountId))
            return false;
        warn('opencode2 auth ignored a chooser result for a request-excluded account', {
            sessionID: input.sessionID,
            kind: input.kind,
            phase: input.phase,
            accountId,
        });
        return true;
    };
    // Adapter choices may enqueue work by session. Serialize their consumption
    // and release so a new choice cannot overtake cleanup, even after forgetting.
    const choiceWork = new Map();
    const inChoiceOrder = (sessionID, run) => {
        const result = (choiceWork.get(sessionID) ?? Promise.resolve()).then(run);
        const settled = result.then(() => { }, () => { });
        choiceWork.set(sessionID, settled);
        void settled.then(() => {
            if (choiceWork.get(sessionID) === settled)
                choiceWork.delete(sessionID);
        });
        return result;
    };
    const afterChoiceWork = (sessionID, run) => {
        const pending = choiceWork.get(sessionID);
        return pending ? pending.then(() => afterChoiceWork(sessionID, run)) : run();
    };
    const releaseChoice = async (next) => {
        try {
            await adapter.dropChoice?.({ ...next.input, accountId: next.accountId });
        }
        catch (error) {
            warn('opencode2 auth dropChoice threw; the request is unaffected', {
                sessionID: next.input.sessionID,
                error: describe(error),
            });
        }
    };
    const releaseSameAccount = async (next) => {
        try {
            await adapter.dropSameAccountRetry?.({
                ...next.input,
                accountId: next.accountId,
            });
        }
        catch (error) {
            warn('opencode2 auth dropSameAccountRetry threw; the request is unaffected', {
                sessionID: next.input.sessionID,
                error: describe(error),
            });
        }
    };
    const releaseRetry = async (pending) => {
        if (pending.next)
            await releaseChoice(pending.next);
        if (pending.sameAccount)
            await releaseSameAccount(pending.sameAccount);
    };
    const discardPending = (key) => {
        const pending = pendingRetries.get(key);
        pendingRetries.delete(key);
        if (pending)
            void inChoiceOrder(pending.sessionID, () => releaseRetry(pending));
    };
    const emit = async (event, payload) => {
        const set = listeners.get(event);
        if (!set || set.size === 0)
            return;
        await Promise.all([...set].map(async (listener) => {
            try {
                await listener(payload);
            }
            catch (error) {
                warn('opencode2 auth listener threw; the request is unaffected', {
                    event,
                    error: describe(error),
                });
            }
        }));
    };
    const emitRetry = async (payload) => {
        const transports = new Set([...attempts.values()]
            .filter((rec) => rec.scope.sessionID === payload.sessionID)
            .map((rec) => rec.transport)
            .filter((transport) => transport !== undefined));
        const transport = payload.handle?.transport ??
            (transports.size === 1 ? [...transports][0] : 'unknown');
        try {
            logger?.info?.('opencode2 auth retry decision', {
                sessionID: payload.sessionID,
                transport,
                attempt: payload.attempt,
                reason: payload.reason === 'host-decides' && mixed(payload.sessionID)
                    ? 'mixed-session'
                    : payload.reason,
                retry: payload.decision.retry,
            });
        }
        catch { }
        await emit('retry', payload);
    };
    const deliverEnd = async (attempt, outcome) => {
        try {
            await adapter.onAttemptEnd?.(attempt, outcome);
        }
        catch (error) {
            warn('opencode2 auth onAttemptEnd threw; the request is unaffected', {
                attemptId: attempt.attemptId,
                error: describe(error),
            });
        }
    };
    /** Ends an attempt once; later calls for the same attempt do nothing. */
    const finish = (rec, error) => {
        if (rec.ended || !rec.attempt)
            return;
        const outcome = {
            ...(rec.status === undefined ? {} : { status: rec.status }),
            outputStarted: rec.outputStarted,
            ...(rec.limit ? { limit: rec.limit.signal } : {}),
            ...(error ? { error } : {}),
        };
        if (error)
            rec.endError = error;
        // An error status can end before retry runs, and a limit may have arrived
        // on an earlier event. Neither is a successful logical request.
        if (fallbackGuards.get(rec.key)?.request !== rec.request &&
            (!rec.fallbackHandoff || rec.fallbackHandoff.httpAttemptId === rec.id) &&
            (error?.reason === 'cancelled' ||
                (!error &&
                    !rec.limit &&
                    (rec.status === undefined || rec.status < 400))))
            retireRequest(rec.request);
        rec.endOrder = ++attemptOrder;
        rec.ended = deliverEnd(rec.attempt, outcome);
    };
    const abandon = (rec, message) => finish(rec, { reason: 'abandoned', message });
    /** The attempts of one session and kind, oldest first. */
    const attemptsOf = (key) => [...attempts.values()].filter((rec) => rec.key === key);
    const newestOf = (key) => attemptsOf(key).at(-1);
    /** Forgets an attempt and any pending retry it owns, or whose key is no longer held. */
    const drop = (rec) => {
        attempts.delete(rec.id);
        if (pendingRetries.get(rec.key)?.attemptId === rec.id ||
            !attemptsOf(rec.key).length)
            discardPending(rec.key);
    };
    const remember = (rec) => {
        attempts.set(rec.id, rec);
        while (attempts.size > maxRecords) {
            const oldest = attempts.values().next().value;
            if (oldest === undefined)
                break;
            abandon(oldest, 'dropped to keep the record bound');
            drop(oldest);
        }
    };
    const accountOf = (rec) => rec.accountId === undefined
        ? undefined
        : { ...rec.scope, accountId: rec.accountId };
    const noAccount = (scope, message) => new OpenCode2AuthError({
        kind: 'no-account',
        providerID,
        sessionID: scope.sessionID,
        requestKind: scope.kind,
        ...(message === undefined ? {} : { message }),
    });
    const requireFallbackRoom = (key, scope) => {
        if (fallbackGuards.has(key) || fallbackGuards.size < maxRecords)
            return;
        // Dropping an unresolved guard could let its eventual fallback change accounts.
        if (!warnedFallbackLimit) {
            warnedFallbackLimit = true;
            warn('opencode2 auth reached the continuation fallback guard limit', {
                maxRecords,
            });
        }
        throw noAccount(scope);
    };
    const checkFallbackRoute = (scope, fallback) => {
        if (fallback.route.modelID !== scope.modelID ||
            fallback.route.agent !== scope.agent ||
            mixed(scope.sessionID))
            throw noAccount(scope);
    };
    const onFallbackRefusal = (key, fallback) => {
        const { wsAttemptId, httpAttemptId } = fallback;
        return () => {
            // A local refusal ends this handoff but must not clear a newer one or
            // unpin a retry that still carries this logical request's output route.
            if (fallbackGuards.get(key) === fallback &&
                fallback.wsAttemptId === wsAttemptId &&
                fallback.httpAttemptId === httpAttemptId)
                fallbackGuards.delete(key);
        };
    };
    const guardFallback = (rec) => {
        const route = rec.request.outputRoute;
        if (!route)
            return;
        requireFallbackRoom(rec.key, rec.scope);
        const fallback = fallbackGuards.get(rec.key);
        if (fallback) {
            if (fallback.request !== rec.request)
                throw noAccount(rec.scope);
            fallback.wsAttemptId = rec.id;
            delete fallback.httpAttemptId;
        }
        else {
            fallbackGuards.set(rec.key, {
                sessionID: rec.scope.sessionID,
                request: rec.request,
                route,
                sameAccountRetry: rec.sameAccountRetry === true,
                wsAttemptId: rec.id,
            });
        }
    };
    const revokeSelections = (sessionID) => {
        inFlight.get(sessionID)?.tokens.clear();
        inFlight.delete(sessionID);
    };
    /**
     * Owns selection through its transport handoff, not just the adapter calls.
     * Deleting a session's tokens revokes its old calls without poisoning reuse of
     * that id. Each await must recheck before calling the adapter or publishing.
     */
    const withSelection = async (scope, run) => {
        const revoked = () => noAccount(scope, `${providerID} ${scope.kind} request has no account: its auth selection was revoked by session forgetting or installation disposal`);
        if (disposed)
            throw revoked();
        let selections = inFlight.get(scope.sessionID);
        if (!selections) {
            selections = { tokens: new Set(), interruptGeneration: 0 };
            inFlight.set(scope.sessionID, selections);
        }
        const token = {};
        selections.tokens.add(token);
        const assertActive = () => {
            if (!selections.tokens.has(token))
                throw revoked();
        };
        try {
            return await run(assertActive);
        }
        finally {
            selections.tokens.delete(token);
            // An old call may settle after a new call has reused the session id.
            if (selections.tokens.size === 0 &&
                inFlight.get(scope.sessionID) === selections)
                inFlight.delete(scope.sessionID);
        }
    };
    const guard = (scope, headers) => {
        for (const [name, value] of headers) {
            if (forbidden.some((secret) => value.includes(secret))) {
                throw new OpenCode2AuthError({
                    kind: 'host-credential-on-wire',
                    providerID,
                    sessionID: scope.sessionID,
                    requestKind: scope.kind,
                    message: `${providerID} ${scope.kind} request still carries the host's placeholder credential in ${name}; the adapter's account headers must replace it`,
                });
            }
        }
    };
    /**
     * Retires the attempts a new attempt of the same session and kind
     * supersedes. One that has ended is dropped. One still open stays when it
     * may yet be sent or answered (waiting for its transport, or an HTTP send
     * whose response will name it), since another call of the same session and
     * kind may run beside this one. One on WebSocket is abandoned, because
     * frames name no attempt and the host runs one exchange at a time on a
     * session's socket; one the retry hook already judged is abandoned too,
     * because the host has finished with that call.
     */
    const supersede = (key) => {
        for (const rec of attemptsOf(key)) {
            if (rec.ended || !rec.attempt) {
                drop(rec);
            }
            else if (rec.transport === 'ws' || rec.judged) {
                abandon(rec, 'a newer attempt of its session and kind began');
                drop(rec);
            }
        }
    };
    const select = async (scope, hook, assertActive, transport) => {
        const key = keyOf(scope.sessionID, scope.kind);
        const { input, accountId, sameAccountRetry, request, handoff } = await afterChoiceWork(scope.sessionID, async () => {
            assertActive();
            const retried = pendingRetries.get(key);
            const fallback = fallbackGuards.get(key);
            if (fallback) {
                checkFallbackRoute(scope, fallback);
                if (retried && retried.request !== fallback.request)
                    throw noAccount(scope);
            }
            const handoff = fallback && {
                fallback,
                refuse: onFallbackRefusal(key, fallback),
            };
            if (transport === 'ws' && retried?.request.outputRoute)
                requireFallbackRoom(key, scope);
            pendingRetries.delete(key);
            const others = attemptsOf(key);
            if (retried &&
                others.some((rec) => rec.id !== retried.attemptId && rec.attempt && !rec.ended))
                warn('opencode2 auth bound a pending retry to an ambiguous concurrent request; keeping its exclusions', {
                    sessionID: scope.sessionID,
                    kind: scope.kind,
                });
            if (!retried && !fallback) {
                // A failed attempt that the host never retried must not seed the next
                // logical request. Live attempts keep their own independent tokens.
                const live = new Set(others
                    .filter((rec) => rec.attempt && !rec.ended)
                    .map((rec) => rec.request));
                for (const rec of others)
                    if (!live.has(rec.request))
                        retireRequest(rec.request);
            }
            const request = fallback?.request ??
                retried?.request ?? { excluded: new Set() };
            const previousAccountId = retried?.accountId ??
                fallback?.route.accountId ??
                newestOf(key)?.accountId;
            supersede(key);
            const next = retried?.next;
            const sameAccount = retried?.sameAccount;
            const sameRoute = sameAccount !== undefined &&
                sameAccount.input.modelID === scope.modelID &&
                sameAccount.input.agent === scope.agent;
            const matches = next !== undefined &&
                next.input.modelID === scope.modelID &&
                next.input.agent === scope.agent;
            const wake = retried?.wake;
            const committed = matches && wake === undefined ? next : undefined;
            const outputRoute = fallback?.route ?? request.outputRoute;
            const input = {
                ...scope,
                phase: 'request',
                ...exclusions(request),
                ...(previousAccountId === undefined ? {} : { previousAccountId }),
                ...(retried?.rerouteFrom ? { rerouteFrom: retried.rerouteFrom } : {}),
                ...(wake === undefined
                    ? {}
                    : { wake, hostAttempt: next?.input.hostAttempt }),
            };
            if (next && !committed) {
                await inChoiceOrder(scope.sessionID, () => releaseChoice(next));
                assertActive();
            }
            if (sameAccount && !sameRoute) {
                await inChoiceOrder(scope.sessionID, () => releaseSameAccount(sameAccount));
                assertActive();
            }
            if ((sameAccount?.continuation &&
                (!sameRoute || mixed(scope.sessionID))) ||
                (outputRoute &&
                    (outputRoute.modelID !== scope.modelID ||
                        outputRoute.agent !== scope.agent ||
                        mixed(scope.sessionID)))) {
                if (sameRoute)
                    await inChoiceOrder(scope.sessionID, () => releaseSameAccount(sameAccount));
                if (committed)
                    await inChoiceOrder(scope.sessionID, () => releaseChoice(committed));
                throw noAccount(scope);
            }
            // An HTTP fallback or its approved pre-response transport retry
            // needs no new choice; a quota hold must not skip its recheck.
            let choice = sameRoute
                ? sameAccount.accountId
                : committed?.accountId;
            if (choice === undefined) {
                if (!fallback)
                    choice = await adapter.chooseAccount(input);
                else if (!retried || retried.reuseFallbackAccount)
                    choice = fallback.route.accountId;
            }
            let accountId = typeof choice === 'string' ? choice : undefined;
            if ((outputRoute &&
                (accountId !== outputRoute.accountId || mixed(scope.sessionID))) ||
                rejectsExcluded(accountId, input, request)) {
                const denied = accountId;
                if (sameRoute && sameAccount)
                    await inChoiceOrder(scope.sessionID, () => releaseSameAccount(sameAccount));
                else if (denied !== undefined)
                    await inChoiceOrder(scope.sessionID, () => releaseChoice(committed ?? { accountId: denied, input }));
                if (outputRoute && !fallback)
                    throw noAccount(scope);
                handoff?.refuse();
                accountId = undefined;
                assertActive();
            }
            return {
                input,
                accountId,
                sameAccountRetry: sameRoute || fallback?.sameAccountRetry === true,
                request,
                handoff,
            };
        });
        assertActive();
        let preparedAccountId = accountId;
        let headers = {};
        let data;
        if (accountId !== undefined) {
            let result;
            try {
                result = await adapter.accountHeaders({ ...scope, accountId });
            }
            catch (error) {
                if (!handoff)
                    throw error;
                assertActive();
                handoff.refuse();
                // Keep the refusal with its request token so a retry cannot fall through
                // to a fresh account selection just because no credentials were sent.
                preparedAccountId = undefined;
            }
            assertActive();
            if (handoff)
                checkFallbackRoute(scope, handoff.fallback);
            if (result !== undefined) {
                if (isHeadersResult(result)) {
                    headers = result.headers;
                    data = result.attempt;
                }
                else {
                    headers = result;
                }
            }
        }
        const id = `attempt-${++seq}`;
        const rec = {
            id,
            startOrder: ++attemptOrder,
            key,
            scope,
            request,
            accountId: preparedAccountId,
            headers,
            attempt: preparedAccountId === undefined
                ? undefined
                : {
                    ...scope,
                    accountId: preparedAccountId,
                    attemptId: id,
                    transport,
                    data,
                },
            ...(transport === undefined ? {} : { transport }),
            outputStarted: false,
            sameAccountRetry,
        };
        remember(rec);
        if (rec.attempt) {
            void emit('select', {
                ...scope,
                accountId: rec.attempt.accountId,
                hook,
                ...(input.previousAccountId === undefined
                    ? {}
                    : { previousAccountId: input.previousAccountId }),
                ...(input.rerouteFrom === undefined
                    ? {}
                    : { rerouteFrom: input.rerouteFrom }),
                handle: rec.attempt,
            });
        }
        return rec;
    };
    // The transport hooks normally follow `model.request` and carry the mark
    // of the attempt it started. Choosing here too keeps a request that skipped
    // it from going out under the host credential, and a second send of the
    // same attempt from reusing the first send's attempt.
    const bind = async (scope, hook, transport, mark, assertActive) => {
        const key = keyOf(scope.sessionID, scope.kind);
        let rec = mark === undefined ? undefined : attempts.get(mark);
        if (rec?.key !== key)
            rec = undefined;
        if (!rec) {
            // No mark: the newest attempt of the session and kind is the only
            // candidate the hook can name. Say so once when that is a guess.
            rec = newestOf(key);
            const waiting = attemptsOf(key).filter((other) => other.transport === undefined && !other.ended);
            if (waiting.length > 1 && !warnedUnmarkedSend) {
                warnedUnmarkedSend = true;
                warn('opencode2 auth tied a send without its attempt mark to the newest of several waiting attempts', { sessionID: scope.sessionID, kind: scope.kind });
            }
        }
        const fallback = fallbackGuards.get(key);
        if (fallback) {
            checkFallbackRoute(scope, fallback);
            if (rec?.request !== fallback.request)
                rec = undefined;
        }
        if (!rec || rec.transport !== undefined || rec.ended)
            rec = await select(scope, hook, assertActive, transport);
        else {
            if (transport === 'ws' && rec.request.outputRoute)
                requireFallbackRoom(key, scope);
            rec.transport = transport;
            if (rec.attempt)
                rec.attempt.transport = transport;
        }
        if (transport === 'ws') {
            for (const other of attemptsOf(key)) {
                if (other !== rec && other.transport === 'ws')
                    abandon(other, 'a newer attempt of its session and kind went out over WebSocket');
            }
        }
        return rec;
    };
    // A transport hook that throws stops the send, so its attempt is over.
    const failing = async (rec, run) => {
        try {
            return await run();
        }
        catch (error) {
            finish(rec, { reason: 'failed', message: describe(error) });
            throw error;
        }
    };
    const preparing = (rec, run) => {
        const fallback = fallbackGuards.get(rec.key);
        const refuse = fallback?.request === rec.request
            ? onFallbackRefusal(rec.key, fallback)
            : undefined;
        return failing(rec, run).catch((error) => {
            refuse?.();
            throw error;
        });
    };
    /** The attempt a frame of this session and kind belongs to, if any. */
    const liveOnSocket = (sessionID, kind) => {
        const rec = attemptsOf(keyOf(sessionID, kind))
            .filter((each) => each.transport === 'ws')
            .at(-1);
        return rec?.attempt !== undefined && !rec.ended ? rec : undefined;
    };
    const noteLimit = (rec, signal, via) => {
        const account = accountOf(rec);
        if (!account || !rec.attempt || rec.limit)
            return;
        rec.limit = {
            signal,
            delivered: emit('limit', {
                ...account,
                via,
                limit: signal,
                outputStarted: rec.outputStarted,
                handle: rec.attempt,
            }),
        };
    };
    const noteQuota = (rec, transport, quota, status) => {
        const account = accountOf(rec);
        if (!account || !rec.attempt)
            return;
        void emit('quota', {
            ...account,
            transport,
            ...(status === undefined ? {} : { status }),
            quota,
            handle: rec.attempt,
        });
    };
    const inspect = (rec, transport, data, event) => {
        const attempt = rec.attempt;
        if (!attempt)
            return;
        const verdict = adapter.inspectEvent?.(event === undefined
            ? { transport, data, attempt }
            : { transport, data, event, attempt });
        if (!verdict)
            return;
        if (verdict.quota !== undefined)
            noteQuota(rec, transport, verdict.quota);
        if (verdict.outputStarted) {
            rec.outputStarted = true;
            rec.request.outputRoute ??= {
                accountId: attempt.accountId,
                modelID: attempt.modelID,
                agent: attempt.agent,
            };
        }
        if (verdict.hostRetry === 'veto')
            rec.hostRetry = 'veto';
        if (verdict.limit)
            noteLimit(rec, verdict.limit, transport);
        if (verdict.error !== undefined)
            finish(rec, { reason: 'failed', message: verdict.error });
        else if (verdict.done)
            finish(rec);
    };
    /** Moves an attempt to the account that answered its response. */
    const rebind = (rec, answered) => {
        const attempt = rec.attempt;
        if (!attempt || answered.accountId === rec.accountId)
            return;
        attempt.reboundFrom ??= attempt.accountId;
        attempt.accountId = answered.accountId;
        if ('data' in answered)
            attempt.data = answered.data;
        rec.accountId = answered.accountId;
    };
    const failedOutcome = (rec) => !rec.attempt ||
        rec.endError !== undefined ||
        (rec.status !== undefined && rec.status >= 400);
    /**
     * The attempt a retry is about. The retry hook names only the session, so:
     * the newest refusal since the latest start, unless already rerouted;
     * else, among the session's primary attempts (or all of them when it has
     * none), the only one, the newest that failed and was not yet judged,
     * the only one still open, or the newest. Two or more open with nothing
     * else to tell them apart is `ambiguous`: deciding for one could reroute
     * or end the other.
     */
    const pickForRetry = (sessionID) => {
        const held = [...attempts.values()].filter((rec) => rec.scope.sessionID === sessionID);
        const newest = held.at(-1);
        if (!newest)
            return undefined;
        // A refusal on the newest attempt counts while it is still open: a
        // WebSocket limit frame leaves its attempt open until the socket moves on.
        if (newest.limit && !newest.rerouted && newest.endOrder === undefined)
            return newest;
        let refused;
        for (const rec of held) {
            if (rec.limit &&
                !rec.rerouted &&
                rec.endOrder !== undefined &&
                rec.endOrder > (refused?.endOrder ?? newest.startOrder))
                refused = rec;
        }
        if (refused)
            return refused;
        const primary = held.filter((rec) => rec.scope.kind === 'primary');
        const pool = primary.length > 0 ? primary : held;
        if (pool.length <= 1)
            return pool[0];
        const failed = pool
            .filter((rec) => !rec.judged && failedOutcome(rec))
            .at(-1);
        if (failed)
            return failed;
        const open = pool.filter((rec) => rec.attempt && !rec.ended);
        if (open.length > 1)
            return 'ambiguous';
        return open[0] ?? pool.at(-1);
    };
    const scoped = { providerID };
    registrations.push(await ctx.session.hook('model.request', (draft) => {
        if (ownership)
            return;
        return withSelection(scopeOf(draft), async (assertActive) => {
            const rec = await select(scopeOf(draft), 'model.request', assertActive);
            assertActive();
            if (rec.accountId === undefined)
                throw noAccount(rec.scope);
            applyHeaderEdits(draft.headers, {
                ...rec.headers,
                [ATTEMPT_HEADER]: rec.id,
            });
        });
    }, scoped));
    registrations.push(await ctx.session.hook('http.request', (draft) => {
        if (ownership) {
            const owned = transportOwned(scopeOf(draft), draft.request.headers);
            if (!owned)
                return;
        }
        return withSelection(scopeOf(draft), async (assertActive) => {
            const mark = draft.request.headers.get(ATTEMPT_HEADER) ?? undefined;
            // With gateOnPlaceholder, each owned transport call creates its own
            // attempt. No ATTEMPT_HEADER is needed to link it to model.request.
            const rec = ownership
                ? await select(scopeOf(draft), 'http.request', assertActive, 'http')
                : await bind(scopeOf(draft), 'http.request', 'http', mark, assertActive);
            assertActive();
            const account = accountOf(rec);
            const attempt = rec.attempt;
            if (!account || !attempt)
                throw noAccount(rec.scope);
            await preparing(rec, async () => {
                let request = draft.request;
                if (adapter.rewriteRequest) {
                    if (mark !== undefined) {
                        // The mark is the installer's own; the adapter's rewrite never
                        // sees it.
                        const unmarked = new Headers(request.headers);
                        unmarked.delete(ATTEMPT_HEADER);
                        request = new Request(request, { headers: unmarked });
                    }
                    request =
                        (await adapter.rewriteRequest({
                            ...account,
                            request,
                            attempt,
                        })) ?? request;
                    assertActive();
                }
                const headers = new Headers(request.headers);
                headers.delete(ATTEMPT_HEADER);
                applyHeaderEditsTo(headers, rec.headers);
                guard(rec.scope, headers.entries());
                const final = new Request(request, { headers });
                const fallback = fallbackGuards.get(rec.key);
                if (fallback?.request === rec.request) {
                    checkFallbackRoute(rec.scope, fallback);
                    fallback.httpAttemptId = rec.id;
                    rec.fallbackHandoff = fallback;
                }
                byRequest.set(final, rec);
                draft.request = final;
            });
        });
    }, scoped));
    registrations.push(await ctx.session.hook('http.response', async (draft) => {
        const rec = byRequest.get(draft.request);
        if (!rec) {
            if (ownership)
                return;
            if (!warnedUnprovenResponse) {
                warnedUnprovenResponse = true;
                warn('opencode2 auth dropped an http.response whose request it did not produce', { sessionID: draft.sessionID, kind: draft.kind });
            }
            return;
        }
        if (fallbackGuards.get(rec.key)?.httpAttemptId === rec.id)
            fallbackGuards.delete(rec.key);
        const original = draft.response;
        if (adapter.answeredBy && rec.attempt) {
            const attempt = rec.attempt;
            const answered = await failing(rec, async () => adapter.answeredBy?.({
                request: draft.request,
                response: original,
                attempt,
            }));
            if (answered)
                rebind(rec, answered);
        }
        const account = accountOf(rec);
        const attempt = rec.attempt;
        if (!account || !attempt)
            return;
        rec.status = original.status;
        const quota = adapter.quotaFromHeaders?.(original.headers, original.status, attempt);
        if (quota !== undefined)
            noteQuota(rec, 'http', quota, original.status);
        if (!original.ok && adapter.limitFromResponse) {
            const signal = await adapter.limitFromResponse({
                status: original.status,
                headers: original.headers,
                body: () => original.clone().text(),
                attempt,
            });
            if (signal)
                noteLimit(rec, signal, 'http');
        }
        // An error response carries no output, so its status is the outcome;
        // ending here keeps the end from depending on whether the host reads
        // the error body to the end.
        if (!original.ok || !original.body)
            finish(rec);
        let response = original;
        if (original.body && (adapter.inspectEvent || adapter.onAttemptEnd)) {
            let body = original.body;
            if (adapter.inspectEvent) {
                body = body.pipeThrough(watchServerSentEvents((event) => inspect(rec, 'http', event.data, event.event), (error) => warn('opencode2 auth event inspection threw', {
                    error: describe(error),
                })));
            }
            response = new Response(trackBody(body, (error) => {
                if (error?.reason === 'failed')
                    rec.readFailed = true;
                finish(rec, error);
            }), {
                status: original.status,
                statusText: original.statusText,
                headers: original.headers,
            });
        }
        if (adapter.rewriteResponse) {
            const rewritten = await adapter.rewriteResponse({
                ...account,
                request: draft.request,
                response,
                attempt,
            });
            response = rewritten ?? response;
        }
        if (adapter.responseRetry) {
            const disposition = await adapter.responseRetry({
                ...account,
                request: draft.request,
                response,
                attempt,
            });
            if (disposition === 'veto')
                rec.hostRetry = 'veto';
        }
        if (response !== original)
            draft.response = response;
    }, scoped));
    registrations.push(await ctx.session.hook('experimental.ws.handshake', (draft) => {
        if (ownership) {
            const key = keyOf(draft.sessionID, draft.kind);
            // Clear the previous handshake's ownership before selecting: if no
            // account can serve, subsequent frames must not use the old attempt.
            ownedSockets.delete(key);
            const owned = transportOwned(scopeOf(draft), new Headers(draft.headers));
            if (!owned)
                return;
        }
        return withSelection(scopeOf(draft), async (assertActive) => {
            const selections = inFlight.get(draft.sessionID);
            const generation = selections?.interruptGeneration;
            let mark;
            for (const name of Object.keys(draft.headers)) {
                if (name.toLowerCase() !== ATTEMPT_HEADER)
                    continue;
                mark ??= draft.headers[name];
                delete draft.headers[name];
            }
            const rec = ownership
                ? await select(scopeOf(draft), 'experimental.ws.handshake', assertActive, 'ws')
                : await bind(scopeOf(draft), 'experimental.ws.handshake', 'ws', mark, assertActive);
            assertActive();
            const account = accountOf(rec);
            const attempt = rec.attempt;
            if (!account || !attempt)
                throw noAccount(rec.scope);
            await preparing(rec, async () => {
                if (!ownership?.refuseMisplaced)
                    applyHeaderEdits(draft.headers, rec.headers);
                const url = adapter.rewriteHandshakeURL?.({
                    ...account,
                    url: draft.url,
                    attempt,
                });
                if (url !== undefined)
                    draft.url = url;
                if (ownership?.refuseMisplaced)
                    applyHeaderEdits(draft.headers, rec.headers);
                guard(rec.scope, Object.entries(draft.headers));
                assertActive();
                // Credential preparation can finish after the user stops the run.
                if (generation === selections?.interruptGeneration)
                    guardFallback(rec);
                if (ownership)
                    ownedSockets.add(rec.key);
            });
        });
    }, scoped));
    const rewriteFrame = adapter.rewriteWebSocketFrame?.bind(adapter);
    if (rewriteFrame) {
        registrations.push(await ctx.session.hook('experimental.ws.send', async (draft) => {
            const scope = scopeOf(draft);
            if (ownership &&
                !ownedSockets.has(keyOf(scope.sessionID, scope.kind)))
                return;
            const rec = liveOnSocket(scope.sessionID, scope.kind);
            const frame = await rewriteFrame({
                ...scope,
                attempt: rec?.attempt,
                frame: draft.frame,
            });
            if (frame !== undefined)
                draft.frame = frame;
        }, scoped));
    }
    registrations.push(await ctx.session.hook('experimental.ws.receive', (draft) => {
        const key = keyOf(draft.sessionID, draft.kind);
        if (ownership && !ownedSockets.has(key))
            return;
        const fallback = fallbackGuards.get(key);
        if (fallback && fallback.httpAttemptId === undefined)
            fallbackGuards.delete(key);
        const rec = liveOnSocket(draft.sessionID, draft.kind);
        if (!rec)
            return;
        try {
            inspect(rec, 'ws', draft.frame);
        }
        catch (error) {
            warn('opencode2 auth frame inspection threw', {
                error: describe(error),
            });
        }
    }, scoped));
    registrations.push(await ctx.session.hook('retry', async (draft) => {
        if (ownership && latestTransportOwned.get(draft.sessionID) !== true)
            return;
        const hostDecision = draft.decision;
        const hostDecides = () => emitRetry({
            sessionID: draft.sessionID,
            attempt: draft.attempt,
            reason: 'host-decides',
            hostDecision,
            decision: hostDecision,
        });
        if (mixed(draft.sessionID) && !adapter.retrySameAccount) {
            await hostDecides();
            return;
        }
        const picked = pickForRetry(draft.sessionID);
        if (!picked)
            return;
        if (picked === 'ambiguous') {
            // Nothing tells which open attempt failed: keep the host's
            // decision and leave every attempt as it is.
            await emitRetry({
                sessionID: draft.sessionID,
                attempt: draft.attempt,
                reason: 'host-decides',
                hostDecision,
                decision: hostDecision,
            });
            return;
        }
        const rec = picked;
        const vetoed = () => rec.hostRetry === 'veto';
        await withSelection(rec.scope, async (assertActive) => {
            const checkRetryActive = assertActive;
            const retrySameAccount = adapter.retrySameAccount?.bind(adapter);
            const handle = rec.attempt;
            const afterOutput = rec.outputStarted;
            const outputAccount = rec.request.outputRoute?.accountId;
            const pinned = !afterOutput && outputAccount !== undefined;
            const canRecoverPinned = () => !pinned ||
                (handle?.accountId === outputAccount &&
                    remainingHostRetries(draft.attempt) >= 1 &&
                    !mixed(draft.sessionID));
            if (rec.transport === 'ws' &&
                afterOutput &&
                !rec.ended &&
                !rec.limit &&
                !(rec.status !== undefined && rec.status >= 400) &&
                !(draft.error.status !== undefined && draft.error.status >= 400) &&
                draft.error.type === 'provider.transport') {
                rec.readFailed = true;
                finish(rec, { reason: 'failed', message: draft.error.message });
            }
            if (afterOutput &&
                rec.readFailed &&
                retrySameAccount &&
                handle &&
                !mixed(draft.sessionID)) {
                if (!rec.limit) {
                    const signal = adapter.limitFromError?.(draft.error, handle);
                    if (signal)
                        noteLimit(rec, signal, 'error');
                }
                if (rec.ended)
                    await rec.ended;
                if (rec.limit)
                    await rec.limit.delivered;
                checkRetryActive();
            }
            // The host drops read-operation metadata from its retry error. HTTP
            // needs our body reader's failure; WebSocket needs inspected output
            // without a terminal frame, since the host only sends before reading.
            // Ending the socket attempt above also excludes any late frames.
            const canContinue = () => rec.readFailed === true &&
                draft.error.type === 'provider.transport' &&
                hostDecision.retry &&
                remainingHostRetries(draft.attempt) >= 1 &&
                !rec.limit &&
                !(rec.status !== undefined && rec.status >= 400) &&
                !(draft.error.status !== undefined && draft.error.status >= 400) &&
                !handle?.reboundFrom &&
                !vetoed() &&
                !mixed(draft.sessionID);
            if (retrySameAccount &&
                handle &&
                (!afterOutput || canContinue()) &&
                canRecoverPinned() &&
                (!vetoed() || mixed(draft.sessionID)) &&
                !rec.sameAccountRetry) {
                if (rec.ended)
                    await rec.ended;
                if (rec.limit)
                    await rec.limit.delivered;
                const retried = await inChoiceOrder(rec.scope.sessionID, async () => {
                    checkRetryActive();
                    const accountId = handle.accountId;
                    const active = () => attempts.has(rec.id) &&
                        rec.accountId === accountId &&
                        pickForRetry(draft.sessionID) === rec &&
                        rec.outputStarted === afterOutput &&
                        (!afterOutput || canContinue()) &&
                        canRecoverPinned() &&
                        (!vetoed() || mixed(draft.sessionID)) &&
                        (!ownership ||
                            latestTransportOwned.get(draft.sessionID) === true);
                    if (!active() || rec.sameAccountRetry)
                        return false;
                    rec.sameAccountRetry = true;
                    const input = {
                        ...rec.scope,
                        accountId,
                        error: draft.error,
                        attempt: draft.attempt,
                        ...(rec.limit ? { limit: rec.limit.signal } : {}),
                        ...(afterOutput
                            ? { continuation: 'interrupted-read' }
                            : {}),
                    };
                    let result;
                    try {
                        result = await retrySameAccount(input);
                    }
                    catch (error) {
                        warn('opencode2 auth retrySameAccount threw; recovery declined', {
                            sessionID: draft.sessionID,
                            error: describe(error),
                        });
                    }
                    if (!result) {
                        checkRetryActive();
                        return false;
                    }
                    const sameAccount = {
                        accountId: result.accountId,
                        input,
                        ...(afterOutput || pinned ? { continuation: true } : {}),
                    };
                    try {
                        checkRetryActive();
                    }
                    catch (error) {
                        await releaseSameAccount(sameAccount);
                        throw error;
                    }
                    if (!active() || result.accountId !== accountId) {
                        await releaseSameAccount(sameAccount);
                        return false;
                    }
                    const old = pendingRetries.get(rec.key);
                    pendingRetries.delete(rec.key);
                    if (old)
                        await releaseRetry(old);
                    try {
                        checkRetryActive();
                    }
                    catch (error) {
                        await releaseSameAccount(sameAccount);
                        throw error;
                    }
                    if (!active()) {
                        await releaseSameAccount(sameAccount);
                        return false;
                    }
                    // Reuse the route so token refresh or path recovery cannot
                    // switch accounts in a session with both owned and foreign sends.
                    pendingRetries.set(rec.key, {
                        request: rec.request,
                        attemptId: rec.id,
                        sessionID: rec.scope.sessionID,
                        order: ++retryOrder,
                        accountId,
                        sameAccount,
                    });
                    rec.judged = true;
                    draft.decision = afterOutput
                        ? hostDecision
                        : { retry: true, delay: 0 };
                    return true;
                });
                checkRetryActive();
                if (retried) {
                    await emitRetry({
                        sessionID: draft.sessionID,
                        accountId: rec.accountId,
                        kind: rec.scope.kind,
                        attempt: draft.attempt,
                        reason: afterOutput ? 'continue-same-account' : 'same-account',
                        hostDecision,
                        decision: draft.decision,
                        handle: rec.attempt,
                    });
                    return;
                }
            }
            // Recheck after entering selection before attributing an identity-less error.
            if (mixed(draft.sessionID) && !pinned) {
                await hostDecides();
                return;
            }
            rec.judged = true;
            const attempt = rec.attempt;
            if (attempt && !rec.outputStarted && !mixed(draft.sessionID)) {
                if (!rec.limit) {
                    const signal = adapter.limitFromError?.(draft.error, attempt);
                    if (signal)
                        noteLimit(rec, signal, 'error');
                }
                // Account selection must observe all feedback from the refused send.
                if (rec.ended)
                    await rec.ended;
                if (rec.limit)
                    await rec.limit.delivered;
            }
            checkRetryActive();
            const mixedOutcome = () => {
                if (!pinned)
                    return { decision: hostDecision, reason: 'host-decides' };
                const decision = { retry: false };
                draft.decision = decision;
                retireRequest(rec.request);
                return { decision, reason: 'output-started' };
            };
            const { decision, reason } = await inChoiceOrder(rec.scope.sessionID, async () => {
                checkRetryActive();
                if (mixed(draft.sessionID) && !pinned)
                    return mixedOutcome();
                const old = pendingRetries.get(rec.key);
                pendingRetries.delete(rec.key);
                if (old)
                    await releaseRetry(old);
                checkRetryActive();
                if (mixed(draft.sessionID))
                    return mixedOutcome();
                let decision = hostDecision;
                let reason;
                let rerouteFrom;
                let next;
                let wake;
                if (rec.accountId === undefined || !attempt) {
                    decision = { retry: false };
                    reason = 'no-account';
                }
                else if (rec.outputStarted ||
                    (pinned && rec.accountId !== outputAccount)) {
                    // Only the guarded same-account path may continue partial output.
                    decision = { retry: false };
                    reason = 'output-started';
                }
                else if (vetoed()) {
                    // Refusals formatted by the adapter carry policy on the attributed attempt,
                    // not in message wording or a session-wide flag.
                    decision = { retry: false };
                    reason = 'adapter-veto';
                }
                else {
                    if (rec.limit) {
                        const refused = {
                            accountId: rec.accountId,
                            limit: rec.limit.signal,
                        };
                        // Ask the adapter now, with the same input the next attempt
                        // would give it, which account serves that attempt. Rerouting
                        // is right only when that is another account: otherwise the
                        // next attempt would find no account (a `no-account` refusal
                        // the host treats as a defect and does not retry) or go back
                        // at once to the account that just refused.
                        let choice;
                        const input = {
                            ...rec.scope,
                            phase: 'retry',
                            ...exclusions(rec.request),
                            hostAttempt: draft.attempt,
                            previousAccountId: rec.accountId,
                            rerouteFrom: refused,
                        };
                        try {
                            choice = await adapter.chooseAccount(input);
                        }
                        catch (error) {
                            // Treated as no other account: the host's own decision
                            // stands, and the next attempt asks the adapter again.
                            warn('opencode2 auth chooseAccount threw while the retry hook looked for another account; the host decides the retry', {
                                sessionID: rec.scope.sessionID,
                                error: describe(error),
                            });
                        }
                        const chosenAccount = typeof choice === 'string'
                            ? choice
                            : typeof choice === 'object' && 'hold' in choice
                                ? rec.accountId
                                : undefined;
                        if (rejectsExcluded(chosenAccount, input, rec.request)) {
                            if (chosenAccount !== undefined)
                                await releaseChoice({ accountId: chosenAccount, input });
                            choice = undefined;
                        }
                        const hold = typeof choice === 'object' && 'hold' in choice
                            ? choice.hold
                            : undefined;
                        const wait = typeof choice === 'object' && 'waitThenReselect' in choice
                            ? choice.waitThenReselect
                            : undefined;
                        const disposition = typeof choice === 'object' && 'hostRetry' in choice
                            ? choice.hostRetry
                            : undefined;
                        const accountId = typeof choice === 'string'
                            ? choice
                            : hold
                                ? rec.accountId
                                : undefined;
                        if (accountId !== undefined)
                            next = { accountId, input };
                        try {
                            checkRetryActive();
                        }
                        catch (error) {
                            // A selection revoked while the adapter was choosing cannot be used.
                            if (next)
                                await releaseChoice(next);
                            throw error;
                        }
                        // A foreign transport may have arrived while choosing. Do not
                        // publish or retain a retry choice for an unidentified call.
                        if (mixed(draft.sessionID)) {
                            if (next)
                                await releaseChoice(next);
                            return mixedOutcome();
                        }
                        if (vetoed() || disposition === 'veto') {
                            if (next)
                                await releaseChoice(next);
                            next = undefined;
                            checkRetryActive();
                            if (mixed(draft.sessionID))
                                return mixedOutcome();
                            rec.hostRetry = 'veto';
                            decision = { retry: false };
                            reason = 'adapter-veto';
                        }
                        else if (!(remainingHostRetries(draft.attempt) >= 1)) {
                            if (next)
                                await releaseChoice(next);
                            next = undefined;
                            if (pinned)
                                decision = { retry: false };
                            reason = pinned
                                ? 'output-started'
                                : 'host-decides-last-account';
                        }
                        else if (wait &&
                            Number.isFinite(wait.delayMs) &&
                            wait.delayMs >= 0 &&
                            wait.delayMs <= MAX_RETRY_HOLD_MS) {
                            // Only the failed attempt's context is kept. No next choice
                            // exists to dispatch or release when the host wakes or cancels.
                            decision = { retry: true, delay: Math.ceil(wait.delayMs) };
                            reason = 'wait-then-reselect';
                        }
                        else if (hold &&
                            Number.isFinite(hold.delayMs) &&
                            hold.delayMs >= 0 &&
                            hold.delayMs <=
                                (hold.kind === 'terminal'
                                    ? MAX_TERMINAL_HOLD_MS
                                    : MAX_RETRY_HOLD_MS)) {
                            // A recognised account limit can be recoverable even when
                            // the host treats its provider error as final.
                            decision = {
                                retry: true,
                                delay: Math.ceil(hold.delayMs),
                            };
                            if (hold.target !== undefined) {
                                wake = {
                                    target: hold.target,
                                    ...(hold.checkpoint === undefined
                                        ? {}
                                        : { checkpoint: hold.checkpoint }),
                                    ...(hold.kind === undefined ? {} : { kind: hold.kind }),
                                };
                            }
                            reason = 'hold';
                        }
                        else if (pinned &&
                            (hold || accountId !== outputAccount || !hostDecision.retry)) {
                            decision = { retry: false };
                            reason = 'output-started';
                        }
                        else if (!hold &&
                            accountId !== undefined &&
                            accountId !== rec.accountId) {
                            rec.rerouted = true;
                            rec.request.excluded.add(rec.accountId);
                            rerouteFrom = refused;
                            // The next attempt takes this choice rather than asking
                            // again, so an account limited between here and the host's
                            // retry costs one refused send, which this hook judges
                            // again, rather than a `no-account` refusal.
                            // No delay: the next attempt goes to another account, and the
                            // host would otherwise wait out the refused account's backoff,
                            // or not retry at all for errors it deems final.
                            decision = { retry: true, delay: 0 };
                            reason = 'reroute';
                        }
                        else {
                            if (hold && next) {
                                await releaseChoice(next);
                                next = undefined;
                            }
                            // The refused account keeps the host's wait and serves the
                            // retry. Undefined or a throw commits nothing: choose later.
                            reason = 'host-decides-last-account';
                        }
                    }
                    else {
                        reason = 'host-decides';
                    }
                }
                draft.decision = decision;
                // The host's retry runs `model.request` again for this attempt's
                // session and kind; that next attempt, and no other attempt of the
                // session, is told what this one ended with.
                if (decision.retry &&
                    rec.accountId !== undefined &&
                    attempts.has(rec.id)) {
                    pendingRetries.set(rec.key, {
                        request: rec.request,
                        attemptId: rec.id,
                        sessionID: rec.scope.sessionID,
                        order: ++retryOrder,
                        accountId: rec.accountId,
                        ...(reason === 'host-decides' &&
                            draft.error.type === 'provider.transport' &&
                            fallbackGuards.get(rec.key)?.httpAttemptId === rec.id
                            ? { reuseFallbackAccount: true }
                            : {}),
                        ...(rerouteFrom === undefined ? {} : { rerouteFrom }),
                        ...(next === undefined ? {} : { next }),
                        ...(wake === undefined ? {} : { wake }),
                    });
                }
                else if (next) {
                    // Only the computed decision is final here: an incoming veto may
                    // have been overridden by a reroute to another account.
                    await releaseChoice(next);
                }
                if (!decision.retry)
                    retireRequest(rec.request);
                return { decision, reason };
            });
            checkRetryActive();
            await emitRetry({
                sessionID: draft.sessionID,
                ...(rec.accountId === undefined
                    ? {}
                    : { accountId: rec.accountId }),
                kind: rec.scope.kind,
                attempt: draft.attempt,
                reason,
                hostDecision,
                decision,
                ...(attempt === undefined ? {} : { handle: attempt }),
            });
        });
    }, scoped));
    const clearFallbackGuards = (sessionID) => {
        for (const [key, fallback] of fallbackGuards) {
            if (fallback.sessionID === sessionID)
                fallbackGuards.delete(key);
        }
    };
    const forgetSession = (sessionID) => {
        revokeSelections(sessionID);
        clearFallbackGuards(sessionID);
        latestTransportOwned.delete(sessionID);
        // A foreign send can retry after forgetting and reuse of this session id.
        // Retain its ownership history until disposal; owned-only ids need no tombstone.
        if (!transportSeen.get(sessionID)?.foreignSeen)
            transportSeen.delete(sessionID);
        for (const key of ownedSockets) {
            if (JSON.parse(key)[0] === sessionID)
                ownedSockets.delete(key);
        }
        for (const rec of [...attempts.values()]) {
            if (rec.scope.sessionID !== sessionID)
                continue;
            abandon(rec, 'its session was forgotten');
            retireRequest(rec.request);
            attempts.delete(rec.id);
        }
        for (const [key, pending] of pendingRetries) {
            if (pending.sessionID === sessionID)
                discardPending(key);
        }
    };
    const releaseTerminalRetries = (sessionID, userInterrupted) => {
        const observedOrder = ++retryOrder;
        // OpenCode does not identify which run ended. Keep output pins on other
        // terminals, but let the next prompt choose afresh after a user interrupt.
        // A late interrupt could let a newer reply change accounts, but only if the
        // installer falls far enough behind for the next run to start, show output,
        // be cut off and queue its continuation before the interrupt is observed.
        if (userInterrupted) {
            const selections = inFlight.get(sessionID);
            if (selections)
                selections.interruptGeneration++;
            clearFallbackGuards(sessionID);
        }
        void inChoiceOrder(sessionID, async () => {
            for (const [key, pending] of pendingRetries) {
                if (pending.sessionID === sessionID &&
                    pending.order < observedOrder &&
                    (userInterrupted || !pending.request.outputRoute)) {
                    pendingRetries.delete(key);
                    retireRequest(pending.request);
                    await releaseRetry(pending);
                }
            }
        });
    };
    const abort = new AbortController();
    const events = ctx.event;
    if (events) {
        void (async () => {
            try {
                // OpenCode 2.2.0 added bus filtering; older hosts ignore `types`
                // and still deliver all public events.
                const subscriptionOptions = {
                    signal: abort.signal,
                    types: [
                        'session.deleted',
                        'session.execution.succeeded',
                        'session.execution.failed',
                        'session.execution.interrupted',
                    ],
                };
                const sessionEvents = events.subscribe(subscriptionOptions);
                for await (const event of sessionEvents) {
                    if (event.type === 'session.deleted')
                        forgetSession(event.data.sessionID);
                    else if (event.type === 'session.execution.succeeded' ||
                        event.type === 'session.execution.failed' ||
                        (event.type === 'session.execution.interrupted' &&
                            event.data.reason !== 'shutdown'))
                        releaseTerminalRetries(event.data.sessionID, event.type === 'session.execution.interrupted' &&
                            event.data.reason === 'user');
                }
            }
            catch (error) {
                if (!abort.signal.aborted) {
                    warn('opencode2 auth stopped listening for session deletion', {
                        error: describe(error),
                    });
                }
            }
        })();
    }
    return {
        on(event, listener) {
            let set = listeners.get(event);
            if (!set) {
                set = new Set();
                listeners.set(event, set);
            }
            const entry = listener;
            set.add(entry);
            return () => {
                set.delete(entry);
            };
        },
        accountFor(sessionID, kind) {
            return newestOf(keyOf(sessionID, kind))?.accountId;
        },
        forgetSession,
        get size() {
            return attempts.size;
        },
        async dispose() {
            if (disposed)
                return;
            disposed = true;
            for (const sessionID of inFlight.keys())
                revokeSelections(sessionID);
            abort.abort();
            for (const rec of attempts.values())
                abandon(rec, 'the installation was disposed');
            attempts.clear();
            for (const key of pendingRetries.keys())
                discardPending(key);
            fallbackGuards.clear();
            ownedSockets.clear();
            latestTransportOwned.clear();
            transportSeen.clear();
            listeners.clear();
            await Promise.all(choiceWork.values());
            await Promise.all(registrations.map(async (registration) => {
                try {
                    await registration.dispose();
                }
                catch (error) {
                    warn('opencode2 auth hook did not dispose cleanly', {
                        error: describe(error),
                    });
                }
            }));
        },
    };
}
