type LeaseCreationTestHooks = {
    beforeWrite?: (path: string) => void | Promise<void>;
    beforeLink?: (tempPath: string, lockPath: string) => void | Promise<void>;
};
/** Test-only creation faults; not re-exported from the public fs entry point. */
export declare function setLeaseCreationTestHooksForTest(hooks?: LeaseCreationTestHooks): void;
type StagingSweepTestHooks = {
    readdir?: (directory: string) => Promise<string[]>;
    beforeUnlink?: (path: string) => void | Promise<void>;
    unlink?: (path: string) => Promise<void>;
};
/** Test-only sweep faults; not re-exported from the public fs entry point. */
export declare function setStagingSweepTestHooksForTest(hooks?: StagingSweepTestHooks): void;
/** Tests only: wait for every staging sweep started so far to finish. */
export declare function settleStagingSweepsForTest(): Promise<void>;
/** Tests only: let the next acquisition of every lock path sweep again. */
export declare function forgetStagingSweepsForTest(): void;
export declare function isLostMarkerRaceError(error: unknown): boolean;
/** Test-only fault injection between marker mkdir and owner.json write. */
export interface EvictionMarkerTestHooks {
    /** Runs after the exclusive mkdir (and identity capture) before owner write. */
    beforeOwnerWrite?: (evictPath: string, ownerPath: string) => Promise<void> | void;
    /** Throw to fail the owner write; return an error to throw it. */
    failOwnerWrite?: (evictPath: string, ownerPath: string) => Promise<unknown> | unknown;
}
/**
 * Tests only: inject a failure or a directory replacement between the
 * eviction-marker mkdir and its owner.json write. Production never sets this.
 * Not exported from the fs entry point, so it is not part of the public API.
 */
export declare function setEvictionMarkerTestHooksForTest(hooks?: EvictionMarkerTestHooks): void;
export interface LockLoss {
    readonly reason: 'taken-over' | 'expired' | 'unreadable' | 'renewal-failed' | 'marker-lost';
    readonly expectedOwnerId: string;
    readonly observedOwnerId?: string;
    readonly observedExpiresAt?: number;
}
export interface RefreshFileLock {
    readonly ownerId: string;
    assertOwned(): Promise<void>;
    /** Abort stops release retries; the unrenewed lease is left to expire by TTL. */
    release(signal?: AbortSignal): Promise<void>;
    /** Resolves once on detected loss; remains pending after an owner's release. */
    whenLost(): Promise<LockLoss>;
    hasLost(): boolean;
}
type RefreshFileLockOptions = {
    name: string;
    ttlMs: number;
    /**
     * File the lock is named after. Required: the lock and the write it guards
     * must target the same file, and a default resolved in here could only ever
     * be one host's path.
     */
    path: string;
    renew?: boolean;
    renewIntervalMs?: number;
    /** Notifies a live-owner refusal without awaiting; observer failures are ignored. */
    onContended?: () => void;
    /** Synchronous, never awaited; throws and returned promise/thenable rejections are isolated. */
    onRenewalTimer?: (event: 'scheduled' | 'cancelled') => void;
    onStep?: (step: 'stale-marker-stat' | 'stale-marker-claimed' | 'stale-lock-observed' | 'lease-contention-read-ready' | 'lock-read-ready' | 'lock-missing' | 'stale-lock-confirmed' | 'stale-lock-removed' | 'stale-lock-recreated' | 'eviction-marker-acquired' | 'renewal-owner-confirmed' | 'renewal-marker-unavailable' | 'renewal-write-fenced' | 'renewal-write-ready' | 'renewal-write-finished' | 'relinquish-read' | 'renewal-finished' | 'release-owner-confirmed') => void | Promise<void>;
};
/** Filesystem leases share wall time across all callers and processes. */
export declare function acquireRefreshFileLock(options: RefreshFileLockOptions): Promise<RefreshFileLock | null>;
/** Acquire a lease whose storage path is separate from the target it guards. */
export declare function acquireRefreshFileLockAtPath(lockPath: string, options: RefreshFileLockOptions): Promise<RefreshFileLock | null>;
/** @internal Clock seam for lease tests; not exported by the package's fs entry point. */
export declare function acquireRefreshFileLockWithClock(options: RefreshFileLockOptions & {
    now?: () => number;
}): Promise<RefreshFileLock | null>;
export {};
