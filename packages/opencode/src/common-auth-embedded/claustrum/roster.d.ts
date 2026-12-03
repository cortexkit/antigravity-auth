import { type QuotaMap, type QuotaObservation } from '../quota/index.js';
import type { RoutingRow } from '../routing/index.js';
import type { ClaustrumScopedAttempt, ClaustrumScopedCustody, SkippedVaultRecord, VaultCredential, VaultCredentialType, VaultInventory } from './custody.js';
import { type DeclinedAccount } from './interlock.js';
import { type VaultQuotaPublication } from './quota-writer.js';
export { drainVaultQuota } from './quota-writer.js';
/**
 * One vault account as the pool sees it. It carries no bearer material: the
 * access token is fetched from the vault for every send. Several vault
 * records logged into the same provider account collapse into one row, so
 * duplicate logins never count as extra quota.
 */
export interface VaultRosterRow {
    routeId: string;
    credentialId: string;
    credentialType: VaultCredentialType;
    accountIdentity?: string;
    /** Other credential ids logged into the same provider account. */
    aliases?: string[];
    state: string;
    label: string;
    email?: string;
    orgName?: string;
    enabled: boolean;
    addedAt: number;
    quota?: QuotaMap;
    /**
     * The vault listed this record in a form this consumer could not use, so the
     * row is the last good projection kept as it was rather than dropped.
     */
    stale?: true;
    /**
     * The vault's latest list named no account for `credentialId`, so
     * `accountIdentity` is the last account that credential was known to log
     * into, kept until the vault names one again. It proves neither that the
     * credential still logs into that account nor that it changed accounts.
     */
    unclaimed?: true;
}
export interface VaultRosterFile {
    version: 1;
    view?: string;
    /**
     * False when the vault's reply carried records this consumer could not use.
     * An incomplete reply never removes an account it may still hold: every
     * previous member it does not account for is kept.
     */
    complete: boolean;
    /** The unusable records of an incomplete reply: a safe id and a fixed reason. */
    rejected?: SkippedVaultRecord[];
    /** Opaque limits data; roster-only writers preserve even newer schemas. */
    limits?: unknown;
    rows: VaultRosterRow[];
    declined: DeclinedAccount[];
}
/** How a vault credential is presented in the pool. */
export type AccountMapper = (credential: VaultCredential) => {
    label?: string;
};
export interface ProjectionOptions {
    /** Ids already used by local rows; a vault route never takes one. */
    reservedRouteIds?: ReadonlySet<string>;
    /** Prefix for vault route ids, so they read differently from local ids. */
    routePrefix?: string;
    mapAccount?: AccountMapper;
    now?: number;
    /**
     * Preferences carried over from another roster file, used only when there
     * is no previous roster: its declines become this roster's declines, and
     * its account order sorts the rows this inventory produces. No row of the
     * seed is ever projected, so a seed cannot make an account routable.
     */
    seed?: VaultRosterSeed;
}
/** The preferences one roster file can pass to a first projection elsewhere. */
export interface VaultRosterSeed {
    readonly declined: readonly DeclinedAccount[];
    /** Accounts in the seed roster's order, matched by account, then by id. */
    readonly order: readonly {
        readonly credentialId: string;
        readonly accountIdentity?: string;
    }[];
}
/** Declines and account order of `roster`, and nothing else of it. */
export declare function vaultRosterSeed(roster: VaultRosterFile): VaultRosterSeed;
export declare const DEFAULT_ROUTE_PREFIX = "vault:";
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
export declare function projectVaultRoster(previous: VaultRosterFile | undefined, inventory: VaultInventory, options?: ProjectionOptions): VaultRosterFile;
/**
 * The rows `/routing` selects among. Only enabled, active accounts route;
 * a declined or cold vault account stays listed for the menu but never
 * reaches admission.
 */
export declare function vaultRoutingRows(roster: VaultRosterFile | undefined): RoutingRow[];
/**
 * `roster` as `readVaultRoster` decodes it from the file that holds it, so a
 * committed roster and a later read of its file compare equal. Package
 * internal: not exported from `/claustrum`.
 */
export declare function decodedVaultRoster(roster: VaultRosterFile): VaultRosterFile;
/** Probe file identity on every call; only reuse a snapshot of the same file. */
export declare function readVaultRoster(path: string): Promise<VaultRosterFile | undefined>;
/** Send authorization can reuse a roster seen within the past second. */
export declare function readVaultRosterForRequest(path: string): Promise<VaultRosterFile | undefined>;
/** Probe on every poll, copying the roster only if its file changed. */
export declare function readChangedVaultRoster(path: string, previous?: symbol): Promise<{
    roster: VaultRosterFile;
    token?: symbol;
} | undefined>;
/** Copy only the requested row for an optional quota lookup. */
export declare function readVaultRosterRowForRequest(path: string, routeId: string): Promise<VaultRosterRow | undefined>;
/** Read the bytes directly when deciding whether a roster operation may proceed. */
export declare function readFreshVaultRoster(path: string): Promise<VaultRosterFile | undefined>;
/** The ownership assertion available to a roster mutation callback. */
export interface VaultRosterLockContext {
    assertOwned: () => Promise<void>;
}
export interface MutateVaultRosterOptions {
    signal?: AbortSignal;
    /** Runs under the roster lock once published, even if a later step fails. Must not throw. */
    onPublished?: () => void;
    /**
     * Runs when the new roster is fully staged on disk, immediately before the
     * rename that publishes it, so a caller can confirm a lease of its own at
     * the moment of publication rather than when `change` returned. If it
     * throws, nothing is published and the staged file is removed. The
     * roster's own write lock is reasserted right after it.
     */
    beforePublish?: () => Promise<void>;
}
/**
 * Read, change and write the roster under its write lock. `change` returns
 * undefined to leave the file as it is. Call `assertOwned()` immediately
 * before any rename performed inside `change`; if it throws, do not rename.
 */
export declare function mutateVaultRoster<T>(path: string, change: (current: VaultRosterFile | undefined, context: VaultRosterLockContext) => Promise<{
    next?: VaultRosterFile;
    result: T;
}> | {
    next?: VaultRosterFile;
    result: T;
}, options?: MutateVaultRosterOptions): Promise<T>;
/** Mark a vault account declined; it stays listed but never routes. */
export declare function declineVaultRoute(path: string, routeId: string): Promise<undefined>;
/** Lift the user's decline for a vault account and every alias of it. */
export declare function acceptVaultRoute(path: string, routeId: string): Promise<undefined>;
/** Options of `reorderVaultRoster`. */
export interface ReorderVaultRosterOptions {
    /** Aborts the wait for the roster's write lock. */
    signal?: AbortSignal;
    /** The route ids in the order shown to the caller, including inactive rows. */
    expectedOrder?: readonly string[];
}
export interface ReorderVaultRosterResult {
    /** The route id order now on disk. */
    ids: string[];
    /** `unchanged` if already in order, `conflict` if the expected order no longer matches; neither writes. */
    outcome: 'reordered' | 'unchanged' | 'conflict';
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
export declare function reorderVaultRoster(path: string, routeIds: readonly string[], options?: ReorderVaultRosterOptions): Promise<ReorderVaultRosterResult>;
/**
 * The receipt fields a quota or profile observation must carry to say which
 * send (credential and account) it came from. Pass the
 * `ClaustrumScopedAttempt` that send was authorized with.
 */
export type QuotaReceipt = Pick<ClaustrumScopedAttempt, 'credentialId' | 'accountIdentity' | 'accountIdentitySource' | 'expectedAccountIdentity'>;
/**
 * Merge a quota observation into a vault row through `/quota`'s merge. The
 * write is fenced on the receipt the reading was taken with: it lands only
 * while the row still holds that receipt's credential (as representative or
 * alias) and account, so a slow read for a replaced account can never land on
 * its successor. Resolves false when the fence refuses the reading against the
 * current roster file (plus its queued readings), and true once the reading
 * is queued. The locked write applies the fence to fresh bytes again.
 */
export declare function recordVaultQuota(path: string, input: QuotaReceipt & {
    routeId: string;
    observation: QuotaObservation;
}, now?: () => number): Promise<boolean>;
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
export declare function recordVaultAccountQuota(path: string, input: {
    routeId: string;
    accountIdentity: string;
    observation: QuotaObservation;
}, now?: () => number): Promise<boolean>;
/** Apply the same identity fence to memory overlays and durable quota batches. */
export declare function applyVaultQuota(current: VaultRosterFile | undefined, input: VaultQuotaPublication): {
    roster: VaultRosterFile | undefined;
    kept: boolean;
};
export declare function applyVaultRowQuota(row: VaultRosterRow, input: VaultQuotaPublication): VaultRosterRow | undefined;
export declare function forgetPendingVaultDiscovery(path: string): void;
/**
 * Whether `error` from a roster commit at `path` means another writer had the
 * roster at that moment, not that the commit itself failed: the discovery
 * lease was busy before any roster existed, the write lock stayed busy, or a
 * lock this commit held was lost. On Windows the same lock steps can reject
 * with a PrivateFileError instead (a lock file that could not be read or
 * replaced while another process held it), so a PrivateFileError naming one
 * of this roster's lock files counts the same on every OS.
 */
export declare function isVaultRosterLockRefusal(path: string, error: unknown): boolean;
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
export declare function refreshVaultRoster(options: {
    path: string;
    custody: Pick<ClaustrumScopedCustody, 'discover'>;
    isActive?: () => boolean | Promise<boolean>;
    signal?: AbortSignal;
    projection?: ProjectionOptions | (() => ProjectionOptions);
    onInventory?: (inventory: VaultInventory) => void;
    /** A watch notice invalidates a kept list for a different view. */
    noticedView?: string;
    /**
     * For a caller that listed before taking this path's discovery lease (the
     * discovery hub lists once for several rosters): the view this roster file
     * held before that list. `custody.discover` then returns that list. It is
     * held to the rule a kept discovery is held to below: it is projected only
     * while the file still holds this view or the list's own view. Otherwise
     * another process committed since the list, and the file is returned
     * unchanged. No discovery is kept for a later call, because such a caller
     * lists again.
     */
    listedOver?: {
        readonly view: string | undefined;
    };
}): Promise<VaultRosterFile | undefined>;
/**
 * A host-owned main account as last verified from the vault: the plugin's
 * logical route, the credential that serves it and the account it logs into.
 */
export interface VaultPrimaryBinding {
    routeId: string;
    credentialId: string;
    accountIdentity: string;
    view: string;
}
export type VaultPrimaryUnavailableReason = 'malformed' | 'unclaimed' | 'incomplete' | 'identity-changed';
export type VaultPrimary = 
/**
 * Main is bound. `replaced` is the previous binding when it named a
 * different account: everything owned by that account (quota, profile,
 * backoff, cache affinity) must be dropped, and outstanding observations
 * for it fenced, even though the logical route stays the same.
 */
{
    status: 'ready';
    binding: VaultPrimaryBinding;
    replaced?: VaultPrimaryBinding;
}
/** A complete reply lists no primary record: there is no main. */
 | {
    status: 'absent';
}
/**
 * The reply cannot say who main is. Not the same as absent: the last
 * verified binding is handed back untouched, and serving it still needs a
 * fresh receipt that matches it.
 */
 | {
    status: 'unavailable';
    reason: VaultPrimaryUnavailableReason;
    lastVerified?: VaultPrimaryBinding;
};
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
export declare function resolveVaultPrimary(input: {
    inventory: VaultInventory;
    complete?: boolean;
    previous?: VaultPrimaryBinding;
    expectedAccountIdentity?: string;
    primaryCredentialId: string;
    routeId: string;
}): VaultPrimary;
