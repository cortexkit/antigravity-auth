import { channel } from 'node:diagnostics_channel';
import { ClaustrumCredentialError, } from '@cortexkit/claustrum-client';
import { createLogger } from '../logger/index.js';
import { accountIdentityMatches, } from '../util/account-identity.js';
import { combineAbortSignals } from '../util/any-signal.js';
import { ClaustrumUnreachableError, classifyVaultFailure, notifyVaultTransport, } from './availability.js';
import { readClaustrumEnrollmentToken } from './enrollment.js';
import { ClaustrumConsumerError } from './errors.js';
import { connectVaultHost, hasVaultHost, isVaultHostClient } from './host.js';
import { CUSTODY_PLACEHOLDER_PREFIX } from './host-slot.js';
import { inventoryDecodeFailures } from './inventory-diagnostics.js';
import { drainShutdown, shutdownWarning } from './shutdown.js';
import { ScopedUsageReporter, } from './usage.js';
import { ScopedRosterWatch, } from './watch.js';
class VaultReceiptDeadlineError extends ClaustrumUnreachableError {
}
/** Only a new version of the same account may replace an in-flight 401. */
export function isScopedCredentialRotation(served, current, sameAccount) {
    return (current !== undefined &&
        !current.fromKeptReceipt &&
        !served.fromKeptReceipt &&
        scopedRetryReason(served, current, sameAccount) === 'rotated');
}
function scopedRetryReason(served, current, sameAccount) {
    if (current === undefined)
        return 'reauthorize-failed';
    if (current.credentialId !== served.credentialId)
        return 'credential-changed';
    if (!accountIdentityMatches(served.accountIdentity, current.accountIdentity, sameAccount))
        return 'account-changed';
    if (current.recordVersion === served.recordVersion)
        return 'version-unchanged';
    return 'rotated';
}
const defaultLogger = createLogger('claustrum');
function checkedEnrollmentToken(value) {
    if (!/^[0-9a-f]{64}$/.test(value.token) ||
        !Number.isSafeInteger(value.token_generation) ||
        value.token_generation < 1) {
        throw new ClaustrumConsumerError('invalid-token', 'Invalid Claustrum enrollment token');
    }
    return value.token;
}
// Opt-in diagnostics let tests retain wait phases without logging each vault read.
const phaseDiagnostics = channel('common-auth.claustrum.phases');
/**
 * Decide whether a request that got a 401 should retry with the freshly
 * re-authorized receipt, and log the decision. The vault can refresh a
 * credential between the send and the 401; the log line lets that refresh be
 * matched against the consumer's retry. `site` names the kind of request.
 */
export function decideScopedRetryAfter401(site, served, current, logger = defaultLogger, sameAccount) {
    const fresh = current !== undefined && !current.fromKeptReceipt && !served.fromKeptReceipt;
    const reason = scopedRetryReason(served, current, fresh ? sameAccount : undefined);
    const retry = fresh && reason === 'rotated';
    logger.debug('scoped 401 re-authorized', {
        site,
        credentialId: served.credentialId,
        servedVersion: served.recordVersion,
        currentVersion: current?.recordVersion ?? null,
        retry,
        reason,
    });
    return retry;
}
/**
 * How long a served OAuth token must stay valid after the vault hands it out,
 * so it cannot expire while a long request is still using it.
 */
export const SERVING_MARGIN_MS = 300_000;
/** A kept receipt needs a minute of headroom, not the vault's refresh demand. */
export const KEPT_RECEIPT_MARGIN_MS = 60_000;
/** Maximum request-path wait for a vault read without a usable kept receipt. */
export const VAULT_RECEIPT_WAIT_MS = 10_000;
/** Only the first minute of each observed outage earns a request-path wait. */
export const VAULT_YOUNG_OUTAGE_MS = 60_000;
/**
 * After a failed outage attempt, cold reads fail at once for this long, so a
 * vault that stays down costs turns no wait. Any vault answer ends it early.
 */
const VAULT_OUTAGE_REST_MS = 30_000;
function invalidMaterial() {
    return new ClaustrumConsumerError('invalid-material', 'Claustrum returned invalid credential material');
}
function accessTokenFromMaterial(material) {
    let access = material.trim();
    if (access.startsWith('{')) {
        let parsed;
        try {
            parsed = JSON.parse(access);
        }
        catch {
            throw invalidMaterial();
        }
        if (!parsed || typeof parsed !== 'object')
            throw invalidMaterial();
        const record = parsed;
        const value = record.access_token ?? record.access;
        access = typeof value === 'string' ? value : '';
    }
    // A header-safe token only: control characters could split the request,
    // and the custody placeholder must never be sent as a credential.
    if (!/^[\x21-\x7e]+$/.test(access) ||
        access.startsWith(CUSTODY_PLACEHOLDER_PREFIX)) {
        throw invalidMaterial();
    }
    return access;
}
function credentialTypeOf(row, family) {
    const notMine = { kind: 'not-mine' };
    if (!row.operations.includes('read'))
        return notMine;
    if (!row.categories.includes(family.category))
        return notMine;
    if ('classify' in family) {
        const metadata = rowFactsOf(row);
        let type;
        // The id's type is only a hint; the vault's auth method determines serving.
        switch (metadata.authMethod) {
            case 'apikey':
                type = 'api_key';
                break;
            case 'chatgpt':
            case 'antigravity':
            case 'oauth':
                type = 'oauth';
                break;
            default:
                return { kind: 'refused', code: 'unknown-auth-method' };
        }
        const facts = {
            credentialId: row.id,
            credentialType: type,
            categories: row.categories,
            refreshAdapter: row.refreshAdapter,
            ...metadata,
        };
        if (facts.providerIds === undefined)
            return { kind: 'refused', code: 'unmapped' };
        try {
            const result = family.classify(facts);
            if (result.kind === 'not-mine')
                return notMine;
            if (result.kind === 'mine' && typeof result.member === 'string')
                return { kind: 'mine', type, member: result.member };
            if (result.kind === 'refused' &&
                typeof result.code === 'string' &&
                /^[a-z][a-z0-9-]{0,31}$/.test(result.code) &&
                !result.code.includes('\n') &&
                family.refusalCodes.includes(result.code))
                return { kind: 'refused', code: result.code };
        }
        catch {
            // A classifier error may contain vault data; expose only a fixed code.
        }
        return { kind: 'refused', code: 'unclassified' };
    }
    const type = row.credentialType;
    if (type === 'oauth') {
        if (row.refreshAdapter !== family.refreshAdapter)
            return notMine;
    }
    else if (type === 'api_key') {
        if (!family.apiKeys || row.refreshAdapter !== undefined)
            return notMine;
    }
    else {
        return notMine;
    }
    const { authMethod } = rowFactsOf(row, { includeProviderIds: false });
    // Older vaults omit the method. If present, it must match the serving type.
    if (authMethod !== undefined) {
        const matchesType = type === 'oauth'
            ? authMethod === 'chatgpt' ||
                authMethod === 'antigravity' ||
                authMethod === 'oauth'
            : authMethod === 'apikey';
        if (!matchesType)
            return { kind: 'refused', code: 'unknown-auth-method' };
    }
    return { kind: 'mine', type };
}
/** Structural access keeps the public facts independent of client declarations. */
function rowFactsOf(row, { includeProviderIds = true } = {}) {
    const metadata = row;
    return {
        providerIds: includeProviderIds ? metadata.providerIds : undefined,
        authMethod: metadata.authMethod,
    };
}
function isVaultConditionReason(reason) {
    return (reason === 'provider_verification_required' ||
        reason === 'provider_ineligible' ||
        reason === 'provider_suspended');
}
function vaultConditionOf(row) {
    const condition = row.condition;
    if (!condition)
        return undefined;
    const { reason, sinceMs } = condition;
    if (isVaultConditionReason(reason) &&
        Number.isSafeInteger(sinceMs) &&
        sinceMs > 0)
        return Object.freeze({ reason, sinceMs });
    return undefined;
}
function httpsActionUrl(actionUrl) {
    if (typeof actionUrl !== 'string')
        return undefined;
    try {
        // Keep the original spelling so the vault can enforce its own link rules.
        if (new URL(actionUrl).protocol === 'https:')
            return actionUrl;
    }
    catch {
        // An unparseable link does not invalidate the condition itself.
    }
    return undefined;
}
/**
 * The grants named in the vault's list reply, or undefined when it names none.
 * Both fields must be present: a reply carrying only one of them is treated as
 * unknown rather than completed with a guess. claustrum-client already refuses
 * a malformed value, so nothing here validates it again.
 */
function grantReachOf(listed) {
    const { grants, grantTuples } = listed;
    if (grants === undefined || grantTuples === undefined)
        return undefined;
    return Object.freeze({
        grants,
        tuples: Object.freeze(grantTuples.map(({ selectorKind, selector, operation }) => Object.freeze({ selectorKind, selector, operation }))),
    });
}
/**
 * Reads this consumer's vault credentials (list, fetch, 401 report), with the
 * enrollment token or the host's grant as authorization. Used by every host of a
 * plugin. Every physical send asks the vault first while reachable. Only an
 * unreachable vault permits reuse of the last validated receipt, in memory and
 * bounded by its expiry. Outside host authority the enrollment token is re-read
 * per operation so revocation and disconnect still take effect without a restart.
 */
export class ClaustrumScopedCustody {
    #client;
    #readToken;
    #now;
    #family;
    #parseIdentity;
    #sameAccount;
    #requireAssertion;
    #logger;
    #transportCallbacks;
    #provenance = new WeakMap();
    #reports = new WeakMap();
    #conditionReports = new Map();
    #conditionClears = new Map();
    #conditionsUnsupported = false;
    #pendingConditionCalls = 0;
    #kept = new Map();
    #keptAttempts = new WeakMap();
    #usage;
    #usageServed = new Map();
    #setTimeout;
    #clearTimeout;
    #reachabilityGeneration = 0;
    #outage;
    #outageAttempt;
    #authorizing = new Set();
    #probeTimer;
    #probing = false;
    #lastProbeAt = -Infinity;
    #probeDelay = 2_000;
    #closed = false;
    /** The view of the last successful `discover()`, for `watchRoster`. */
    #discoveredView;
    #discoveredConditions = new Map();
    #watches = new Set();
    #shutdownWork = new Set();
    #warnShutdown;
    #onDrainTimeout;
    #disposing;
    constructor(options) {
        if (hasVaultHost() && options.client && !isVaultHostClient(options.client))
            throw new ClaustrumUnreachableError();
        const tokenPath = options.tokenPath;
        if (options.readToken) {
            this.#readToken = options.readToken;
        }
        else if (tokenPath) {
            this.#readToken = () => readClaustrumEnrollmentToken(tokenPath);
        }
        else if (hasVaultHost()) {
            this.#readToken = async () => {
                throw new ClaustrumConsumerError('not-enrolled', 'Claustrum enrollment token path is required');
            };
        }
        else {
            throw new ClaustrumConsumerError('not-enrolled', 'Claustrum enrollment token path is required');
        }
        this.#client = options.client ?? connectVaultHost(options.pluginId);
        this.#family = options.family;
        this.#parseIdentity = options.parseIdentity;
        this.#sameAccount = options.sameAccount;
        this.#requireAssertion = options.requireAssertion ?? false;
        this.#now = options.now ?? Date.now;
        this.#logger = options.logger ?? defaultLogger;
        this.#transportCallbacks = {
            onTransportLost: options.onTransportLost,
            onReachable: options.onReachable,
            onFirstAnswer: options.onFirstAnswer,
        };
        this.#warnShutdown = shutdownWarning(this.#logger);
        this.#setTimeout = options.setTimeoutImpl ?? setTimeout;
        this.#clearTimeout = options.clearTimeoutImpl ?? clearTimeout;
        const currentClient = () => this.#client;
        this.#usage = new ScopedUsageReporter({
            client: {
                // Queued readings follow a replacement without losing client capability checks.
                get reportUsageScoped() {
                    const client = currentClient();
                    return client.reportUsageScoped?.bind(client);
                },
            },
            binding: (id) => this.#usageServed.get(id),
            token: async () => hasVaultHost() ? '' : checkedEnrollmentToken(await this.#readToken()),
            logger: this.#logger,
            setTimeout: this.#setTimeout,
            clearTimeout: this.#clearTimeout,
        });
    }
    /**
     * Replace the connection to the same vault without discarding receipts or
     * their enrollment tokens. Open roster watches restart on the new client;
     * their existing handles remain usable. Passing the current client does nothing.
     * Neither client is closed here: the caller closes the old one, and custody's
     * close()/dispose() still closes the client it holds at shutdown.
     * While hosted, next must come from connectVaultHost, as in the constructor.
     */
    replaceClient(next) {
        this.#check();
        if (next === this.#client)
            return;
        if (hasVaultHost() && !isVaultHostClient(next))
            throw new ClaustrumUnreachableError();
        this.#client = next;
        this.#conditionsUnsupported = false;
        for (const watch of this.#watches)
            watch.restart();
    }
    /** A watch losing its transport is the same outage as an unreachable read. */
    transportLost(error) {
        if (this.#closed || this.#outage)
            return;
        const unreachable = new ClaustrumUnreachableError(error instanceof ClaustrumUnreachableError ? error.reason : undefined);
        this.#outage = {
            since: this.#now(),
            error: unreachable,
            restUntil: -Infinity,
        };
        this.#logger.warn('serving kept vault receipt', { reason: 'unreachable' });
        this.#scheduleProbe();
        notifyVaultTransport(this.#logger, 'onTransportLost', this.#transportCallbacks.onTransportLost, Object.freeze(unreachable.reason === undefined ? {} : { reason: unreachable.reason }));
    }
    /** Any vault answer ends transport fallback, even when it refuses access. */
    reachable() {
        if (this.#closed)
            return;
        const firstAnswer = this.#reachabilityGeneration === 0;
        this.#reachabilityGeneration++;
        if (this.#outage) {
            this.#outage = undefined;
            if (this.#probeTimer)
                this.#clearTimeout(this.#probeTimer);
            this.#probeTimer = undefined;
            this.#probeDelay = 2_000;
            for (const kept of this.#kept.values())
                kept.since = null;
            (this.#logger.info ?? defaultLogger.info)('vault receipt serving resumed', { reason: 'reachable' });
            notifyVaultTransport(this.#logger, 'onReachable', this.#transportCallbacks.onReachable);
        }
        if (firstAnswer)
            notifyVaultTransport(this.#logger, 'onFirstAnswer', this.#transportCallbacks.onFirstAnswer);
    }
    #transportLostIfCurrent(generation, error) {
        // A vault answer after the call started is newer evidence of reachability.
        if (generation === this.#reachabilityGeneration)
            this.transportLost(error);
    }
    #scheduleProbe() {
        if (this.#closed || !this.#outage || this.#probeTimer || this.#probing)
            return;
        this.#probeTimer = this.#setTimeout(() => {
            this.#probeTimer = undefined;
            this.#probe(true);
        }, this.#probeDelay);
        this.#probeTimer.unref?.();
    }
    #probe(idle = false) {
        if (this.#closed || !this.#outage || this.#probing)
            return;
        if (this.#now() - this.#lastProbeAt < 1_000) {
            this.#scheduleProbe();
            return;
        }
        this.#lastProbeAt = this.#now();
        this.#probing = true;
        // Both triggers share list_scoped discovery, including its receipt-drop rules.
        // Sends never await discovery or let idle backoff delay the next send probe.
        // A probe commits no roster, so it is not the host's discovery and does
        // not move the view a roster watch compares notices against.
        void this.#list()
            .catch(() => {
            if (idle && this.#outage)
                this.#probeDelay = Math.min(this.#probeDelay * 2, 30_000);
        })
            .finally(() => {
            this.#probing = false;
            this.#scheduleProbe();
        });
    }
    #check(signal) {
        if (this.#closed)
            throw new ClaustrumConsumerError('closed', 'Claustrum scoped custody is closed');
        signal?.throwIfAborted();
    }
    async #token(signal) {
        this.#check(signal);
        // The host ignores this empty argument; it never reaches a vault as a token.
        if (hasVaultHost())
            return '';
        if (phaseDiagnostics.hasSubscribers)
            phaseDiagnostics.publish({
                logger: this.#logger,
                phase: 'token read begin',
            });
        const pending = this.#readToken();
        this.#shutdownWork.add(pending);
        let value;
        try {
            value = await pending;
        }
        finally {
            this.#shutdownWork.delete(pending);
            if (phaseDiagnostics.hasSubscribers)
                phaseDiagnostics.publish({
                    logger: this.#logger,
                    phase: 'token read end',
                });
        }
        this.#check(signal);
        return checkedEnrollmentToken(value);
    }
    async #call(operation, signal, receiptWait) {
        this.#check(signal);
        const generation = this.#reachabilityGeneration;
        const deadline = receiptWait?.deadline;
        let result;
        let removeAbortListener;
        let timer;
        let timedOut;
        try {
            const pending = operation();
            if (receiptWait) {
                // getScoped cannot be cancelled. Observe a late answer for reachability
                // only; the caller's race can no longer deliver its receipt.
                const lateAnswer = () => {
                    if (timedOut || signal?.aborted)
                        this.reachable();
                };
                void pending.then(lateAnswer, (error) => {
                    if (classifyVaultFailure(error) === 'answered')
                        lateAnswer();
                });
            }
            result =
                signal || deadline !== undefined
                    ? await Promise.race([
                        pending,
                        new Promise((_resolve, reject) => {
                            if (deadline !== undefined) {
                                timer = this.#setTimeout(() => {
                                    if (signal?.aborted)
                                        return;
                                    timedOut = new VaultReceiptDeadlineError();
                                    this.#transportLostIfCurrent(generation, timedOut);
                                    reject(timedOut);
                                }, Math.max(0, deadline - this.#now()));
                                timer.unref?.();
                            }
                            if (signal) {
                                const abort = () => reject(signal.reason);
                                signal.addEventListener('abort', abort, { once: true });
                                removeAbortListener = () => signal.removeEventListener('abort', abort);
                                if (signal.aborted)
                                    abort();
                            }
                        }),
                    ])
                    : await pending;
        }
        catch (error) {
            this.#check(signal);
            // The timer already considered whether to record a transport loss.
            if (timedOut)
                throw timedOut;
            if (classifyVaultFailure(error) === 'unreachable') {
                this.#transportLostIfCurrent(generation, error);
                throw new ClaustrumUnreachableError(error instanceof ClaustrumUnreachableError ? error.reason : undefined);
            }
            this.reachable();
            // Keep answered refusals (code, class and action), not raw errors whose
            // text may echo request parameters that include the enrollment token.
            if (error instanceof ClaustrumCredentialError)
                throw error;
            throw new ClaustrumConsumerError('unavailable', 'Claustrum scoped operation failed');
        }
        finally {
            if (timer !== undefined)
                this.#clearTimeout(timer);
            removeAbortListener?.();
        }
        this.#check(signal);
        this.reachable();
        return result;
    }
    /**
     * List this consumer's credentials. A record that cannot be used is skipped
     * and warned about rather than failing the whole list, so one bad record
     * never hides every other account. Records outside the family are not
     * skipped records: they simply are not this consumer's.
     */
    async discover(signal) {
        const inventory = await this.#list(signal);
        this.#discoveredView = inventory.view;
        this.#discoveredConditions.clear();
        for (const { credentialId, condition } of inventory.credentials) {
            if (condition)
                this.#discoveredConditions.set(credentialId, condition);
        }
        return inventory;
    }
    async #list(signal) {
        let inventory;
        let token;
        try {
            token = await this.#token(signal);
        }
        catch (error) {
            this.#kept.clear();
            this.#clearUsageOwnership();
            throw error;
        }
        if (phaseDiagnostics.hasSubscribers)
            phaseDiagnostics.publish({
                logger: this.#logger,
                phase: 'list scoped begin',
            });
        try {
            inventory = await this.#call(() => this.#client.listScoped(token), signal);
        }
        catch (error) {
            // The call already handled reachability; only apply the receipt drop here.
            if (classifyVaultFailure(error) !== 'unreachable') {
                this.#kept.clear();
                this.#clearUsageOwnership();
            }
            throw error;
        }
        finally {
            if (phaseDiagnostics.hasSubscribers)
                phaseDiagnostics.publish({
                    logger: this.#logger,
                    phase: 'list scoped end',
                });
        }
        const decodeFailures = inventoryDecodeFailures(inventory);
        if (decodeFailures) {
            this.#logger.warn('undecodable vault rows', {
                count: decodeFailures.count,
            });
            // The vault answered, but an unidentified row could be any account.
            // Fail discovery outside the refusal handler to preserve the roster
            // and the receipts held in memory for outages.
            if (!decodeFailures.credentialIds)
                throw new ClaustrumConsumerError('invalid-state', 'Claustrum inventory contains an unidentified undecodable row');
        }
        const skipped = [];
        const refused = [];
        let notMine = 0;
        const candidates = [];
        const counts = new Map();
        for (const row of inventory.rows) {
            const classified = credentialTypeOf(row, this.#family);
            if (classified.kind === 'not-mine') {
                notMine++;
                continue;
            }
            if (classified.kind === 'refused') {
                refused.push({
                    ...(row.id.trim() && { credentialId: row.id }),
                    code: classified.code,
                });
                continue;
            }
            candidates.push({
                row,
                type: classified.type,
                ...(classified.member !== undefined && { member: classified.member }),
            });
            counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
        }
        const credentials = [];
        for (const { row, type, member } of candidates) {
            let reason;
            if (!row.id.trim())
                reason = 'empty credential id';
            else if ((counts.get(row.id) ?? 0) > 1)
                reason = 'duplicate credential id';
            else if (row.accountId !== undefined && !row.accountId.trim())
                reason = 'blank account identity';
            else if (!row.state.trim())
                reason = 'empty state';
            if (reason) {
                skipped.push({
                    ...(row.id.trim() && { credentialId: row.id }),
                    ...(member !== undefined && { member }),
                    reason,
                });
                continue;
            }
            const condition = vaultConditionOf(row);
            credentials.push(Object.freeze({
                credentialId: row.id,
                credentialType: type,
                ...(member !== undefined && { member }),
                ...(row.accountId !== undefined && {
                    accountIdentity: row.accountId,
                }),
                state: row.state,
                ...(row.email !== undefined && { email: row.email }),
                ...(row.orgName !== undefined && { orgName: row.orgName }),
                ...(condition && { condition }),
            }));
        }
        for (const record of skipped)
            this.#logger.warn('skipped malformed vault record', record);
        const grantReach = grantReachOf(inventory);
        const classifying = 'classify' in this.#family;
        return {
            view: inventory.view,
            credentials: Object.freeze(credentials),
            skipped: Object.freeze(skipped),
            ...(decodeFailures?.credentialIds && {
                undecodableCredentialIds: Object.freeze(decodeFailures.credentialIds),
            }),
            ...((classifying || refused.length > 0) && {
                refused: Object.freeze(refused),
            }),
            ...(classifying && { notMine }),
            ...(grantReach && { grantReach }),
        };
    }
    /**
     * Apply a failed account listing: any answer from the vault (a refusal such
     * as a revoked enrollment's `not_found`) drops every kept receipt, while an
     * unreachable vault keeps them. A vault watch that ends with the same
     * refusal calls this too, so both paths treat it alike.
     */
    listFailed(error) {
        if (classifyVaultFailure(error) === 'unreachable')
            this.transportLost(error);
        else {
            this.reachable();
            this.#kept.clear();
            this.#clearUsageOwnership();
        }
    }
    /** Discard bearer material when a route is removed, declined or rebound. */
    forget(credentialId) {
        this.#kept.delete(credentialId);
        this.#usageServed.delete(credentialId);
        this.#usage.forget(credentialId);
    }
    #clearUsageOwnership() {
        for (const id of this.#usageServed.keys())
            this.#usage.forget(id);
        this.#usageServed.clear();
    }
    /** Apply an already-held roster; this never fetches credentials or writes it. */
    retain(identities) {
        const current = new Map(identities.map((identity) => [identity.credentialId, identity]));
        for (const [id, kept] of this.#kept) {
            const identity = current.get(id);
            if (!identity?.enabled ||
                identity.state !== 'active' ||
                identity.credentialType !== kept.attempt.credentialType ||
                identity.accountIdentity !== kept.attempt.expectedAccountIdentity)
                this.forget(id);
        }
        for (const [id, served] of this.#usageServed) {
            const identity = current.get(id);
            if (!identity?.enabled ||
                identity.state !== 'active' ||
                identity.credentialType !== served.credentialType ||
                identity.accountIdentity !== served.accountIdentity)
                this.forget(id);
        }
    }
    /** A frozen, non-secret summary for a plugin's status display. */
    keptReceiptState() {
        let since = null;
        for (const [id, kept] of this.#kept) {
            if (!this.#usable(kept.attempt)) {
                this.forget(id);
                continue;
            }
            if (kept.since !== null)
                since = Math.min(since ?? kept.since, kept.since);
        }
        return Object.freeze({ active: since !== null, since });
    }
    #usable(attempt) {
        return attempt.expiresAtMs === null
            ? attempt.credentialType === 'api_key'
            : attempt.expiresAtMs - this.#now() > KEPT_RECEIPT_MARGIN_MS;
    }
    /** Ask the vault while reachable; retain one validated receipt in memory only. */
    async authorize(identity, signal, routeId = 'vault') {
        this.#check(signal);
        const controller = new AbortController();
        const combined = signal && combineAbortSignals([signal, controller.signal]);
        this.#authorizing.add(controller);
        try {
            return await this.#authorize(identity, combined?.signal ?? controller.signal, routeId);
        }
        finally {
            this.#authorizing.delete(controller);
            combined?.dispose();
        }
    }
    async #authorize(identity, signal, routeId) {
        const { credentialId, credentialType, accountIdentity } = identity;
        let kept = this.#kept.get(credentialId);
        if (kept &&
            (kept.attempt.credentialType !== credentialType ||
                kept.attempt.expectedAccountIdentity !== accountIdentity ||
                !this.#usable(kept.attempt))) {
            this.forget(credentialId);
            kept = undefined;
        }
        // A missing or invalid enrollment is not a transport outage.
        let token;
        try {
            token = await this.#token(signal);
        }
        catch (error) {
            this.#kept.clear();
            this.#clearUsageOwnership();
            throw error;
        }
        if (this.#outage && kept) {
            this.#probe();
            return this.#serveKept(credentialId, kept, token, routeId, this.#outage.error);
        }
        try {
            const attempt = await this.#authorizeFromVault({ credentialId, credentialType, accountIdentity }, token, kept !== undefined, signal);
            this.#check(signal);
            const current = this.#kept.get(credentialId);
            // An older read can still serve its caller without replacing a newer
            // receipt or changing its queued usage ownership.
            if (current && current.attempt.recordVersion > attempt.recordVersion)
                return attempt;
            this.#kept.set(credentialId, { attempt, routeId, since: null });
            // Preserve queued usage across repeated sends for the same binding, but
            // discard it if a new authorization serves a different account, even
            // when the roster did not yet name either account.
            const served = this.#usageServed.get(credentialId);
            if (!served ||
                served.accountIdentity !== accountIdentity ||
                served.credentialType !== credentialType ||
                served.servedAccountIdentity !== attempt.accountIdentity) {
                this.#usage.forget(credentialId);
                this.#usageServed.set(credentialId, {
                    ...identity,
                    servedAccountIdentity: attempt.accountIdentity,
                });
            }
            return attempt;
        }
        catch (error) {
            this.#check(signal);
            if (classifyVaultFailure(error) !== 'unreachable') {
                this.forget(credentialId);
                throw error;
            }
            return this.#serveKept(credentialId, kept, token, routeId, error instanceof ClaustrumUnreachableError
                ? error
                : new ClaustrumUnreachableError());
        }
    }
    async #authorizeFromVault(identity, token, hasKept, signal) {
        const deadline = this.#now() + VAULT_RECEIPT_WAIT_MS;
        if (this.#outage) {
            return this.#authorizeDuringOutage(this.#outage, identity, token, deadline, signal);
        }
        try {
            return await this.#authorizeFresh(identity, token, signal, deadline);
        }
        catch (error) {
            this.#check(signal);
            const outage = this.#outage;
            if (!outage ||
                hasKept ||
                error instanceof VaultReceiptDeadlineError ||
                this.#now() >= deadline ||
                classifyVaultFailure(error) !== 'unreachable')
                throw error;
            // An early failure can spend the rest of this request's wait on recovery.
            return this.#authorizeDuringOutage(outage, identity, token, deadline, signal);
        }
    }
    async #authorizeDuringOutage(outage, identity, token, deadline, signal) {
        const now = this.#now();
        if (this.#outageAttempt === outage || now < outage.restUntil)
            throw outage.error;
        this.#outageAttempt = outage;
        try {
            const youngUntil = outage.since + VAULT_YOUNG_OUTAGE_MS;
            return now < youngUntil
                ? await this.#waitForReceipt(identity, token, Math.min(deadline, youngUntil), outage.error, signal)
                : await this.#authorizeFresh(identity, token, signal, deadline);
        }
        catch (error) {
            this.#check(signal);
            if (this.#outage === outage &&
                classifyVaultFailure(error) === 'unreachable')
                outage.restUntil = this.#now() + VAULT_OUTAGE_REST_MS;
            throw error;
        }
        finally {
            if (this.#outageAttempt === outage)
                this.#outageAttempt = undefined;
        }
    }
    async #waitForReceipt(identity, token, deadline, error, signal) {
        const remaining = deadline - this.#now();
        if (remaining <= 0)
            throw error;
        const budget = new AbortController();
        const wait = combineAbortSignals([signal, budget.signal]);
        let readingGeneration;
        // One deadline covers both the backoffs and the reads they start.
        const timer = this.#setTimeout(() => {
            if (readingGeneration !== undefined && !signal.aborted)
                this.#transportLostIfCurrent(readingGeneration, error);
            budget.abort(error);
        }, remaining);
        timer.unref?.();
        try {
            let delay = 250;
            for (;;) {
                await this.#receiptBackoff(delay, wait.signal);
                readingGeneration = this.#reachabilityGeneration;
                try {
                    return await this.#authorizeFresh(identity, token, wait.signal);
                }
                catch (failure) {
                    this.#check(wait.signal);
                    if (!(failure instanceof ClaustrumUnreachableError))
                        throw failure;
                    error = failure;
                    delay = Math.min(delay * 2, 1_000);
                }
                finally {
                    readingGeneration = undefined;
                }
            }
        }
        finally {
            this.#clearTimeout(timer);
            wait.dispose();
        }
    }
    #receiptBackoff(delay, signal) {
        this.#check(signal);
        return new Promise((resolve, reject) => {
            const abort = () => {
                this.#clearTimeout(timer);
                signal.removeEventListener('abort', abort);
                reject(signal.reason);
            };
            const timer = this.#setTimeout(() => {
                signal.removeEventListener('abort', abort);
                resolve();
            }, delay);
            timer.unref?.();
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted)
                abort();
        });
    }
    #serveKept(credentialId, kept, token, routeId, error) {
        // Only discard this call's snapshot; a concurrent call may have replaced it.
        if (!kept || this.#kept.get(credentialId) !== kept)
            throw error;
        if (!this.#usable(kept.attempt)) {
            this.forget(credentialId);
            throw error;
        }
        if (kept.since === null)
            kept.since = this.#now();
        const attempt = Object.freeze(Object.defineProperty({ ...kept.attempt, fromKeptReceipt: true }, 'accessToken', { value: kept.attempt.accessToken, enumerable: false }));
        this.#provenance.set(attempt, this.#provenance.get(kept.attempt) ?? { token });
        this.#keptAttempts.set(attempt, routeId);
        return attempt;
    }
    /**
     * Fetch and validate a fresh receipt before retaining it. The vault assertion
     * (or the plugin's token parse) must agree with the roster when both exist.
     * With requireAssertion, an absent assertion also refuses rather than
     * treating the roster's expectation as proof of the served account.
     */
    async #authorizeFresh(identity, token, signal, deadline) {
        if (!identity.credentialId)
            throw new ClaustrumConsumerError('route-unavailable', 'Claustrum dispatch requires a credential id');
        // Capture the caller's fields before yielding so a later mutation cannot move the fence.
        const { credentialId, credentialType, accountIdentity } = identity;
        if (this.#requireAssertion && accountIdentity === undefined)
            throw new ClaustrumConsumerError('identity-unasserted', 'Claustrum dispatch requires a known account identity');
        const served = await this.#call(() => this.#client.getScoped({
            credentialId,
            enrollmentToken: token,
            ...(credentialType === 'oauth' && { minTtlMs: SERVING_MARGIN_MS }),
        }), signal, { deadline });
        if (served.credentialId !== undefined &&
            served.credentialId !== credentialId) {
            throw new ClaustrumConsumerError('identity-changed', 'Claustrum served credential identity changed');
        }
        const expiresAtMs = served.expiresAtMs;
        if (!Number.isSafeInteger(served.recordVersion) ||
            served.recordVersion < 0 ||
            (expiresAtMs === null && credentialType === 'oauth') ||
            (expiresAtMs !== null &&
                (!Number.isFinite(expiresAtMs) ||
                    expiresAtMs - this.#now() < SERVING_MARGIN_MS))) {
            throw new ClaustrumConsumerError('insufficient-validity', 'Claustrum served credential has insufficient validity');
        }
        const accessToken = accessTokenFromMaterial(served.material);
        const assertedIdentity = served.accountId?.trim()
            ? served.accountId
            : undefined;
        if (this.#requireAssertion &&
            (served.credentialId === undefined || assertedIdentity === undefined))
            throw new ClaustrumConsumerError('identity-unasserted', 'Claustrum served credential did not assert its identity');
        const parsedIdentity = assertedIdentity === undefined
            ? this.#parseIdentity?.(accessToken)
            : undefined;
        const servedIdentity = assertedIdentity ?? parsedIdentity;
        if (accountIdentity !== undefined &&
            servedIdentity !== undefined &&
            servedIdentity !== accountIdentity) {
            let matches;
            try {
                matches = accountIdentityMatches(accountIdentity, servedIdentity, this.#sameAccount);
            }
            catch (cause) {
                // A plugin failure is a refusal, not a vault outage that can serve a kept receipt.
                throw Object.defineProperty(new ClaustrumConsumerError('identity-changed', 'Claustrum could not verify the served account identity'), 'cause', { value: cause });
            }
            if (!matches)
                throw new ClaustrumConsumerError('identity-changed', 'Claustrum served credential identity changed');
        }
        // Keep the roster spelling after an accepted match so later exact checks
        // still attribute the receipt to that roster row.
        const resolvedIdentity = accountIdentity ?? servedIdentity;
        const source = assertedIdentity !== undefined
            ? 'asserted'
            : parsedIdentity !== undefined
                ? 'parsed'
                : accountIdentity !== undefined
                    ? 'expected'
                    : 'none';
        const attempt = Object.freeze(Object.defineProperty({
            credentialId,
            credentialType,
            ...(resolvedIdentity !== undefined && {
                accountIdentity: resolvedIdentity,
            }),
            accountIdentitySource: source,
            ...(accountIdentity !== undefined && {
                expectedAccountIdentity: accountIdentity,
            }),
            ...(served.credentialId !== undefined && {
                assertedCredentialId: served.credentialId,
            }),
            ...(assertedIdentity !== undefined && {
                assertedAccountIdentity: assertedIdentity,
            }),
            ...(served.projectId !== undefined && {
                projectId: served.projectId,
            }),
            recordVersion: served.recordVersion,
            expiresAtMs,
        }, 'accessToken', { value: accessToken, enumerable: false }));
        this.#provenance.set(attempt, { token });
        return attempt;
    }
    /**
     * Report that a send this consumer actually made was rejected. Only a 401
     * is reported (the vault refuses 429, 402 and 5xx reports), addressed by
     * credential id with the exact record version that send was served, and
     * sent through the current client with the enrollment token that authorized
     * it. A receipt this custody did not issue is refused rather than reported.
     */
    async reportFailure(attempt, status, reporterSource) {
        if (status !== 401)
            return;
        this.#check();
        const provenance = this.#provenance.get(attempt);
        if (!provenance)
            throw new ClaustrumConsumerError('no-receipt', 'Claustrum failure report requires an original dispatch receipt');
        // Drop the rejected record version so it cannot serve during a later
        // outage, even if the vault report fails or is skipped.
        const kept = this.#kept.get(attempt.credentialId);
        if (kept && kept.attempt.recordVersion === attempt.recordVersion)
            this.forget(attempt.credentialId);
        const keptRoute = this.#keptAttempts.get(attempt);
        if (keptRoute !== undefined) {
            this.#logger.debug('scoped 401 not reported', {
                routeId: keptRoute,
                reason: 'kept-receipt',
            });
            return;
        }
        const pending = this.#reports.get(attempt);
        if (pending)
            return pending;
        const report = this.#call(() => this.#client.reportAuthFailureScoped({
            credentialId: attempt.credentialId,
            enrollmentToken: provenance.token,
            providerStatus: 401,
            recordVersion: attempt.recordVersion,
            reporterSource,
        }));
        this.#reports.set(attempt, report);
        try {
            await report;
            this.#logger.debug('scoped 401 reported', {
                credentialId: attempt.credentialId,
                recordVersion: attempt.recordVersion,
                reporterSource,
            });
        }
        catch (error) {
            this.#reports.delete(attempt);
            throw error;
        }
    }
    /**
     * Report a provider login condition as bookkeeping after handing back the
     * reply, never on the request path. Pass the receipt actually sent with it.
     */
    reportCondition(attempt, input) {
        const provenance = this.#provenance.get(attempt);
        if (!provenance)
            return Promise.reject(new ClaustrumConsumerError('no-receipt', 'Claustrum condition report requires an original dispatch receipt'));
        const { reason, providerStatus } = input ?? {};
        if (this.#closed ||
            this.#keptAttempts.has(attempt) ||
            providerStatus !== 403 ||
            !isVaultConditionReason(reason))
            return Promise.resolve('skipped');
        const { credentialId, recordVersion } = attempt;
        const actionUrl = reason === 'provider_verification_required'
            ? httpsActionUrl(input.actionUrl)
            : undefined;
        return this.#conditionOnce(this.#conditionReports, JSON.stringify([credentialId, recordVersion, reason]), { credentialId, recordVersion, reason }, (client) => client.reportCondition?.({
            credentialId,
            recordVersion,
            reason,
            providerStatus,
            ...(actionUrl !== undefined && { actionUrl }),
            enrollmentToken: provenance.token,
        }));
    }
    /**
     * Clear a listed condition as bookkeeping after handing back a successful
     * reply, never on the request path. Pass the receipt actually sent with it.
     */
    clearCondition(attempt) {
        const provenance = this.#provenance.get(attempt);
        if (!provenance)
            return Promise.reject(new ClaustrumConsumerError('no-receipt', 'Claustrum condition clear requires an original dispatch receipt'));
        if (this.#closed || this.#keptAttempts.has(attempt))
            return Promise.resolve('skipped');
        const { credentialId, recordVersion } = attempt;
        const condition = this.#discoveredConditions.get(credentialId);
        if (!condition)
            return Promise.resolve('skipped');
        return this.#conditionOnce(this.#conditionClears, JSON.stringify([credentialId, condition.sinceMs]), { credentialId, recordVersion, reason: condition.reason }, (client) => client.clearCondition?.({
            credentialId,
            recordVersion,
            enrollmentToken: provenance.token,
        }));
    }
    #conditionOnce(outcomes, key, details, send) {
        const previous = outcomes.get(key);
        if (previous)
            return previous;
        if (this.#conditionsUnsupported)
            return Promise.resolve('unsupported');
        // A lost reply may already have committed. Keep the result so a later call
        // for the same key does not retry it, even after client replacement.
        const pending = Promise.resolve().then(async () => {
            const client = this.#client;
            if (this.#conditionsUnsupported)
                return 'unsupported';
            try {
                const sent = send(client);
                if (!sent)
                    return 'unsupported';
                if ((await sent) === false)
                    this.#debugCondition('scoped login condition not cleared', details);
                return 'reported';
            }
            catch (error) {
                if (error instanceof ClaustrumCredentialError &&
                    error.code === 'unknown_method') {
                    if (client === this.#client)
                        this.#conditionsUnsupported = true;
                    return 'unsupported';
                }
                this.#debugCondition('scoped login condition update failed', details);
                return 'failed';
            }
        });
        outcomes.set(key, pending);
        this.#pendingConditionCalls++;
        this.#shutdownWork.add(pending);
        void pending.then(() => {
            this.#pendingConditionCalls--;
            this.#shutdownWork.delete(pending);
        });
        return pending;
    }
    #debugCondition(message, details) {
        try {
            this.#logger.debug(message, details);
        }
        catch {
            // A caller's logger must not turn bookkeeping into a rejection.
        }
    }
    /**
     * Watch this consumer's visible vault accounts instead of listing them on a
     * short timer. Opens one `watchScoped` on this custody's client and calls
     * `onView` when the host must run its discovery (see
     * `ClaustrumRosterWatchOptions`). A claustrum-client without `watchScoped`
     * (before 0.12.0) or a vault that answers `unknown_method` reports
     * `fallback` and opens nothing. A watch that closes before any notice was
     * never accepted: the client reads once to learn why, and the watch reports
     * `fallback` and tries one new watch after `WATCH_RETRY_MS`, never in a
     * loop. A watch that closes after notices is re-opened after
     * `RESUBSCRIBE_BACKOFF_MS`, doubling per close in a row. A lost transport
     * starts this custody's outage, exactly as an unreachable call does, and
     * the first notice of a watch ends it. Timers are unreferenced; `close()`
     * on the returned watch or on this custody stops it.
     *
     * The watch keeps no history, so the host still lists on a slow timer while
     * the mode is `watching`: every `SAFETY_POLL_MS` (five minutes). In any
     * other mode the host keeps its usual list timer.
     */
    watchRoster(options) {
        this.#check();
        const currentView = options.view ?? (() => this.#discoveredView);
        let discovering;
        let watch;
        const create = (resubscribed = false) => {
            const client = this.#client;
            const watchScoped = client.watchScoped;
            let watchGeneration;
            const opened = new ScopedRosterWatch({
                client: {
                    ...(typeof watchScoped === 'function' && {
                        watchScoped: (...args) => {
                            // The watch doesn't expose when its confirming read starts, so
                            // use the earlier generation from when the watch opens.
                            watchGeneration = this.#reachabilityGeneration;
                            return watchScoped.apply(client, args);
                        },
                    }),
                },
                enrollmentToken: () => this.#token(),
                // Nothing observed the gap between clients, even if the view is unchanged.
                view: () => (resubscribed ? undefined : currentView()),
                discover: async (view) => {
                    // An old watch's discovery may still be committing the host's roster.
                    while (discovering)
                        await discovering.catch(() => { });
                    if (watch !== opened)
                        return;
                    resubscribed = false;
                    discovering = Promise.resolve().then(() => options.onView(view));
                    try {
                        await discovering;
                    }
                    finally {
                        discovering = undefined;
                    }
                },
                onRefused: (error) => {
                    if (classifyVaultFailure(error) === 'unreachable')
                        this.#transportLostIfCurrent(watchGeneration, error);
                    else
                        this.listFailed(error);
                    options.onRefused?.(error);
                },
                onTransportLost: () => this.transportLost(),
                onReachable: () => this.reachable(),
                onError: options.onError,
                onMode: options.onMode,
                logger: this.#logger,
                now: this.#now,
                setTimeoutImpl: this.#setTimeout,
                clearTimeoutImpl: this.#clearTimeout,
            });
            return opened;
        };
        watch = create();
        const tracked = {
            restart: () => {
                const previousMode = watch.mode;
                watch.stop();
                watch = create(true);
                if (previousMode !== watch.mode)
                    options.onMode?.(watch.mode);
                watch.start();
            },
            stop: () => watch.stop(),
        };
        this.#watches.add(tracked);
        watch.start();
        return {
            get mode() {
                return watch.mode;
            },
            close: () => {
                this.#watches.delete(tracked);
                watch.stop();
            },
        };
    }
    /**
     * Queue reply quota metadata and return synchronously. Pass rate-limit
     * headers only, never tokens: the library does not filter header names.
     * Only credentials served by this custody and retained in its roster report.
     * Hosts managing their own roster must call retain() when that roster changes.
     */
    reportUsage(input) {
        if (this.#closed)
            return;
        try {
            this.#usage.report(input.credentialId, input.reading);
        }
        catch {
            // Quota bookkeeping must never reject a provider request.
        }
    }
    usageReportState() {
        return this.#usage.state();
    }
    close() {
        if (this.#closed)
            return;
        this.#closed = true;
        for (const controller of this.#authorizing)
            controller.abort();
        this.#authorizing.clear();
        if (this.#probeTimer)
            this.#clearTimeout(this.#probeTimer);
        this.#probeTimer = undefined;
        for (const watch of this.#watches)
            watch.stop();
        this.#watches.clear();
        this.#kept.clear();
        const usage = this.#usage.close();
        const keepClientOpen = usage !== undefined || this.#pendingConditionCalls > 0;
        if (usage) {
            this.#shutdownWork.add(usage);
            void usage.then(() => this.#shutdownWork.delete(usage));
        }
        if (!keepClientOpen)
            this.#client.close();
        this.#disposing = drainShutdown(this.#shutdownWork, (count) => (this.#onDrainTimeout ?? this.#warnShutdown)(count)).finally(() => {
            this.#usage.drop();
            this.#usageServed.clear();
            if (keepClientOpen)
                this.#client.close();
        });
    }
    /** Stop accepting work; give token reads and reply reports one shared 2 s drain. */
    async dispose(onTimeout = this.#warnShutdown) {
        this.#onDrainTimeout = onTimeout;
        this.close();
        await this.#disposing;
    }
}
