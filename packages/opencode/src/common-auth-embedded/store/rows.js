import { randomUUID } from 'node:crypto';
import { accountIdentityMatches } from '../util/account-identity.js';
import { PoolOperationError } from './errors.js';
import { assertNotInsideHook, runInsideHook } from './hooks.js';
import { DUPLICATE_IDENTITY_REASON, disableIdentityDuplicates, disableIn, enableIn, IDENTITY_CONTRADICTED_REASON_PREFIX, recordIdentityIn, } from './identity.js';
import { notReadyError, readPool, runOperation, withTransaction, } from './mutate.js';
import { acceptProviderState, mergedProviderState, planProviderStateIn, providerStateCoverage, replacementProviderState, } from './provider-state.js';
import { assertCredentialGeneration, readRow, refusal, requireBound, rowLockSpec, unknownRow, } from './runtime.js';
import { boundProviderStateDigest, buildRawRows, CREDENTIAL_STAMP_KEY, canonicalDigest, credentialDigest, credentialProblem, dispatchDigest, fingerprintOf, idProblem, isCredentialEpoch, isRecord, nextAddEpochIn, POOL_KEY, PROVIDER_STATE_KEY, parseStamp, providerStateDigest, rosterRowFor, rotationStamp, rowLockKey, stampFor, stateFieldsFor, storedCredential, } from './schema.js';
import { applyTransition, bindReplacement, RESTAMP_FROM_KEY, TRANSITION_STAMP_KEY, } from './torn.js';
export async function protectIn(tx, id, protect) {
    if (!protect)
        return;
    const rows = tx.rows().map((row) => {
        const { id, type, label, enabled, disabledReason, identity, credentialEpoch, stamp, staged, torn, invalid, } = row;
        return {
            id,
            type,
            label,
            enabled,
            disabledReason,
            identity,
            credentialEpoch,
            stamp,
            staged,
            torn,
            invalid,
        };
    });
    const reason = await runInsideHook(tx.info.operation, () => protect({
        id,
        row: rows.find((row) => row.id === id),
        rows,
        config: structuredClone(tx.snapshot.config),
    }));
    if (reason !== undefined)
        throw refusal(tx.info.operation, id, 'row-protected', reason);
}
/** Fields of a state entry that belong to the credential it replaces. */
const CREDENTIAL_STATE_FIELDS = [
    'access',
    'refresh',
    'expires',
    'lastRefreshedAt',
    'apiKey',
];
/**
 * The endpoint an API-key roster row sends its key to, as `buildRawRows` loads
 * it: the trimmed `baseURL`, and a bearer header unless the row names
 * `x-api-key`.
 */
function rowEndpoint(raw) {
    return {
        baseURL: String(raw.baseURL).trim(),
        authHeader: raw.authHeader === 'x-api-key' ? 'x-api-key' : 'authorization-bearer',
    };
}
/**
 * The credential as it will sit in the row. The state file holds only an API
 * key; its endpoint lives in the roster row. So an API key written into a row
 * is sent wherever that row says, and one given for another `baseURL` or
 * `authHeader` would silently be paired with an endpoint it was not issued
 * for. A part the caller leaves out is the row's; a part it gives must equal
 * the row's, else the write is refused (`endpoint-mismatch`) before anything
 * is written. Moving a row to another endpoint is a `replace`, which writes
 * the new endpoint first.
 */
function onRowEndpoint(tx, id, credential) {
    if (credential.type !== 'api')
        return credential;
    const raw = tx.rosterRow(id);
    if (!isRecord(raw)) {
        if (credential.baseURL === undefined)
            throw refusal(tx.info.operation, id, 'invalid-input', 'api credential needs a valid baseURL');
        return { ...credential, baseURL: credential.baseURL };
    }
    const projected = tx.row(id)?.credential;
    const endpoint = projected?.type === 'api'
        ? {
            baseURL: projected.baseURL.trim(),
            authHeader: projected.authHeader ?? 'authorization-bearer',
        }
        : rowEndpoint(raw);
    const baseURL = credential.baseURL?.trim() ?? endpoint.baseURL;
    const authHeader = credential.authHeader ?? endpoint.authHeader;
    if (baseURL !== endpoint.baseURL || authHeader !== endpoint.authHeader)
        throw refusal(tx.info.operation, id, 'endpoint-mismatch', `row ${id} sends its key to another endpoint or header; a key for another endpoint is a replacement`);
    return { ...credential, baseURL, authHeader };
}
/**
 * The binding of a credential written into a row without a replace: the
 * config as it stands in `tx`, plus the identity the same operation is about
 * to record (`learnt`), if any. The identity is the roster row's recorded
 * one, read the way `buildRawRows` reads it. A learnt identity is stamped
 * before the config records it, so a crash between the two writes leaves a
 * stamp naming an identity the config lacks, which every reader completes
 * forward (see `torn.ts`); the reverse order would leave a config identity
 * no stamp proves. An API key's endpoint is the one it was checked against
 * (see `onRowEndpoint`).
 */
function bindingInTx(tx, id, stored, learnt) {
    const raw = tx.rosterRow(id);
    const projected = tx.row(id);
    const identity = learnt ??
        (projected
            ? projected.identity
            : isRecord(raw) && typeof raw.accountId === 'string' && raw.accountId
                ? raw.accountId
                : undefined);
    return {
        ...(identity !== undefined ? { identity } : {}),
        ...(stored.type === 'api'
            ? {
                baseURL: stored.baseURL,
                authHeader: stored.authHeader ?? 'authorization-bearer',
            }
            : {}),
    };
}
/**
 * Build the credential and its state entry without writing. The stamp records
 * the credential's epoch, identity and API endpoint so readers can verify that
 * they belong together. A replacement records the new epoch and account; a
 * rotation keeps the current epoch, account and quota. Pending writes are read
 * as completed when choosing those fields, even while disk config is behind.
 * Endpoint checks and provider-state encoding finish here, before any repair.
 */
function planRotationIn(rt, tx, id, given, extra = {}) {
    const credential = onRowEndpoint(tx, id, given);
    const prior = tx.stateAccount(id);
    const stateWrite = extra.providerState ?? { kind: 'keep' };
    const epoch = tx.row(id)?.credentialEpoch ?? tx.entry(id)?.credentialEpoch;
    const credentialEpoch = typeof epoch === 'number' ? epoch : 1;
    // The provider state goes in the same state write as the credential and
    // its stamp, so no reader ever sees one without the other. A kept value is
    // bound by the new stamp only if the old one bound it to this row at the
    // epoch being written; a replace moves the epoch, so it never keeps one.
    const providerStateBinding = providerStateCoverage(rt.ctx.providerState, stateWrite, prior, prior && Object.hasOwn(prior, PROVIDER_STATE_KEY) ? tx.row(id) : undefined, credentialEpoch);
    const priorStamp = typeof prior?.lastRefreshedAt === 'number'
        ? prior.lastRefreshedAt
        : undefined;
    const stamp = credential.type === 'oauth'
        ? (extra.stamp ?? rotationStamp(priorStamp, rt.ctx.now()))
        : undefined;
    const kept = { ...(prior ?? {}) };
    for (const field of CREDENTIAL_STATE_FIELDS)
        delete kept[field];
    if (extra.clearErrors) {
        delete kept.lastRefreshError;
        delete kept.lastQuotaRefreshError;
        delete kept.quota;
    }
    if (stateWrite.kind === 'clear')
        delete kept[PROVIDER_STATE_KEY];
    else if (stateWrite.kind === 'set')
        kept[PROVIDER_STATE_KEY] = stateWrite.value;
    const stored = storedCredential(credential, stamp);
    const account = {
        ...kept,
        ...stateFieldsFor(credential, stamp),
        [CREDENTIAL_STAMP_KEY]: {
            ...(extra.staged ? { staged: extra.staged } : {}),
            ...(extra.transition !== undefined
                ? { [TRANSITION_STAMP_KEY]: extra.transition }
                : {}),
            ...stampFor(stored, credentialEpoch, extra.binding ?? bindingInTx(tx, id, stored, extra.identity), {
                replace: extra.binding !== undefined,
                ...(providerStateBinding !== undefined
                    ? { providerState: providerStateBinding }
                    : {}),
            }),
        },
    };
    return { stored, account };
}
async function persistRotationIn(tx, id, plan) {
    tx.setStateAccount(id, plan.account);
    await tx.commitState(plan.stored);
    return plan.stored;
}
/** Validate the endpoint and encode provider state and its stamp before committing state. */
export async function rotateIn(rt, tx, id, given, extra = {}) {
    return persistRotationIn(tx, id, planRotationIn(rt, tx, id, given, extra));
}
/**
 * Restamps a bound row's credential, unchanged, so its stamp names the
 * identity the caller is about to record in the config (same epoch, same
 * credential, one state write). Written before the config for the reason
 * `bindingInTx` gives. A row whose stamp is not bound (possible only without
 * `requireCredentialStamps`) gets no new stamp, because a fresh stamp would
 * vouch for a credential this store never proved: its identity is recorded in
 * the config only, and the row keeps the stamp status it had.
 */
async function stampIdentityIn(tx, row, identity, restampFrom) {
    if (!row.credential || row.stamp !== 'bound')
        return;
    const account = tx.stateAccount(row.id);
    // Carry over only provider state proved by the old binding; the new stamp
    // binds it to the identity the config is about to record.
    const providerState = boundProviderStateDigest(account, row.credential, row.credentialEpoch ?? 1, row.identity);
    tx.setStateAccount(row.id, {
        ...(account ?? {}),
        [CREDENTIAL_STAMP_KEY]: {
            ...stampFor(row.credential, row.credentialEpoch ?? 1, bindingInTx(tx, row.id, row.credential, identity), providerState !== undefined ? { providerState } : {}),
            ...(restampFrom !== undefined ? { [RESTAMP_FROM_KEY]: restampFrom } : {}),
        },
    });
    await tx.commitState();
}
function checkInput(operation, id, credential) {
    const idIssue = operation === 'add' ? idProblem(id) : undefined;
    if (idIssue)
        throw refusal(operation, id, 'invalid-input', idIssue);
    const credentialIssue = credentialProblem(credential, {
        baseURLOptional: operation === 'rotate',
    });
    if (credentialIssue)
        throw refusal(operation, id, 'invalid-input', credentialIssue);
}
function requireUsableRow(operation, id, row, credential) {
    if (!row)
        throw unknownRow(operation, id);
    if (row.invalid)
        throw refusal(operation, id, 'invalid-row', `row ${id} failed validation`);
    if (credential && credential.type !== row.type)
        throw refusal(operation, id, 'type-mismatch', `row ${id} holds a ${row.type} credential`);
    return row;
}
export function validateAttribution(operation, id, fence) {
    if (fence !== undefined &&
        !isCredentialEpoch(isRecord(fence) ? fence.credentialEpoch : undefined))
        throw refusal(operation, id, 'invalid-input', 'the attribution must name a credential epoch that is a positive safe integer');
}
/** Exact recorded identity, including absence, is part of a credential fence. */
export function assertRowAttribution(operation, id, row, fence, expect) {
    if (!row)
        throw unknownRow(operation, id);
    // A row that failed validation has no usable credential epoch to compare.
    if (row.invalid)
        throw refusal(operation, id, 'invalid-row', `row ${id} failed validation`);
    if ((row.credentialEpoch ?? 1) !== fence.credentialEpoch ||
        row.identity !== fence.identity ||
        (expect?.credential === 'absent' && row.credential !== undefined))
        throw refusal(operation, id, 'attribution', `the ${operation} of ${id} was issued for a credential or account the row no longer holds`, true);
}
/** The row is recorded for another account than the one given. */
function identityMismatch(operation, id) {
    return refusal(operation, id, 'identity-mismatch', `row ${id} is recorded for another account; a credential of a different account is a replacement`);
}
/** Keying changed between the unlocked read and the locked one: retry. */
function keyChanged(operation, id) {
    return refusal(operation, id, 'row-key-changed', `row ${id}'s wire identity changed while its lock was being taken`, true);
}
/**
 * A strict replay may finish a state-first add, but must not replace what the
 * interrupted write stamped. Load the orphan against its stamped descriptor
 * using the ordinary row/stamp machinery, then compare the caller's material.
 * The roster has no endpoint or identity yet, so neither can be inferred from
 * the incoming add. Refusal happens before even repairing other torn rows.
 */
function matchingInterruptedAdd(rt, tx, input, incoming) {
    const { id, credential, identity } = input;
    if (!rt.ctx.requireCredentialStamps ||
        tx.rosterRow(id) ||
        !hasStateAccount(tx.state, id))
        return undefined;
    const refuse = () => {
        throw refusal('add', id, 'unbound-credential', `orphan ${id} cannot be bound to this add's material; remove it explicitly before adding different material`);
    };
    const account = tx.stateAccount(id);
    const stamp = parseStamp(account?.[CREDENTIAL_STAMP_KEY]);
    if (!stamp?.binding || stamp.dispatch === undefined || stamp.replace)
        return refuse();
    if (credential.type === 'api' &&
        (stamp.binding.baseURL === undefined ||
            stamp.binding.authHeader === undefined))
        return refuse();
    const descriptor = credential.type === 'api'
        ? {
            ...credential,
            baseURL: stamp.binding.baseURL,
            authHeader: stamp.binding.authHeader,
        }
        : credential;
    const [orphan] = buildRawRows({
        accounts: [
            rosterRowFor({
                id,
                credential: descriptor,
                identity: stamp.binding.identity,
                addedAt: 0,
            }),
        ],
        [POOL_KEY]: {
            rows: { [id]: { credentialEpoch: nextAddEpochIn(tx.config, id) } },
        },
    }, tx.state, rt.ctx.codec, rt.ctx.providerState);
    if (!orphan?.credential || orphan.invalid || orphan.stamp !== 'bound')
        return refuse();
    if (identity !== undefined && identity !== orphan.identity)
        return refuse();
    if (credentialDigest(credential) !== stamp.digest)
        return refuse();
    if (credential.type === 'api') {
        if (credential.baseURL.trim() !== stamp.binding.baseURL)
            return refuse();
        if ((credential.authHeader ?? 'authorization-bearer') !==
            stamp.binding.authHeader)
            return refuse();
    }
    else if (dispatchDigest(credential) !== stamp.dispatch)
        return refuse();
    // Provider-state coverage is separate from credential stamp status. Keep
    // the interrupted write's value, but never complete a changed bound value.
    if (stamp.providerState !== undefined && orphan.providerState === undefined)
        return refuse();
    if (incoming !== undefined &&
        providerStateDigest(rt.ctx.providerState, incoming) !== stamp.providerState)
        return refuse();
    return orphan;
}
/** Complete an interrupted staged add only when its stamp and stored credential match. */
function replayStagedAdd(rt, tx, input, incoming) {
    const { id, credential, identity, label } = input;
    const raw = tx.rosterRow(id);
    const fail = () => {
        throw refusal('add', id, raw ? 'id-exists' : 'unbound-credential', `row ${id} does not match this staged add`);
    };
    const account = tx.stateAccount(id);
    const stamp = parseStamp(account?.[CREDENTIAL_STAMP_KEY]);
    const staged = stamp?.staged;
    if (!stamp?.binding ||
        !staged ||
        stamp.replace ||
        stamp.dispatch === undefined)
        return fail();
    if (raw &&
        (raw.type !== credential.type ||
            raw.label !== label ||
            raw.accountId !== identity))
        return fail();
    if (staged.reservation !== input.stage?.reservation ||
        staged.label !== label ||
        staged.disabledReason !== input.disabled?.reason ||
        stamp.binding.identity !== identity)
        return fail();
    const incomingDigest = incoming === undefined ? undefined : canonicalDigest(incoming);
    const storedValue = account?.[PROVIDER_STATE_KEY];
    const storedDigest = storedValue === undefined ? undefined : canonicalDigest(storedValue);
    if (staged.providerState !== incomingDigest ||
        staged.providerState !== storedDigest)
        return fail();
    if (credentialDigest(credential) !== stamp.digest ||
        dispatchDigest(credential) !== stamp.dispatch)
        return fail();
    const config = raw
        ? tx.config
        : {
            accounts: [
                {
                    ...rosterRowFor({
                        id,
                        credential: credential.type === 'api'
                            ? {
                                ...credential,
                                baseURL: stamp.binding.baseURL ?? '',
                                authHeader: stamp.binding.authHeader,
                            }
                            : credential,
                        identity: stamp.binding.identity,
                        label: staged.label,
                        addedAt: 0,
                    }),
                    enabled: false,
                },
            ],
            [POOL_KEY]: {
                rows: {
                    [id]: {
                        credentialEpoch: stamp.credentialEpoch,
                        disabledReason: staged.disabledReason,
                        staged: { reservation: staged.reservation },
                    },
                },
            },
        };
    const row = buildRawRows(config, tx.state, rt.ctx.codec, rt.ctx.providerState).find((row) => row.id === id);
    if (!row?.credential ||
        row.invalid ||
        row.stamp !== 'bound' ||
        row.type !== credential.type ||
        row.enabled ||
        row.label !== staged.label ||
        row.identity !== stamp.binding.identity ||
        row.disabledReason !== staged.disabledReason ||
        row.staged?.reservation !== staged.reservation)
        return fail();
    if (raw)
        return {
            id,
            outcome: 'exists',
            credential: row.credential,
            credentialEpoch: stamp.credentialEpoch,
        };
    if (nextAddEpochIn(tx.config, id) !== stamp.credentialEpoch)
        return fail();
    tx.roster().push({
        ...rosterRowFor({ id, credential, identity, label, addedAt: rt.ctx.now() }),
        enabled: false,
    });
    tx.setEntry(id, {
        credentialEpoch: stamp.credentialEpoch,
        needsFirstReading: credential.type === 'oauth',
        disabledReason: staged.disabledReason,
        staged: { reservation: staged.reservation },
    });
    return tx.commitConfig().then(() => ({
        id,
        outcome: 'completed',
        credential: row.credential,
        credentialEpoch: stamp.credentialEpoch,
    }));
}
function checkStrictIdentity(rt, operation, id, identity) {
    // The stamp reader rejects an empty identity. Refuse it before even a
    // torn-row repair can write, rather than stamping an unusable credential.
    if (rt.ctx.requireCredentialStamps &&
        identity !== undefined &&
        (typeof identity !== 'string' || identity.length === 0))
        throw refusal(operation, id, 'invalid-input', 'identity must be non-empty');
}
function clearLegacyCorruption(tx, id) {
    const raw = tx.rosterRow(id);
    if (!raw || raw.type === 'api' || raw.corrupt !== true)
        return false;
    // Only remove the legacy flag after the new credential has been written:
    // readers must never dispatch the old, flagged credential during the edit.
    delete raw.corrupt;
    return true;
}
export async function addRow(rt, input, options = {}) {
    assertNotInsideHook('add');
    const { ctx } = rt;
    const { id, credential, identity, label } = input;
    const preparing = input.stage !== undefined || input.disabled !== undefined;
    const result = await runOperation(ctx, 'add', id, options.onFailure, async (locks, progress) => {
        checkInput('add', id, credential);
        checkStrictIdentity(rt, 'add', id, identity);
        const mode = options.onExisting ?? 'rotate';
        if (input.stage !== undefined && mode === 'rotate')
            throw refusal('add', id, 'invalid-input', "a staged add needs onExisting: 'refuse' or 'stage-duplicate'");
        if (!['rotate', 'refuse', 'stage-duplicate'].includes(mode) ||
            (input.stage !== undefined &&
                ((label !== undefined && typeof label !== 'string') ||
                    (identity !== undefined &&
                        (typeof identity !== 'string' || !identity)))) ||
            (input.disabled !== undefined &&
                (!isRecord(input.disabled) ||
                    typeof input.disabled.reason !== 'string')) ||
            (input.stage !== undefined &&
                (!isRecord(input.stage) ||
                    typeof input.stage.reservation !== 'string' ||
                    !input.stage.reservation ||
                    !input.disabled)) ||
            (mode === 'stage-duplicate' && (!input.disabled || !input.stage)))
            throw refusal('add', id, 'invalid-input', 'staging requires a reservation and a disabled reason');
        const incoming = input.providerState === undefined
            ? undefined
            : acceptProviderState(ctx.providerState, 'add', id, input.providerState);
        await locks.acquire(rowLockSpec(rt, { id, identity }));
        if (credential.type === 'oauth')
            await locks.acquire(options.providerLock ?? rt.providerLock);
        for (const extra of options.extraLocks ?? [])
            await locks.acquire(extra);
        return withTransaction(ctx, locks, progress, { operation: 'add', rowId: id }, async (tx) => {
            await protectIn(tx, id, options.protect);
            const stateAccounts = isRecord(tx.state.accounts)
                ? tx.state.accounts
                : {};
            const stagedOrphan = Object.entries(stateAccounts).find(([orphanId, account]) => {
                if (orphanId === id ||
                    tx.rosterRow(orphanId) ||
                    !isRecord(account))
                    return false;
                const stamp = account[CREDENTIAL_STAMP_KEY];
                if (!isRecord(stamp) || !Object.hasOwn(stamp, 'staged'))
                    return false;
                return credential.type === 'oauth'
                    ? account.refresh === credential.refresh
                    : typeof account.apiKey === 'string' &&
                        account.apiKey.trim() === credential.apiKey.trim();
            });
            if (stagedOrphan)
                throw refusal('add', stagedOrphan[0], 'row-staged', `orphan ${stagedOrphan[0]} reserves this secret until its staged add is replayed or removed`);
            if (ctx.removedIds.has(id))
                throw refusal('add', id, 'id-removed', `id ${id} was removed from the roster in this process and is not reused`);
            if (input.stage &&
                mode !== 'rotate' &&
                (tx.rosterRow(id) || hasStateAccount(tx.state, id)))
                return replayStagedAdd(rt, tx, input, incoming);
            if (mode === 'rotate') {
                tx.assertNotStaged(id);
                const holder = tx
                    .rows()
                    .find((row) => row.fingerprint === fingerprintOf(credential));
                if (holder)
                    tx.assertNotStaged(holder.id);
            }
            if (mode === 'refuse') {
                const holder = tx
                    .rows()
                    .find((row) => row.fingerprint === fingerprintOf(credential) ||
                    (row.id === id && row.credential));
                const accounts = isRecord(tx.state.accounts)
                    ? tx.state.accounts
                    : {};
                const stateHolder = Object.entries(accounts).find(([, account]) => {
                    if (!isRecord(account))
                        return false;
                    if (credential.type === 'oauth')
                        return account.refresh === credential.refresh;
                    return (typeof account.apiKey === 'string' &&
                        account.apiKey.trim() === credential.apiKey.trim());
                })?.[0];
                const holdingId = holder?.id ?? stateHolder ?? id;
                if (holder ||
                    stateHolder !== undefined ||
                    hasStateAccount(tx.state, id))
                    throw refusal('add', holdingId, 'credential-exists', `row ${holdingId} already holds this secret or id`);
            }
            if (mode === 'stage-duplicate' &&
                (tx.rosterRow(id) || hasStateAccount(tx.state, id)))
                throw refusal('add', id, 'id-exists', `row ${id} already exists`);
            const orphan = matchingInterruptedAdd(rt, tx, input, incoming);
            const rows = tx.rows();
            const fingerprint = fingerprintOf(credential);
            const same = mode === 'rotate' &&
                !orphan &&
                rows.find((row) => row.invalid === undefined && row.fingerprint === fingerprint);
            if (same) {
                tx.assertNotStaged(same.id);
                // Re-adding a secret whose stamp is not proved would rotate it in
                // and keep the identity and quota recorded beside it, making that
                // unproved record look bound. The add is refused instead, and the
                // caller replaces the row, which starts a new credential epoch.
                requireBound('add', same);
                // The same secret is the same credential, so re-adding it rotates
                // that row. An identity or endpoint given with it must match the
                // row's; a different one is refused rather than silently replaced
                // by what the row already holds.
                if (identity !== undefined &&
                    same.identity !== undefined &&
                    !accountIdentityMatches(same.identity, identity, ctx.sameAccount))
                    throw identityMismatch('add', same.id);
                const prepared = planRotationIn(rt, tx, same.id, credential, {
                    ...(incoming !== undefined
                        ? {
                            providerState: mergedProviderState(ctx.providerState, 'add', same.id, same.providerState, incoming),
                        }
                        : {}),
                });
                await tx.completeTorn();
                tx.assertNotStaged(same.id);
                const stored = await persistRotationIn(tx, same.id, prepared);
                return {
                    id: same.id,
                    outcome: 'rotated',
                    credential: stored,
                    credentialEpoch: same.credentialEpoch ?? 1,
                };
            }
            const existing = rows.find((row) => row.id === id);
            if (existing) {
                if (existing.invalid)
                    throw refusal('add', id, 'invalid-row', `row ${id} is invalid`);
                if (existing.credential)
                    throw refusal('add', id, 'id-exists', `row ${id} already holds a credential`);
                // Completing an ordinary credential-less row keeps its epoch,
                // identity and quota; a corrupt row taking a different secret
                // starts a new epoch below. When stamps are required those records
                // belong to no proved credential, so the row must be replaced.
                requireBound('add', existing);
                if (existing.type !== credential.type)
                    throw refusal('add', id, 'type-mismatch', `row ${id} is a ${existing.type} row`);
                const corruptLegacy = tx.rosterRow(id)?.corrupt === true;
                const legacyCredentialChanged = corruptLegacy &&
                    credential.type === 'oauth' &&
                    tx.stateAccount(id)?.refresh !== credential.refresh;
                if (identity !== undefined &&
                    existing.identity !== undefined &&
                    identity !== existing.identity &&
                    !legacyCredentialChanged &&
                    (corruptLegacy ||
                        !accountIdentityMatches(existing.identity, identity, ctx.sameAccount)))
                    throw identityMismatch('add', id);
                // A roster row without a credential (left by another writer, or
                // by an add of an earlier version that stopped between its
                // writes): writing the credential now completes it at epoch 1.
                if (!existing.hasEntry)
                    tx.setEntry(id, {
                        credentialEpoch: 1,
                        needsFirstReading: credential.type === 'oauth',
                    });
                let credentialEpoch = existing.credentialEpoch ?? 1;
                let replacementBinding;
                if (legacyCredentialChanged) {
                    // A corrupt row hides its credential, so compare the incoming
                    // secret with the state copy before overwriting it. A different
                    // secret starts a new epoch as replace does: retaining the old
                    // reading would admit it on another credential's known quota
                    // while its own quota is still unknown. Re-adding the same
                    // secret keeps both the epoch and its reading.
                    const priorEpoch = tx.entry(id)?.credentialEpoch;
                    credentialEpoch =
                        (typeof priorEpoch === 'number' ? priorEpoch : 1) + 1;
                    if (!isCredentialEpoch(credentialEpoch))
                        throw refusal('add', id, 'invalid-row', `row ${id}'s credential epoch cannot advance past ${Number.MAX_SAFE_INTEGER}; remove the row and add the new credential as a new row`);
                    // The supplied identity describes the new secret and may name a
                    // new account. Only an omitted identity inherits the old one;
                    // the epoch change above detaches either choice from old quota.
                    const replacementIdentity = identity ?? existing.identity;
                    replacementBinding = {
                        ...(replacementIdentity !== undefined
                            ? { identity: replacementIdentity }
                            : {}),
                    };
                    bindReplacement(tx, id, credentialEpoch, replacementBinding);
                }
                const prepared = planRotationIn(rt, tx, id, credential, {
                    clearErrors: true,
                    ...(replacementBinding !== undefined
                        ? { binding: replacementBinding }
                        : {}),
                    ...(incoming !== undefined
                        ? { providerState: { kind: 'set', value: incoming } }
                        : {}),
                });
                await tx.completeTorn();
                const stored = await persistRotationIn(tx, id, prepared);
                if (clearLegacyCorruption(tx, id) || !existing.hasEntry)
                    await tx.commitConfig();
                return {
                    id,
                    outcome: 'completed',
                    credential: stored,
                    credentialEpoch,
                };
            }
            // An id the pool held before starts past every epoch it held, so
            // work attributed to the earlier row's credential, from this
            // process or another, never matches the new one.
            const credentialEpoch = nextAddEpochIn(tx.config, id);
            if (!isCredentialEpoch(credentialEpoch))
                throw refusal('add', id, 'id-removed', `id ${id} has held every credential epoch and is not reused; add the credential under another id`);
            const addedIdentity = orphan?.identity ?? identity;
            tx.roster().push(rosterRowFor({
                id,
                credential,
                ...(addedIdentity !== undefined
                    ? { identity: addedIdentity }
                    : {}),
                ...(label !== undefined ? { label } : {}),
                addedAt: ctx.now(),
            }));
            tx.setEntry(id, {
                credentialEpoch,
                needsFirstReading: credential.type === 'oauth',
                ...(input.stage
                    ? { staged: { reservation: input.stage.reservation } }
                    : {}),
            });
            let outcome = 'added';
            if (input.disabled) {
                disableIn(tx, id, input.disabled.reason);
                outcome = 'added-disabled';
            }
            if (!input.disabled &&
                addedIdentity !== undefined &&
                credential.type === 'oauth') {
                // Same account, different credential: kept on disk, disabled.
                const holder = rows.find((row) => row.invalid === undefined &&
                    row.type === 'oauth' &&
                    row.enabled &&
                    row.identity === addedIdentity);
                if (holder) {
                    disableIn(tx, id, DUPLICATE_IDENTITY_REASON);
                    outcome = 'added-disabled';
                }
            }
            if (orphan?.credential) {
                // The state half is already durable and proved. A config-only
                // completion preserves the credential, stamp and provider state
                // byte for byte; a crash leaves either this orphan or a whole row.
                await tx.commitConfig();
                return {
                    id,
                    outcome,
                    credential: orphan.credential,
                    credentialEpoch: orphan.credentialEpoch ?? credentialEpoch,
                };
            }
            // The credential is written first. A crash before the config write
            // then leaves a state entry no roster row names, which no reader
            // loads and `remove` drops; written the other way round, the new
            // roster row could load beside a credential left under its id by an
            // interrupted removal. Nothing of such a leftover entry is kept.
            tx.dropStateAccount(id);
            const prepared = planRotationIn(rt, tx, id, credential, {
                ...(input.stage && input.disabled
                    ? {
                        staged: {
                            reservation: input.stage.reservation,
                            disabledReason: input.disabled.reason,
                            ...(label !== undefined ? { label } : {}),
                            ...(incoming !== undefined
                                ? { providerState: canonicalDigest(incoming) }
                                : {}),
                        },
                    }
                    : {}),
                ...(incoming !== undefined
                    ? { providerState: { kind: 'set', value: incoming } }
                    : {}),
            });
            if (mode === 'rotate')
                await tx.completeTorn();
            const stored = await persistRotationIn(tx, id, prepared);
            await tx.commitConfig();
            return { id, outcome, credential: stored, credentialEpoch };
        }, { completeTorn: false });
    });
    // Even a pull that skips its disabled row can repair other interrupted rows.
    // A disabled or staged add must leave those other rows untouched.
    if (!preparing &&
        credential.type === 'oauth' &&
        (result.outcome === 'added' || result.outcome === 'completed'))
        rt.firePull(result.id, 'add');
    return result;
}
export async function replaceRow(rt, id, credential, input = {}, options = {}) {
    assertNotInsideHook('replace');
    const { ctx } = rt;
    const result = await runOperation(ctx, 'replace', id, options.onFailure, async (locks, progress) => {
        checkInput('replace', id, credential);
        checkStrictIdentity(rt, 'replace', id, input.identity);
        validateAttribution('replace', id, options.attribution);
        const expected = options.attribution?.expect;
        if (expected !== undefined &&
            (!isRecord(expected) || expected.credential !== 'absent'))
            throw refusal('replace', id, 'invalid-input', "the attribution's credential expectation must be 'absent'");
        const incoming = input.providerState === undefined
            ? undefined
            : acceptProviderState(ctx.providerState, 'replace', id, input.providerState);
        const { row: seen } = await readRow(rt, 'replace', id);
        await locks.acquire(rowLockSpec(rt, seen));
        if (credential.type === 'oauth')
            await locks.acquire(options.providerLock ?? rt.providerLock);
        for (const extra of options.extraLocks ?? [])
            await locks.acquire(extra);
        return withTransaction(ctx, locks, progress, { operation: 'replace', rowId: id }, async (tx) => {
            if (options.attribution !== undefined) {
                // A replace interrupted between its two file writes is read as
                // already done: tx.row shows its new epoch and identity. Compare
                // the fence with that row before finishing the interrupted write
                // on disk, so a stale caller does not even complete a replacement
                // it was never issued for.
                assertRowAttribution('replace', id, tx.row(id), options.attribution, expected);
                await tx.completeTorn();
            }
            const row = requireUsableRow('replace', id, tx.row(id), credential);
            if (rowLockKey(row) !== rowLockKey(seen))
                throw keyChanged('replace', id);
            const priorEpoch = tx.entry(id)?.credentialEpoch;
            const credentialEpoch = (typeof priorEpoch === 'number' ? priorEpoch : 1) + 1;
            // An epoch past the safe integer range could equal the one before
            // it, so readers could not tell the new credential from the old.
            // Refused before anything is written; the row keeps its credential.
            if (!isCredentialEpoch(credentialEpoch))
                throw refusal('replace', id, 'invalid-row', `row ${id}'s credential epoch cannot advance past ${Number.MAX_SAFE_INTEGER}; remove the row and add the new credential as a new row`);
            // Decided before anything is written: a hook that throws or
            // returns a value the codec rejects leaves the row as it was.
            const providerState = replacementProviderState(ctx.providerState, row, credentialEpoch, input.identity, incoming);
            const binding = {
                ...(input.identity !== undefined
                    ? { identity: input.identity }
                    : {}),
                ...(credential.type === 'api'
                    ? {
                        baseURL: credential.baseURL.trim(),
                        authHeader: credential.authHeader ?? 'authorization-bearer',
                    }
                    : {}),
            };
            bindReplacement(tx, id, credentialEpoch, binding);
            if (input.identity !== undefined)
                disableIdentityDuplicates(tx, input.identity);
            // The new credential goes first, stamped with the new epoch and the
            // binding. A crash before the config write leaves the stamp ahead
            // of the config: every reader shows the row torn (completed, never
            // a candidate) and the next store write completes the config from
            // the stamp, so no reader pairs either credential with the other
            // account's identity or endpoint.
            const stored = await rotateIn(rt, tx, id, credential, {
                clearErrors: true,
                binding,
                providerState,
            });
            clearLegacyCorruption(tx, id);
            await tx.commitConfig();
            return { id, credential: stored, credentialEpoch };
        }, { completeTorn: options.attribution === undefined });
    });
    if (credential.type === 'oauth')
        rt.firePull(id, 'replace');
    return result;
}
export async function rotateRow(rt, id, credential, input = {}, options = {}) {
    assertNotInsideHook('rotate');
    const { ctx } = rt;
    return runOperation(ctx, 'rotate', id, options.onFailure, async (locks, progress) => {
        checkInput('rotate', id, credential);
        checkStrictIdentity(rt, 'rotate', id, input.identity);
        validateAttribution('rotate', id, options.attribution);
        const incoming = input.providerState === undefined
            ? undefined
            : acceptProviderState(ctx.providerState, 'rotate', id, input.providerState);
        const { row: seen } = await readRow(rt, 'rotate', id);
        await locks.acquire(rowLockSpec(rt, seen));
        if (input.identity !== undefined && credential.type === 'oauth')
            await locks.acquire(options.providerLock ?? rt.providerLock);
        for (const extra of options.extraLocks ?? [])
            await locks.acquire(extra);
        return withTransaction(ctx, locks, progress, { operation: 'rotate', rowId: id }, async (tx) => {
            if (options.attribution !== undefined) {
                assertRowAttribution('rotate', id, tx.row(id), options.attribution);
                await tx.completeTorn();
            }
            const row = requireUsableRow('rotate', id, tx.row(id), credential);
            if (rowLockKey(row) !== rowLockKey(seen))
                throw keyChanged('rotate', id);
            // A rotation keeps the row's epoch, identity and quota, so it must
            // never be what stamps an unproved row as bound.
            requireBound('rotate', row);
            // A rotation stays with one account: it may record the first
            // identity the row learns, but a credential of another known
            // account is a replacement (new epoch, quota and errors dropped).
            if (input.identity !== undefined &&
                row.identity !== undefined &&
                !accountIdentityMatches(row.identity, input.identity, ctx.sameAccount))
                throw identityMismatch('rotate', id);
            const learnt = input.identity !== undefined && row.identity === undefined
                ? input.identity
                : undefined;
            const stored = await rotateIn(rt, tx, id, credential, {
                identity: learnt,
                ...(incoming !== undefined
                    ? {
                        providerState: mergedProviderState(ctx.providerState, 'rotate', id, row.providerState, incoming),
                    }
                    : {}),
            });
            let configChanged = false;
            if (!row.hasEntry) {
                tx.setEntry(id, {
                    credentialEpoch: 1,
                    needsFirstReading: row.type === 'oauth',
                });
                configChanged = true;
            }
            if (learnt !== undefined) {
                recordIdentityIn(tx, id, learnt);
                configChanged = true;
            }
            if (configChanged)
                await tx.commitConfig();
            return { id, credential: stored };
        }, { completeTorn: options.attribution === undefined });
    });
}
/**
 * `disable` and `enable` in one place. Takes the row lock, then the extra
 * locks, then the store locks, as every row write does, so it waits for a
 * refresh of the row instead of landing during its provider call.
 *
 * With a provider-state mutator that changes the value, the transition is
 * written as a replace is: the state file first, carrying the value and, in
 * the stamp, the transition itself; then the config, flipping the row and
 * recording the transition's mark (see `torn.ts`). A stop between the two
 * leaves a row every reader shows transitioned beside its new value. When
 * the config already says what the transition would write (an `enable` of
 * an enabled row), the value alone is written, in one state write.
 */
async function transitionRow(rt, operation, id, flag, options) {
    assertNotInsideHook(operation);
    const { ctx } = rt;
    const codec = ctx.providerState;
    const fence = options.attribution;
    const mutator = options.providerState;
    return runOperation(ctx, operation, id, options.onFailure, async (locks, progress) => {
        validateAttribution(operation, id, fence);
        if (mutator !== undefined) {
            if (typeof mutator !== 'function')
                throw refusal(operation, id, 'invalid-input', 'the provider-state mutator must be a function');
            // A provider-state value belongs to one credential, so a change to
            // it must say which credential it was decided for.
            if (fence === undefined)
                throw refusal(operation, id, 'invalid-input', 'a provider-state change needs the attribution of the credential it is for');
            if (!codec)
                throw refusal(operation, id, 'invalid-input', 'the store was opened without a provider-state codec');
        }
        const { row: seen } = await readRow(rt, operation, id);
        await locks.acquire(rowLockSpec(rt, seen));
        for (const extra of options.extraLocks ?? [])
            await locks.acquire(extra);
        return withTransaction(ctx, locks, progress, { operation, rowId: id }, async (tx) => {
            assertCredentialGeneration(operation, id, tx.row(id), options.expectedCredentialEpoch);
            await protectIn(tx, id, options.protect);
            tx.assertNotStaged(id);
            const loaded = tx.row(id);
            const row = flag.enabled
                ? requireUsableRow('enable', id, loaded)
                : loaded;
            if (!row || !tx.rosterRow(id))
                throw unknownRow(operation, id);
            if (rowLockKey(row) !== rowLockKey(seen))
                throw keyChanged(operation, id);
            if (fence !== undefined) {
                assertRowAttribution(operation, id, row, fence);
            }
            if (flag.enabled &&
                row.disabledReason?.startsWith(IDENTITY_CONTRADICTED_REASON_PREFIX))
                throw refusal('enable', id, 'identity-contradicted', `row ${id} needs an identity-validated credential replacement before it can be enabled`);
            // An enable of a row that is already enabled has nothing to write
            // to the config; a disable always rewrites it, as it always has.
            const writesConfig = !flag.enabled || !row.enabled || row.disabledReason !== undefined;
            if (flag.enabled && writesConfig && row.type === 'oauth') {
                const holder = row.identity === undefined
                    ? undefined
                    : tx
                        .rows()
                        .find((other) => other.id !== id &&
                        other.invalid === undefined &&
                        other.type === 'oauth' &&
                        other.enabled &&
                        other.identity === row.identity);
                if (holder)
                    throw refusal('enable', id, 'duplicate-identity', `row ${holder.id} is enabled with the same identity as row ${id}`);
            }
            if (mutator === undefined || codec === undefined) {
                await tx.completeTorn();
                if (!writesConfig)
                    return { id };
                if (flag.enabled)
                    enableIn(tx, id);
                else
                    disableIn(tx, id, flag.reason);
                await tx.commitConfig();
                return { id };
            }
            if (!row.credential)
                throw refusal(operation, id, 'no-credential', `row ${id} holds no credential`);
            // A strict store refuses here, but not for an attribution alone:
            // disabling or enabling a row whose credential the store cannot
            // prove is harmless (an unbound row is never a candidate), while
            // writing a provider state would vouch for that credential.
            requireBound(operation, row);
            const plan = await planProviderStateIn(tx, codec, operation, row, mutator, true);
            if (plan.kind === 'declined')
                return { id, declined: true };
            await tx.completeTorn();
            const result = {
                id,
                providerStateOutcome: plan.kind === 'unchanged'
                    ? 'unchanged'
                    : plan.value === undefined
                        ? 'cleared'
                        : 'updated',
                ...(plan.value !== undefined ? { providerState: plan.value } : {}),
            };
            if (plan.kind === 'unchanged') {
                if (writesConfig) {
                    if (flag.enabled)
                        enableIn(tx, id);
                    else
                        disableIn(tx, id, flag.reason);
                    await tx.commitConfig();
                }
                return result;
            }
            if (!writesConfig) {
                tx.setStateAccount(id, plan.account);
                await tx.commitState();
                return result;
            }
            const transition = flag.enabled
                ? { mark: randomUUID(), enabled: true }
                : { mark: randomUUID(), enabled: false, reason: flag.reason };
            const stamp = plan.account[CREDENTIAL_STAMP_KEY];
            tx.setStateAccount(id, {
                ...plan.account,
                [CREDENTIAL_STAMP_KEY]: {
                    ...stamp,
                    [TRANSITION_STAMP_KEY]: transition,
                },
            });
            await tx.commitState();
            applyTransition(tx, id, transition);
            await tx.commitConfig();
            return result;
        }, { completeTorn: false });
    });
}
/**
 * Marks a row disabled with a reason. See `RowTransitionOptions` for the
 * attributed form, which may change the provider state with it.
 */
export function disableRow(rt, id, reason, options = {}) {
    return transitionRow(rt, 'disable', id, { enabled: false, reason }, options);
}
/**
 * Clears a row's `enabled: false` and its `disabledReason` in one config
 * write. An identity-contradicted row refuses with `identity-contradicted`
 * until the caller validates a replacement's identity and supplies it to replace.
 * An OAuth row whose recorded identity another enabled OAuth row holds
 * stays disabled and the call refuses (`duplicate-identity`): the same rule
 * that makes `add` store such a row disabled. Enabling a row that is already
 * enabled writes nothing. See `RowTransitionOptions` for the attributed
 * form, which may change the provider state with it.
 */
export function enableRow(rt, id, options = {}) {
    return transitionRow(rt, 'enable', id, { enabled: true }, options);
}
/**
 * Deletes a row: its roster row and per-row entry (quota, epoch; the identity
 * lives in the roster row) in one config write, then its credential and
 * runtime fields in one state write. The config goes first, so a crash
 * between the two leaves a row every reader already sees as removed, with
 * only an orphaned state entry that no reader loads; calling `remove` again
 * drops that entry (`completed`). As with every id the store drops, the id is
 * not reused by `add` in this process, and the config write records the
 * row's credential epoch, so an `add` of the id in any other process starts
 * past it (see `nextAddEpochIn`).
 */
export async function removeRow(rt, id, options = {}) {
    assertNotInsideHook('remove');
    const { ctx } = rt;
    return runOperation(ctx, 'remove', id, options.onFailure, async (locks, progress) => {
        // Only a non-string or empty id is refused: a roster row whose id the
        // older readers would trim is invalid, and removing it is a repair.
        if (typeof id !== 'string' || id.length === 0)
            throw refusal('remove', id, 'invalid-input', 'id must be non-empty');
        const fence = options.attribution;
        validateAttribution('remove', id, fence);
        if (options.staged !== undefined &&
            (!isRecord(options.staged) ||
                typeof options.staged.reservation !== 'string' ||
                !options.staged.reservation))
            throw refusal('remove', id, 'invalid-input', 'a staged removal needs a reservation');
        const result = await readPool(ctx);
        if (result.status !== 'ready')
            throw notReadyError(result, 'remove', id);
        const seen = result.rows.find((row) => row.id === id);
        if (!seen && !hasStateAccount(result.state, id))
            throw unknownRow('remove', id);
        const seenKey = rowLockKey(seen ?? { id });
        await locks.acquire(rowLockSpec(rt, seen ?? { id }));
        for (const extra of options.extraLocks ?? [])
            await locks.acquire(extra);
        return withTransaction(ctx, locks, progress, { operation: 'remove', rowId: id }, async (tx) => {
            const row = tx.row(id);
            assertCredentialGeneration('remove', id, row, options.expectedCredentialEpoch);
            const reservation = tx.reservation(id);
            if (reservation !== undefined) {
                if (!isRecord(reservation) ||
                    !options.staged ||
                    reservation.reservation !== options.staged.reservation)
                    throw refusal('remove', id, 'row-staged', `row ${id} is reserved for roster publication`);
            }
            else if (options.staged)
                throw refusal('remove', id, 'attribution', `row ${id} is no longer reserved`);
            const orphan = hasStateAccount(tx.state, id);
            if (!row && !orphan)
                throw unknownRow('remove', id);
            if (rowLockKey(row ?? { id }) !== seenKey)
                throw keyChanged('remove', id);
            if (fence !== undefined) {
                if (row)
                    assertBoundRowAttribution(id, row, fence);
                else
                    assertOrphanAttribution(rt, tx, id, fence);
            }
            const protect = options.protect;
            if (protect) {
                const view = {
                    row,
                    config: tx.snapshot.config,
                    state: tx.snapshot.state,
                };
                const reason = await runInsideHook('remove', () => protect(id, view));
                if (reason !== undefined)
                    throw refusal('remove', id, 'row-protected', reason);
            }
            if (row) {
                if (fence === undefined)
                    await tx.completeTorn();
                tx.dropRosterRows(id);
                await tx.commitConfig();
            }
            if (orphan) {
                tx.dropStateAccount(id);
                await tx.commitState();
            }
            return { id, outcome: row ? 'removed' : 'completed' };
        }, 
        // An attributed removal is refused, when it is, with nothing written:
        // completing another row's interrupted write first would be a write.
        { completeTorn: false });
    });
}
/** An attributed removal of a roster row: bound, not torn, same epoch and identity. */
export function assertBoundRowAttribution(id, row, fence, operation = 'remove') {
    assertRowAttribution(operation, id, row, fence);
    // A torn row is between the two writes of another operation; which
    // credential it holds is not settled, so no attribution can match it.
    if (row.torn)
        throw refusal(operation, id, 'attribution', `row ${id} is between the writes of another operation; retry once it completes`, true);
    if (row.stamp !== 'bound')
        throw refusal(operation, id, 'unbound-credential', `row ${id}'s credential is not bound to its stamp, so the removal cannot be attributed to it`);
}
/**
 * An attributed removal of an orphan. The orphan is loaded the way an
 * interrupted add's replay loads it (`matchingInterruptedAdd`): its stamp
 * supplies the identity and endpoint the missing roster row would have held,
 * and the credential beside it must be the one that stamp names (status
 * `bound`). Only then does the stamp's epoch and identity mean anything.
 */
function assertOrphanAttribution(rt, tx, id, fence) {
    const unbound = () => refusal('remove', id, 'unbound-credential', `orphan ${id} has no credential stamp this store can bind, so the removal cannot be attributed to it`);
    const account = tx.stateAccount(id);
    const stamp = parseStamp(account?.[CREDENTIAL_STAMP_KEY]);
    // A replace's stamp only ever sits beside a roster row; one left without
    // a row is not a state this store writes.
    if (!account ||
        !stamp?.binding ||
        stamp.dispatch === undefined ||
        stamp.replace)
        throw unbound();
    let descriptor;
    if (typeof account.apiKey === 'string') {
        if (stamp.binding.baseURL === undefined ||
            stamp.binding.authHeader === undefined)
            throw unbound();
        descriptor = {
            type: 'api',
            apiKey: account.apiKey,
            baseURL: stamp.binding.baseURL,
            authHeader: stamp.binding.authHeader,
        };
    }
    else if (typeof account.refresh === 'string') {
        descriptor = { type: 'oauth', refresh: account.refresh };
    }
    else
        throw unbound();
    const [orphan] = buildRawRows({
        accounts: [
            rosterRowFor({
                id,
                credential: descriptor,
                identity: stamp.binding.identity,
                addedAt: 0,
            }),
        ],
        [POOL_KEY]: {
            rows: { [id]: { credentialEpoch: stamp.credentialEpoch } },
        },
    }, tx.state, rt.ctx.codec, rt.ctx.providerState);
    if (!orphan?.credential || orphan.invalid || orphan.stamp !== 'bound')
        throw unbound();
    if (stamp.credentialEpoch !== fence.credentialEpoch ||
        stamp.binding.identity !== fence.identity)
        throw refusal('remove', id, 'attribution', `orphan ${id} was written for a credential or account other than the one this removal was decided for`, true);
}
function hasStateAccount(state, id) {
    const accounts = state.accounts;
    return isRecord(accounts) && Object.hasOwn(accounts, id);
}
/** The id a roster row carries, or undefined for a row that names none. */
function rosterIdOf(raw) {
    return isRecord(raw) && typeof raw.id === 'string' ? raw.id : undefined;
}
/**
 * Why `ids` is not an order of this roster: it must name every distinct
 * roster id exactly once and nothing else.
 */
function orderProblem(roster, ids) {
    if (!Array.isArray(ids))
        return 'ids must be an array of roster ids';
    const rosterIds = new Set();
    for (const raw of roster) {
        const id = rosterIdOf(raw);
        if (id !== undefined)
            rosterIds.add(id);
    }
    const given = new Set();
    for (const id of ids) {
        if (typeof id !== 'string')
            return 'ids must be an array of roster ids';
        if (given.has(id))
            return `id ${id} appears more than once`;
        if (!rosterIds.has(id))
            return `id ${id} is not in the roster`;
        given.add(id);
    }
    const missing = [...rosterIds].filter((id) => !given.has(id));
    if (missing.length > 0)
        return `the order leaves out roster id(s) ${missing.join(', ')}`;
    return undefined;
}
/**
 * The roster in the new order. Every roster row is kept as the same object,
 * so its serialized bytes are unchanged. Rows that carry an id fill the
 * positions such rows held before, in the order of `ids`; a second row with
 * an already-seen id (invalid, but preserved) travels right after the first.
 * A row that names no id cannot be ordered by id, so it keeps its position.
 */
function reorderedRoster(roster, ids) {
    const byId = new Map();
    for (const raw of roster) {
        const id = rosterIdOf(raw);
        if (id === undefined)
            continue;
        const group = byId.get(id);
        if (group)
            group.push(raw);
        else
            byId.set(id, [raw]);
    }
    const sequence = ids.flatMap((id) => byId.get(id) ?? []);
    let next = 0;
    return roster.map((raw) => rosterIdOf(raw) === undefined ? raw : sequence[next++]);
}
/**
 * Sets the roster order in one config write. `ids` must name every roster id
 * exactly once; anything else refuses (`invalid-order`) before writing. The
 * roster rows, the per-row entries and the state file are left as they are:
 * only the order of the legacy `accounts` array changes, which older readers
 * load as is. It takes the extra locks, then the store locks, and no row or
 * provider-wide lock, since no row's credential, identity or quota changes.
 * An order equal to the current one writes nothing.
 */
export async function reorderRows(rt, ids, options = {}) {
    assertNotInsideHook('reorder');
    const { ctx } = rt;
    const onFailure = options.onFailure;
    return runOperation(ctx, 'reorder', undefined, onFailure && ((_rowId, error) => onFailure(error)), async (locks, progress) => {
        for (const extra of options.extraLocks ?? [])
            await locks.acquire(extra);
        return withTransaction(ctx, locks, progress, { operation: 'reorder', rowId: undefined }, async (tx) => {
            const expected = options.expectedRows;
            if (expected) {
                const rows = tx.rows();
                if (rows.length !== expected.length ||
                    expected.some(({ id, credentialEpoch }, index) => {
                        const row = rows[index];
                        return (row?.id !== id ||
                            (row.credentialEpoch ?? null) !== credentialEpoch);
                    }))
                    throw new PoolOperationError({
                        operation: 'reorder',
                        phase: 'before-first-write',
                        retryable: false,
                        kind: 'attribution',
                        message: 'The roster changed before it could be reordered.',
                    });
            }
            const roster = tx.roster();
            const problem = orderProblem(roster, ids);
            if (problem)
                throw new PoolOperationError({
                    operation: 'reorder',
                    phase: 'before-first-write',
                    retryable: false,
                    kind: 'invalid-order',
                    message: problem,
                });
            const order = [...ids];
            const next = reorderedRoster(roster, order);
            if (next.every((raw, index) => raw === roster[index]))
                return { ids: order, outcome: 'unchanged' };
            tx.config.accounts = next;
            await tx.commitConfig();
            return { ids: order, outcome: 'reordered' };
        }, 
        // A reorder keeps every roster row and entry byte for byte, so it
        // leaves a torn row for a write on that row to complete.
        { completeTorn: false });
    });
}
/**
 * Records the wire identity an identity lookup found for a row's credential.
 * `attribution` is the credential epoch the lookup was issued for (a row
 * without an entry is at epoch 1): a lookup that completes after the row was
 * replaced is refused (`attribution`), as a quota reading would be, so the
 * first credential's account is never recorded on the second credential. A
 * row already recorded for another account refuses (`identity-mismatch`):
 * that is a replacement, not something learnt about the same credential.
 */
export async function recordRowIdentity(rt, id, identity, attribution, options = {}) {
    assertNotInsideHook('recordIdentity');
    return runOperation(rt.ctx, 'recordIdentity', id, options.onFailure, async (locks, progress) => {
        if (typeof identity !== 'string' || identity.length === 0)
            throw refusal('recordIdentity', id, 'invalid-input', 'identity must be non-empty');
        const captured = isRecord(attribution)
            ? attribution.credentialEpoch
            : undefined;
        if (!isCredentialEpoch(captured))
            throw refusal('recordIdentity', id, 'invalid-input', 'the credential epoch the identity lookup was issued for is required');
        const { row: seen } = await readRow(rt, 'recordIdentity', id);
        await locks.acquire(rowLockSpec(rt, seen));
        await locks.acquire(options.providerLock ?? rt.providerLock);
        for (const extra of options.extraLocks ?? [])
            await locks.acquire(extra);
        return withTransaction(rt.ctx, locks, progress, { operation: 'recordIdentity', rowId: id }, async (tx) => {
            const row = requireUsableRow('recordIdentity', id, tx.row(id));
            if (rowLockKey(row) !== rowLockKey(seen))
                throw keyChanged('recordIdentity', id);
            requireBound('recordIdentity', row);
            if ((row.credentialEpoch ?? 1) !== captured)
                throw refusal('recordIdentity', id, 'attribution', `the identity for ${id} was looked up for a credential the row no longer holds`, true);
            if (row.identity !== undefined && row.identity !== identity) {
                if (!accountIdentityMatches(row.identity, identity, rt.ctx.sameAccount))
                    throw identityMismatch('recordIdentity', id);
                return { id, disabled: [] };
            }
            // The stamp names the identity first; a crash before the config
            // write leaves a row every reader completes forward.
            if (row.identity === undefined)
                await stampIdentityIn(tx, row, identity);
            const disabled = recordIdentityIn(tx, id, identity);
            await tx.commitConfig();
            return { id, disabled };
        });
    });
}
export async function restampRowIdentity(rt, id, change, attribution, options = {}) {
    const operation = 'restampIdentity';
    assertNotInsideHook(operation);
    const { ctx } = rt;
    return runOperation(ctx, operation, id, options.onFailure, async (locks, progress) => {
        const from = isRecord(change) ? change.from : undefined;
        const to = isRecord(change) ? change.to : undefined;
        if (typeof from !== 'string' || !from || typeof to !== 'string' || !to)
            throw refusal(operation, id, 'invalid-input', 'from and to must be non-empty identities');
        const captured = isRecord(attribution)
            ? attribution.credentialEpoch
            : undefined;
        if (!isCredentialEpoch(captured))
            throw refusal(operation, id, 'invalid-input', 'the credential epoch being restamped is required');
        const { row: seen } = await readRow(rt, operation, id);
        await locks.acquire(rowLockSpec(rt, seen));
        await locks.acquire(options.providerLock ?? rt.providerLock);
        for (const extra of options.extraLocks ?? [])
            await locks.acquire(extra);
        return withTransaction(ctx, locks, progress, { operation, rowId: id }, async (tx) => {
            const row = requireUsableRow(operation, id, tx.row(id));
            if ((row.credentialEpoch ?? 1) !== captured || row.identity !== from)
                throw refusal(operation, id, 'attribution', `row ${id} no longer records the credential epoch and identity being restamped`, true);
            if (rowLockKey(row) !== rowLockKey(seen))
                throw keyChanged(operation, id);
            requireBound(operation, row);
            if (from === to || !accountIdentityMatches(from, to, ctx.sameAccount))
                throw refusal(operation, id, 'identity-mismatch', `restamping ${id} requires distinct identities of the same account`);
            // Even recovery writes must wait until the restamp passes its fences.
            await tx.completeTorn();
            await stampIdentityIn(tx, row, to, from);
            const disabled = recordIdentityIn(tx, id, to);
            await tx.commitConfig();
            return { id, disabled };
        }, { completeTorn: false });
    });
}
