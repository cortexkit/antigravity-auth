import { type PrivateFileError } from './private-files.js';
import { acquireRefreshFileLock } from './refresh-file-lock.js';
export declare function lockPathFor(target: string, name: string): string;
export declare class LockContentionError extends Error {
    readonly details: {
        target: string;
        name: string;
        timeoutMs: number;
    };
    constructor(details: {
        target: string;
        name: string;
        timeoutMs: number;
    });
}
export interface LockOwnershipDetails {
    target: string;
    name: string;
    expectedOwnerId?: string;
    observedOwnerId?: string;
    observedExpiresAt?: number;
}
export declare class LockOwnershipError extends Error {
    readonly details: LockOwnershipDetails;
    constructor(details: LockOwnershipDetails);
}
export interface LockOptions {
    name: string;
    ttlMs: number;
    timeoutMs: number;
    renew?: boolean;
    signal?: AbortSignal;
    onStep?: Parameters<typeof acquireRefreshFileLock>[0]['onStep'];
    onRenewalTimer?: Parameters<typeof acquireRefreshFileLock>[0]['onRenewalTimer'];
}
/**
 * True when `error` is a Windows refusal that only means another process is
 * creating, replacing or removing this lock's record right now: a sharing or
 * delete-pending or access-denied error reading the record or its owner file,
 * or an access-denied create of the record or its eviction marker. withLock retries
 * these as contention until its deadline. Callers of acquireRefreshFileLock
 * that retry on their own should treat them the same way, and keep throwing
 * everything else: a parent folder another user can write, a symlink or
 * junction in the path, or a file whose access-control list refuses us are
 * real refusals, not contention.
 */
export declare function isChangingLockRecord(error: unknown, target: string, name: string): error is PrivateFileError;
/** isChangingLockRecord for a lock path the caller already holds. */
export declare function isChangingLockRecordAtPath(error: unknown, lockPath: string): error is PrivateFileError;
export declare function withLock<T>(target: string, options: LockOptions, fn: (lock: {
    assertOwned(): Promise<void>;
}) => Promise<T>): Promise<T>;
