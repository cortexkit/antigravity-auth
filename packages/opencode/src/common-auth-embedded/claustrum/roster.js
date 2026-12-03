import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { writeJsonAtomicTracked } from '../fs/atomic-write.js';
import { FileReadCache, LOCAL_FILE_RECHECK_MS } from '../fs/file-read-cache.js';
import { acquireRefreshFileLock, LockContentionError, LockOwnershipError, lockPathFor, PrivateFileError, withLock, } from '../fs/index.js';
import { readPrivateText, windowsPrivateFiles } from '../fs/private-files.js';
import { decodeQuotaMap, isQuotaObservation, mergeQuotaObservation, } from '../quota/index.js';
import { ClaustrumConsumerError } from './errors.js';
import { acceptAccount, declineAccount, isDeclined, } from './interlock.js';
import { enqueueVaultQuota, hasPendingVaultQuota, pendingVaultQuota, } from './quota-writer.js';
export { drainVaultQuota } from './quota-writer.js';
/** Declines and account order of `roster`, and nothing else of it. */
export function vaultRosterSeed(roster) {
    return {
        declined: roster.declined.map((entry) => ({ ...entry })),
        order: roster.rows.flatMap((row) => memberIds(row).map((credentialId) => ({
            credentialId,
            ...(row.accountIdentity !== undefined && {
                accountIdentity: row.accountIdentity,
            }),
        }))),
    };
}
/** Where a projected row falls in the seed's order; unknown rows go last. */
function seedIndex(seed, row) {
    const ids = memberIds(row);
    const byAccount = row.accountIdentity === undefined
        ? -1
        : seed.order.findIndex((entry) => entry.accountIdentity === row.accountIdentity);
    const index = byAccount >= 0
        ? byAccount
        : seed.order.findIndex((entry) => ids.includes(entry.credentialId));
    return index >= 0 ? index : Infinity;
}
export const DEFAULT_ROUTE_PREFIX = 'vault:';
function hash(value) {
    return createHash('sha256').update(value).digest('hex');
}
function defaultLabel(credential) {
    // `oauth:<provider>:<label>` is the vault's conventional spelling; use the
    // trailing label when present and fall back to the account's email.
    const parts = credential.credentialId.split(':');
    const label = parts.length >= 3 ? parts.slice(2).join(':').trim() : undefined;
    return label || credential.email || credential.credentialId;
}
function groupKey(member) {
    return member.identity !== undefined
        ? `identity:${member.identity}`
        : `credential:${member.credential.credentialId}`;
}
function memberIds(row) {
    return [row.credentialId, ...(row.aliases ?? [])];
}
/**
 * Project the vault's list onto the previous roster. Pure: callers serialize
 * discovery and commit. Route ids, quota and the time an account was added
 * survive for the same account; a credential that now logs into a different
 * known account gets a new route id and no inherited quota.
 *
 * A record listed without an identity keeps the last account it was known to
 * log into (the row is marked `unclaimed`). Dropping that binding would let a
 * later different account look like an identity learned for the first time
 * and inherit the first account's route and quota.
 *
 * A reply with unusable records is incomplete: a previous member it does not
 * account for (its record was rejected, or a rejected record has no usable id
 * and could be any of them) is kept, as an alias of its live account or as a
 * `stale` row. A missing account is removed only when none of its members
 * could be one of the rejected records.
 */
export function projectVaultRoster(previous, inventory, options = {}) {
    const now = options.now ?? Date.now();
    const prefix = options.routePrefix ?? DEFAULT_ROUTE_PREFIX;
    const reserved = options.reservedRouteIds ?? new Set();
    const previousRows = previous?.rows ?? [];
    const seed = previous ? undefined : options.seed;
    // Declines follow the account and outlive its records, so none is pruned.
    const declined = [...(previous?.declined ?? seed?.declined ?? [])];
    const undecodableIds = inventory.undecodableCredentialIds ?? [];
    const complete = inventory.skipped.length === 0 && undecodableIds.length === 0;
    const listed = new Set(inventory.credentials.map((credential) => credential.credentialId));
    const rejectedIds = new Set([
        ...undecodableIds,
        ...inventory.skipped.flatMap((record) => record.credentialId === undefined ? [] : [record.credentialId]),
    ]);
    const unrecoverable = inventory.skipped.some((record) => record.credentialId === undefined);
    const unaccounted = (id) => !listed.has(id) && (rejectedIds.has(id) || unrecoverable);
    const lastKnown = new Map();
    for (const row of previousRows) {
        if (row.accountIdentity === undefined)
            continue;
        for (const id of memberIds(row))
            if (!lastKnown.has(id))
                lastKnown.set(id, row.accountIdentity);
    }
    const groups = new Map();
    for (const credential of inventory.credentials) {
        const member = credential.accountIdentity !== undefined
            ? { credential, identity: credential.accountIdentity, claimed: true }
            : {
                credential,
                identity: lastKnown.get(credential.credentialId),
                claimed: false,
            };
        const key = groupKey(member);
        const group = groups.get(key) ?? [];
        group.push(member);
        groups.set(key, group);
    }
    const used = new Set();
    const taken = new Set(reserved);
    const projected = [];
    const byId = (left, right) => left.credential.credentialId.localeCompare(right.credential.credentialId);
    const sortedGroups = [...groups.values()]
        .map((group) => group.toSorted(byId))
        .sort((left, right) => (left[0] && right[0] ? byId(left[0], right[0]) : 0));
    for (const ordered of sortedGroups) {
        const identity = ordered[0]?.identity;
        const active = ordered.filter((entry) => entry.credential.state === 'active');
        const usable = active.length ? active : ordered;
        // A record that claims the account itself is preferred over one that is
        // only remembered as belonging to it.
        const claimed = usable.filter((entry) => entry.claimed);
        const choices = claimed.length ? claimed : usable;
        const members = new Set(ordered.map((entry) => entry.credential.credentialId));
        const available = (row) => !used.has(row);
        const hasMember = (row) => memberIds(row).some((id) => members.has(id));
        // If a record learns an already known account, keep that account's route,
        // position and quota rather than inheriting them from the anonymous row.
        const exact = (row) => available(row) && row.accountIdentity === identity;
        const existing = (identity === undefined
            ? undefined
            : (previousRows.find((row) => exact(row) && hasMember(row)) ??
                previousRows.find(exact))) ??
            previousRows.find((row) => available(row) && row.accountIdentity === undefined && hasMember(row));
        const chosen = choices.find((entry) => entry.credential.credentialId === existing?.credentialId) ?? choices[0];
        if (!chosen)
            continue;
        const representative = chosen.credential;
        if (existing)
            used.add(existing);
        let routeId = existing?.routeId;
        if (!routeId || reserved.has(routeId)) {
            const base = `${prefix}${representative.credentialId}${identity === undefined ? '' : `~${hash(identity).slice(0, 10)}`}`;
            routeId = base;
            for (let suffix = 2; taken.has(routeId); suffix++)
                routeId = `${base}~${suffix}`;
        }
        taken.add(routeId);
        const retained = existing ? memberIds(existing).filter(unaccounted) : [];
        const aliases = [
            ...new Set([
                ...ordered.map((entry) => entry.credential.credentialId),
                ...retained,
            ]),
        ]
            .filter((id) => id !== representative.credentialId)
            .sort((left, right) => left.localeCompare(right));
        const mapped = options.mapAccount?.(representative) ?? {};
        projected.push({
            previousIndex: existing ? previousRows.indexOf(existing) : Infinity,
            row: {
                routeId,
                credentialId: representative.credentialId,
                credentialType: representative.credentialType,
                ...(identity !== undefined && { accountIdentity: identity }),
                ...(aliases.length && { aliases }),
                state: representative.state,
                label: mapped.label?.trim() || defaultLabel(representative),
                ...(representative.email !== undefined && {
                    email: representative.email,
                }),
                ...(representative.orgName !== undefined && {
                    orgName: representative.orgName,
                }),
                enabled: ![representative.credentialId, ...aliases].some((id) => isDeclined(declined, id, identity)),
                addedAt: existing?.addedAt ?? now,
                ...(existing?.quota !== undefined && { quota: existing.quota }),
                ...(!chosen.claimed && identity !== undefined && { unclaimed: true }),
            },
        });
        // With no previous roster every row is new; a seed from another key
        // sorts them by that key's order instead of by credential id.
        const pushed = projected.at(-1);
        if (seed && pushed)
            pushed.previousIndex = seedIndex(seed, pushed.row);
    }
    // An account the reply does not account for keeps its last good projection:
    // a rejected record must not read as the account having been removed. A
    // credential this reply lists belongs to the live row it was projected into,
    // so it is taken out of the stale row: otherwise one credential could be
    // authorized, and its readings recorded, under two account bindings. A
    // stale row left with no member is dropped.
    previousRows.forEach((row, previousIndex) => {
        if (used.has(row) || !memberIds(row).some(unaccounted))
            return;
        if (taken.has(row.routeId))
            return;
        const [credentialId, ...aliases] = memberIds(row).filter((id) => !listed.has(id));
        if (credentialId === undefined)
            return;
        taken.add(row.routeId);
        const { aliases: _previousAliases, ...rest } = row;
        projected.push({
            previousIndex,
            row: {
                ...rest,
                credentialId,
                ...(aliases.length && { aliases }),
                stale: true,
            },
        });
    });
    projected.sort((left, right) => left.previousIndex === right.previousIndex
        ? left.row.credentialId.localeCompare(right.row.credentialId)
        : left.previousIndex - right.previousIndex);
    return {
        version: 1,
        view: inventory.view,
        ...(previous?.limits !== undefined && { limits: previous.limits }),
        complete,
        ...(inventory.skipped.length > 0 && {
            rejected: inventory.skipped.map((record) => ({
                ...(record.credentialId !== undefined && {
                    credentialId: record.credentialId,
                }),
                reason: record.reason,
            })),
        }),
        rows: projected.map((entry) => entry.row),
        declined,
    };
}
/**
 * The rows `/routing` selects among. Only enabled, active accounts route;
 * a declined or cold vault account stays listed for the menu but never
 * reaches admission.
 */
export function vaultRoutingRows(roster) {
    return (roster?.rows ?? [])
        .filter((row) => row.enabled && row.state === 'active')
        .map((row) => ({
        id: row.routeId,
        kind: row.credentialType === 'oauth' ? 'oauth' : 'api-key',
        ...(row.quota !== undefined && { quota: row.quota }),
    }));
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function optionalString(value) {
    return value === undefined || typeof value === 'string';
}
function decodeRow(value) {
    const quota = isRecord(value) ? decodeQuotaMap(value.quota) : undefined;
    if (!isRecord(value) ||
        typeof value.routeId !== 'string' ||
        typeof value.credentialId !== 'string' ||
        (value.credentialType !== 'oauth' && value.credentialType !== 'api_key') ||
        typeof value.state !== 'string' ||
        typeof value.label !== 'string' ||
        typeof value.enabled !== 'boolean' ||
        typeof value.addedAt !== 'number' ||
        !optionalString(value.accountIdentity) ||
        !optionalString(value.email) ||
        !optionalString(value.orgName) ||
        (value.aliases !== undefined &&
            (!Array.isArray(value.aliases) ||
                !value.aliases.every((alias) => typeof alias === 'string'))) ||
        (value.quota !== undefined && quota === undefined) ||
        (value.stale !== undefined && value.stale !== true) ||
        (value.unclaimed !== undefined && value.unclaimed !== true))
        return undefined;
    return {
        ...value,
        ...(quota === undefined ? {} : { quota }),
    };
}
const SKIPPED_REASONS = new Set([
    'empty credential id',
    'duplicate credential id',
    'blank account identity',
    'empty state',
]);
function decodeRejected(value) {
    if (!Array.isArray(value))
        return undefined;
    const records = [];
    for (const entry of value) {
        if (!isRecord(entry) ||
            !optionalString(entry.credentialId) ||
            typeof entry.reason !== 'string' ||
            !SKIPPED_REASONS.has(entry.reason))
            return undefined;
        records.push(entry);
    }
    return records;
}
function decodeRoster(value) {
    if (!isRecord(value) ||
        value.version !== 1 ||
        !optionalString(value.view) ||
        !Array.isArray(value.rows) ||
        !Array.isArray(value.declined) ||
        (value.complete !== undefined && typeof value.complete !== 'boolean') ||
        (value.rejected !== undefined && !decodeRejected(value.rejected)))
        throw new ClaustrumConsumerError('invalid-state', 'Claustrum roster file is not valid');
    const rows = [];
    for (const entry of value.rows) {
        const row = decodeRow(entry);
        if (!row)
            throw new ClaustrumConsumerError('invalid-state', 'Claustrum roster file is not valid');
        rows.push(row);
    }
    const declined = [];
    for (const entry of value.declined) {
        if (!isRecord(entry) ||
            typeof entry.credentialId !== 'string' ||
            !optionalString(entry.accountIdentity))
            throw new ClaustrumConsumerError('invalid-state', 'Claustrum roster file is not valid');
        declined.push(entry);
    }
    const rejected = decodeRejected(value.rejected);
    return {
        version: 1,
        ...(typeof value.view === 'string' && { view: value.view }),
        // A file written before completeness was recorded came from a reply
        // that was used whole, so it reads as complete.
        complete: value.complete !== false,
        ...(rejected && { rejected }),
        ...(value.limits !== undefined && { limits: value.limits }),
        rows,
        declined,
    };
}
/**
 * `roster` as `readVaultRoster` decodes it from the file that holds it, so a
 * committed roster and a later read of its file compare equal. Package
 * internal: not exported from `/claustrum`.
 */
export function decodedVaultRoster(roster) {
    return decodeRoster(JSON.parse(JSON.stringify(roster)));
}
function createRosterReadCache(recheckMs) {
    return new FileReadCache({
        followSymlinks: true,
        recheckMs,
        shouldCache: (roster, [identity]) => (roster === undefined) === (identity === 'absent'),
    });
}
const rosterReadCache = createRosterReadCache();
const requestRosterReadCache = createRosterReadCache(LOCAL_FILE_RECHECK_MS);
const rosterSnapshotTokens = new WeakMap();
/** Probe file identity on every call; only reuse a snapshot of the same file. */
export async function readVaultRoster(path) {
    const roster = await readVaultRosterSnapshot(path, rosterReadCache);
    // Callers edit rows and nested limits data; none may own the cached objects.
    return windowsPrivateFiles ? roster : structuredClone(roster);
}
/** Send authorization can reuse a roster seen within the past second. */
export async function readVaultRosterForRequest(path) {
    const roster = await readVaultRosterSnapshot(path, requestRosterReadCache);
    return windowsPrivateFiles ? roster : structuredClone(roster);
}
/** Probe on every poll, copying the roster only if its file changed. */
export async function readChangedVaultRoster(path, previous) {
    const roster = await readVaultRosterSnapshot(path, rosterReadCache);
    if (!roster)
        return undefined;
    // Windows never shares the decoded object: each read checks private files.
    if (windowsPrivateFiles)
        return { roster };
    let token = rosterSnapshotTokens.get(roster);
    if (!token) {
        token = Symbol();
        rosterSnapshotTokens.set(roster, token);
    }
    if (token !== previous)
        return { roster: structuredClone(roster), token };
}
/** Copy only the requested row for an optional quota lookup. */
export async function readVaultRosterRowForRequest(path, routeId) {
    const roster = await readVaultRosterSnapshot(path, requestRosterReadCache);
    const row = roster?.rows.find((entry) => entry.routeId === routeId);
    return row && structuredClone(row);
}
function readVaultRosterSnapshot(path, cache) {
    // Windows permission, owner and ancestry checks must still run on every read.
    if (windowsPrivateFiles)
        return readFreshVaultRoster(path);
    return cache.read([path], ([resolvedPath = path]) => readFreshVaultRoster(resolvedPath));
}
/** Read the bytes directly when deciding whether a roster operation may proceed. */
export async function readFreshVaultRoster(path) {
    let text;
    try {
        text = await readPrivateText(path, windowsPrivateFiles);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return undefined;
        throw error;
    }
    let value;
    try {
        value = JSON.parse(text);
    }
    catch {
        throw new ClaustrumConsumerError('invalid-state', 'Claustrum roster file is not valid');
    }
    return decodeRoster(value);
}
const WRITE_LOCK = {
    name: 'claustrum-roster-write',
    ttlMs: 10_000,
    timeoutMs: 5_000,
    renew: true,
};
const DISCOVERY_LEASE = { name: 'claustrum-roster', ttlMs: 30_000 };
/**
 * Read, change and write the roster under its write lock. `change` returns
 * undefined to leave the file as it is. Call `assertOwned()` immediately
 * before any rename performed inside `change`; if it throws, do not rename.
 */
export async function mutateVaultRoster(path, change, options = {}) {
    return withLock(path, { ...WRITE_LOCK, signal: options.signal }, async (lock) => {
        // A read-modify-write always observes the file under its write lock.
        const current = await readFreshVaultRoster(path);
        const { next, result } = await change(current, {
            assertOwned: () => lock.assertOwned(),
        });
        if (next) {
            await lock.assertOwned();
            // Staging the file takes several awaited steps; check both the caller's
            // lease and this lock again at the last moment before the rename.
            try {
                await writeJsonAtomicTracked(path, next, {
                    beforeRename: async () => {
                        await options.beforePublish?.();
                        options.signal?.throwIfAborted();
                        await lock.assertOwned();
                    },
                }, 
                // Other paths in the read cache may resolve through symlinks here.
                () => {
                    rosterReadCache.clear();
                    requestRosterReadCache.clear();
                });
            }
            catch (error) {
                if (error &&
                    typeof error === 'object' &&
                    'published' in error &&
                    error.published === true)
                    options.onPublished?.();
                throw error;
            }
            options.onPublished?.();
        }
        return result;
    });
}
/** Mark a vault account declined; it stays listed but never routes. */
export function declineVaultRoute(path, routeId) {
    return mutateVaultRoster(path, (current) => {
        const row = current?.rows.find((entry) => entry.routeId === routeId);
        if (!current || !row)
            throw new ClaustrumConsumerError('route-unavailable', 'Claustrum route is not in the roster');
        const declined = declineAccount(current.declined, row.credentialId, row.accountIdentity);
        return {
            next: {
                ...current,
                declined,
                rows: current.rows.map((entry) => entry === row ? { ...entry, enabled: false } : entry),
            },
            result: undefined,
        };
    });
}
/** Lift the user's decline for a vault account and every alias of it. */
export function acceptVaultRoute(path, routeId) {
    return mutateVaultRoster(path, (current) => {
        const row = current?.rows.find((entry) => entry.routeId === routeId);
        if (!current || !row)
            throw new ClaustrumConsumerError('route-unavailable', 'Claustrum route is not in the roster');
        return {
            next: {
                ...current,
                declined: acceptAccount(current.declined, memberIds(row), row.accountIdentity),
                rows: current.rows.map((entry) => entry === row ? { ...entry, enabled: true } : entry),
            },
            result: undefined,
        };
    });
}
function invalidOrder(message) {
    return new ClaustrumConsumerError('invalid-order', message);
}
/**
 * Why `routeIds` is not an order of these rows: it must name every distinct
 * route id exactly once and nothing else. The message quotes only ids the
 * caller supplied; route ids it left out are counted, not named.
 */
function vaultOrderProblem(rows, routeIds) {
    if (!Array.isArray(routeIds))
        return 'route ids must be an array of route ids';
    const rosterIds = new Set(rows.map((row) => row.routeId));
    const given = new Set();
    for (const id of routeIds) {
        if (typeof id !== 'string')
            return 'route ids must be an array of route ids';
        if (given.has(id))
            return `route id ${id} appears more than once`;
        if (!rosterIds.has(id))
            return `route id ${id} is not in the roster`;
        given.add(id);
    }
    const missing = [...rosterIds].filter((id) => !given.has(id)).length;
    if (missing > 0)
        return `the order leaves out ${missing} roster route id${missing === 1 ? '' : 's'}`;
    return undefined;
}
/**
 * Set the order vault accounts are tried in. Routing reads that order from
 * the roster's row order (`vaultRoutingRows`), and a later discovery keeps
 * each account at its position, so the order lasts until the next reorder.
 * The order is this host's routing preference: the vault has no order of its
 * own, and this never contacts it.
 *
 * `routeIds` must name every roster route id exactly once; anything else
 * (an unknown, missing or repeated id) refuses with `invalid-order` and
 * writes nothing. It runs under the roster's write lock, like every other
 * roster write, so a quota reading or decline committed meanwhile is kept.
 * If `expectedOrder` is given, a different order read under that lock
 * returns `conflict` without writing.
 * Each row is kept as the same object, so only the positions change: every
 * row's fields and the rest of the file stay as they were. An order equal to
 * the current one writes nothing. A host with no roster file yet has no
 * routes, so only the empty order is accepted.
 *
 * A `ClaustrumConsumer` in the same process does not see the new order until
 * it re-reads the file: call `consumer.reorder` instead to update both.
 */
export function reorderVaultRoster(path, routeIds, options = {}) {
    return mutateVaultRoster(path, (current) => {
        const rows = current?.rows ?? [];
        const expected = options.expectedOrder;
        if (expected &&
            (rows.length !== expected.length ||
                rows.some((row, index) => row.routeId !== expected[index])))
            return {
                result: { ids: rows.map((row) => row.routeId), outcome: 'conflict' },
            };
        const problem = vaultOrderProblem(rows, routeIds);
        if (problem)
            throw invalidOrder(problem);
        // Group by route id so a hand-edited file that repeats one keeps every
        // copy: the later copies travel right after the first.
        const byId = new Map();
        for (const row of rows) {
            const group = byId.get(row.routeId);
            if (group)
                group.push(row);
            else
                byId.set(row.routeId, [row]);
        }
        const ids = [...routeIds];
        const next = ids.flatMap((id) => byId.get(id) ?? []);
        if (!current || next.every((row, index) => row === rows[index]))
            return { result: { ids, outcome: 'unchanged' } };
        return {
            next: { ...current, rows: next },
            result: { ids, outcome: 'reordered' },
        };
    }, { ...(options.signal && { signal: options.signal }) });
}
/**
 * What a receipt may do to a row's quota: `hold` (the row holds the receipt's
 * credential and account), `bind` (the row has never had a known account and
 * the receipt proves one, so the row takes that account with the reading) or
 * `refuse`.
 */
function receiptFence(row, receipt) {
    if (!memberIds(row).includes(receipt.credentialId))
        return 'refuse';
    // While the vault makes no claim, the roster's own expectation proves
    // nothing about which account the reading came from.
    if (row.unclaimed &&
        (receipt.accountIdentitySource === 'expected' ||
            receipt.accountIdentitySource === 'none'))
        return 'refuse';
    // Equality, never compatibility: a known account on one side does not match
    // an absent one on the other. The only absent-absent match is a row that
    // has never had a known account and a receipt that names none either.
    if (row.accountIdentity === receipt.accountIdentity)
        return 'hold';
    // A row that has never had a known account, reached by a receipt issued for
    // it in that state whose served or parsed identity names an account. The
    // reading belongs to that account, so keeping it without the account would
    // let the next list that names a different account inherit it as if that
    // account had been learned for the first time. The row takes the account
    // with the reading instead: a later list naming another account is then a
    // known replacement and inherits nothing. Only a single-credential row is
    // bound, since one credential's account says nothing about the others.
    if (row.accountIdentity === undefined &&
        receipt.expectedAccountIdentity === undefined &&
        receipt.accountIdentity !== undefined &&
        (receipt.accountIdentitySource === 'asserted' ||
            receipt.accountIdentitySource === 'parsed') &&
        memberIds(row).length === 1)
        return 'bind';
    return 'refuse';
}
/**
 * Merge a quota observation into a vault row through `/quota`'s merge. The
 * write is fenced on the receipt the reading was taken with: it lands only
 * while the row still holds that receipt's credential (as representative or
 * alias) and account, so a slow read for a replaced account can never land on
 * its successor. Resolves false when the fence refuses the reading against the
 * current roster file (plus its queued readings), and true once the reading
 * is queued. The locked write applies the fence to fresh bytes again.
 */
export async function recordVaultQuota(path, input, now = Date.now) {
    const { routeId, observation, ...receipt } = input;
    return enqueueFencedVaultQuota(path, {
        routeId,
        observation,
        accountIdentity: receipt.accountIdentity,
        receipt,
        now,
    });
}
// A refusal drops the observation before it can reach the locked write.
// Read the file now, then check again under the lock before publication.
async function enqueueFencedVaultQuota(path, publication) {
    if (!isQuotaObservation(publication.observation))
        return false;
    const current = pendingVaultQuota(path, await readFreshVaultRoster(path));
    if (!applyVaultQuota(current, publication).kept)
        return false;
    return enqueueVaultQuota(path, publication);
}
/**
 * Merge a quota observation that belongs to an account rather than to a
 * served credential, such as a background reading from insula. The write
 * lands only while the row is still bound to that exact known account, so a
 * reading taken before a replacement never reaches the successor. Unlike
 * `recordVaultQuota` it never binds an account: a row without a known account
 * is refused. Resolves false when the current roster does not bind the row
 * to that account, and true once the reading is queued, as
 * `recordVaultQuota` does. The locked write checks the binding again.
 */
export function recordVaultAccountQuota(path, input, now = Date.now) {
    return enqueueFencedVaultQuota(path, { ...input, now });
}
/** Apply the same identity fence to memory overlays and durable quota batches. */
export function applyVaultQuota(current, input) {
    const row = current?.rows.find((entry) => entry.routeId === input.routeId);
    const nextRow = row && applyVaultRowQuota(row, input);
    if (!current || !nextRow)
        return { roster: current, kept: false };
    return {
        roster: {
            ...current,
            rows: current.rows.map((entry) => (entry === row ? nextRow : entry)),
        },
        kept: true,
    };
}
export function applyVaultRowQuota(row, input) {
    if (row.routeId !== input.routeId)
        return undefined;
    const fence = input.receipt
        ? receiptFence(row, input.receipt)
        : row.accountIdentity !== undefined &&
            row.accountIdentity === input.accountIdentity
            ? 'hold'
            : 'refuse';
    if (fence === 'refuse')
        return undefined;
    const quota = mergeQuotaObservation(row.quota, input.observation, input.now());
    // Binding remembers which account this credential proved, without claiming
    // that the vault's discovery has named that account yet.
    const bound = fence === 'bind'
        ? { accountIdentity: input.accountIdentity, unclaimed: true }
        : {};
    return { ...row, ...bound, quota };
}
const pendingDiscoveries = new Map();
export function forgetPendingVaultDiscovery(path) {
    pendingDiscoveries.delete(resolve(path));
}
/**
 * Whether `error` from a roster commit at `path` means another writer had the
 * roster at that moment, not that the commit itself failed: the discovery
 * lease was busy before any roster existed, the write lock stayed busy, or a
 * lock this commit held was lost. On Windows the same lock steps can reject
 * with a PrivateFileError instead (a lock file that could not be read or
 * replaced while another process held it), so a PrivateFileError naming one
 * of this roster's lock files counts the same on every OS.
 */
export function isVaultRosterLockRefusal(path, error) {
    const target = resolve(path);
    if (error instanceof ClaustrumConsumerError)
        return error.kind === 'roster-busy';
    if (error instanceof LockContentionError ||
        error instanceof LockOwnershipError)
        return resolve(error.details.target) === target;
    if (error instanceof PrivateFileError) {
        const failed = resolve(error.path);
        return [WRITE_LOCK.name, DISCOVERY_LEASE.name].some((name) => {
            const lock = lockPathFor(target, name);
            // The lock file itself, its eviction marker and the temporary files
            // its owner record is staged in all start with the lock path.
            return failed === lock || failed.startsWith(`${lock}.`);
        });
    }
    return false;
}
const UNLOCKED_READ_ATTEMPTS = 4;
/**
 * What identifies one version of the file at `path`: the roster is always
 * replaced by a rename, so any write gives it a different inode, and an
 * in-place rewrite a different size or modification time. Undefined when it
 * cannot be inspected, which callers must read as 'may have changed'.
 */
async function fileStamp(path) {
    try {
        const { dev, ino, size, mtimeMs } = await stat(path);
        return { dev, ino, size, mtimeMs };
    }
    catch {
        return undefined;
    }
}
/** Whether two `fileStamp` readings are of the same file version. */
function sameFileStamp(left, right) {
    return (left !== undefined &&
        right !== undefined &&
        left.dev === right.dev &&
        left.ino === right.ino &&
        left.size === right.size &&
        left.mtimeMs === right.mtimeMs);
}
/**
 * Whether a roster list that lands unlocked would write exactly the file at
 * `path`. `overlay` names what this process holds besides the file: `target` is
 * the file's own roster, which the locked commit compares against, and `local`,
 * when different, is that roster plus unwritten quota readings, which must
 * equal the commit's result too. Both must equal `next(target)`'s bytes, which
 * is the write the commit would make; any difference, a missing or unreadable
 * file, or a read that a concurrent reader keeps changing all mean 'commit'.
 */
async function readUnlockedCommitTarget(path, overlay, next) {
    for (let attempt = 0; attempt < UNLOCKED_READ_ATTEMPTS; attempt++) {
        // Roster files are replaced by rename, so each attempt reads one whole
        // file either way.
        const before = await fileStamp(path);
        const current = await readFreshVaultRoster(path);
        let target;
        let local;
        let changed;
        try {
            ;
            ({ target, local } = overlay(current));
            const written = JSON.stringify(next(target));
            changed =
                JSON.stringify(target) !== written ||
                    (local !== undefined && JSON.stringify(local) !== written);
        }
        catch {
            return 'commit';
        }
        // No lock was taken, so another writer may have replaced the file while
        // it was being projected. The answer must describe the file as it is now,
        // otherwise a later list of the same roster would find it changed again.
        if (!sameFileStamp(before, await fileStamp(path)))
            continue;
        if (changed)
            return 'commit';
        // Quota readings this process enqueued while the file was being projected
        // are not part of `current`, and a list that returns unchanged while they
        // wait would be the only chance to serve them as this list's roster. They
        // keep their own commit either way, so this path takes the locked one.
        return hasPendingVaultQuota(path) ? 'commit' : 'unchanged';
    }
    return 'commit';
}
/**
 * Discover and commit the roster. The lease covers the list call and the
 * commit, not just the write: an opaque view cannot tell a delayed old reply
 * from a newer one, so a run that lost its lease is refused at commit. A
 * failed list, or custody switching off mid-run, never writes anything; a
 * peer holding the lease means its last committed roster is served instead.
 * A write-lock timeout keeps the discovered inventory for the next poll,
 * unless a peer has superseded its base view in the meantime. A list that
 * would write the file the roster already holds takes no write lock at all.
 */
export async function refreshVaultRoster(options) {
    options.signal?.throwIfAborted();
    const active = async () => (await options.isActive?.()) ?? true;
    if (!(await active())) {
        forgetPendingVaultDiscovery(options.path);
        return undefined;
    }
    const key = resolve(options.path);
    const pendingForView = () => {
        const pending = pendingDiscoveries.get(key);
        // A watch notice can announce a different vault view even while the file
        // still has the kept list's base view. Drop that list before retrying.
        if (options.noticedView !== undefined &&
            pending &&
            pending.inventory.view !== options.noticedView) {
            pendingDiscoveries.delete(key);
            return undefined;
        }
        return pending;
    };
    pendingForView();
    const lease = await acquireRefreshFileLock({
        ...DISCOVERY_LEASE,
        path: options.path,
        renew: true,
    });
    if (!lease) {
        const persisted = await readFreshVaultRoster(options.path);
        options.signal?.throwIfAborted();
        if (!persisted?.view)
            throw new ClaustrumConsumerError('roster-busy', 'Claustrum account discovery is already in progress');
        return persisted;
    }
    const listedOver = options.listedOver;
    let discovered;
    try {
        const previous = await readFreshVaultRoster(options.path);
        const pending = listedOver ? undefined : pendingForView();
        // Opaque view cursors cannot be ordered. Reuse a discovery only while no
        // peer has committed a different view since it was read.
        discovered =
            pending &&
                (pending.previousView === previous?.view ||
                    pending.inventory.view === previous?.view)
                ? pending
                : {
                    inventory: await options.custody.discover(options.signal),
                    previousView: previous?.view,
                };
        pendingDiscoveries.delete(key);
        const { inventory } = discovered;
        // Called, not awaited: a caller noting the list here may wait for this
        // roster's write lock, and this refresh decides below whether it needs it.
        void options.onInventory?.(inventory);
        options.signal?.throwIfAborted();
        const projection = typeof options.projection === 'function'
            ? options.projection()
            : options.projection;
        const next = (current) => projectVaultRoster(current, inventory, projection);
        const isActive = async () => {
            options.signal?.throwIfAborted();
            await lease.assertOwned();
            return active();
        };
        // The write lock costs a lock file, an eviction marker and staging files in
        // the roster's directory on every poll, so it is skipped when the list
        // would write the file that is already there. The read deciding that takes
        // no lock: a writer that commits between the read and this decision only
        // makes our comparison stale, and a stale comparison never writes (the
        // commit below judges the file again under the lock). Only equality with
        // every byte the commit would write skips; every other answer commits.
        const decision = await readUnlockedCommitTarget(options.path, (current) => {
            // A hub member listed over a base view of its file: the file's own view
            // is what the commit compares, so the overlay is the plain file. The
            // locked commit below still applies the base-view rule.
            if (listedOver)
                return { target: current };
            // This process's unwritten quota readings are part of the roster it
            // serves, so a list that matches everything but them still commits.
            const local = pendingVaultQuota(options.path, current);
            return { target: current, ...(local !== current && { local }) };
        }, next);
        if (decision === 'unchanged') {
            if (!(await isActive()))
                return undefined;
            // Returned as a later read of the file: that is what today's locked
            // unchanged commit returns, and memory keeps only what was committed.
            return await readFreshVaultRoster(options.path);
        }
        return await mutateVaultRoster(options.path, async (current) => {
            if (!(await active()))
                return { result: undefined };
            options.signal?.throwIfAborted();
            await lease.assertOwned();
            if (listedOver &&
                current?.view !== listedOver.view &&
                current?.view !== inventory.view)
                return { result: current };
            const projected = next(current);
            const changed = JSON.stringify(current) !== JSON.stringify(projected);
            return { ...(changed && { next: projected }), result: projected };
        }, {
            signal: options.signal,
            beforePublish: async () => {
                options.signal?.throwIfAborted();
                await lease.assertOwned();
            },
        });
    }
    catch (error) {
        if (error instanceof LockContentionError &&
            discovered &&
            !listedOver &&
            !options.signal?.aborted &&
            (await active()))
            pendingDiscoveries.set(key, discovered);
        throw error;
    }
    finally {
        await lease.release(options.signal);
    }
}
/**
 * The seam for a plugin that keeps a main account: one fixed account the host
 * owns under a logical route, outside the pool's rotating rows. The library
 * has no main convention of its own: the plugin names the
 * vault record that holds the role (`primaryCredentialId`) and its logical
 * route. Main follows the account that record claims; another credential of
 * that same account may serve it when the record itself is not active, but a
 * credential of any other account is never promoted into main.
 *
 * Inputs are the plugin's filtered inventory, whether that inventory is
 * complete (defaults to the reply having no unusable records; pass the
 * roster's `complete` or false to override), the previous verified binding
 * and, on the request path, the account the chosen request expects.
 */
export function resolveVaultPrimary(input) {
    const { inventory, previous } = input;
    const unavailable = (reason) => ({
        status: 'unavailable',
        reason,
        ...(previous && { lastVerified: previous }),
    });
    const record = inventory.credentials.find((credential) => credential.credentialId === input.primaryCredentialId);
    if (!record) {
        if (inventory.undecodableCredentialIds?.includes(input.primaryCredentialId) ||
            inventory.skipped.some((skipped) => skipped.credentialId === input.primaryCredentialId))
            return unavailable('malformed');
        // A rejected record without a usable id could be the primary record.
        const incomplete = input.complete === false ||
            inventory.skipped.some((skipped) => skipped.credentialId === undefined);
        return incomplete ? unavailable('incomplete') : { status: 'absent' };
    }
    const identity = record.accountIdentity;
    if (identity === undefined)
        return unavailable('unclaimed');
    if (input.expectedAccountIdentity !== undefined &&
        input.expectedAccountIdentity !== identity)
        return unavailable('identity-changed');
    const representative = record.state === 'active'
        ? record
        : (inventory.credentials
            .filter((credential) => credential.accountIdentity === identity &&
            credential.state === 'active')
            .toSorted((left, right) => left.credentialId.localeCompare(right.credentialId))[0] ?? record);
    const binding = {
        routeId: input.routeId,
        credentialId: representative.credentialId,
        accountIdentity: identity,
        view: inventory.view,
    };
    return {
        status: 'ready',
        binding,
        ...(previous &&
            previous.accountIdentity !== identity && { replaced: previous }),
    };
}
