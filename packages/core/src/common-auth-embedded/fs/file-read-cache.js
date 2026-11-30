import { lstat, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
// Request reads may reuse the last file identity for one second.
export const LOCAL_FILE_RECHECK_MS = 1000;
let testNow;
/** Internal test hook for caches created by the package, not a package export. */
export function setFileReadCacheNowForTest(now) {
    testNow = now;
}
async function identity(path, probe) {
    try {
        // Match the reader: private readers reject links, while readFile follows
        // them and needs the target's identity, not the link's identity.
        const metadata = await probe(path);
        return metadata.isFile() ? metadata : undefined;
    }
    catch (error) {
        return error.code === 'ENOENT'
            ? 'absent'
            : undefined;
    }
}
function sameIdentity(left, right) {
    if (left === 'absent' || right === 'absent')
        return left === right;
    return (left.dev === right.dev &&
        left.ino === right.ino &&
        left.size === right.size &&
        left.mtimeMs === right.mtimeMs &&
        left.ctimeMs === right.ctimeMs);
}
/** Process-local reads, capped at 64 path sets with one value per resolved set. */
export class FileReadCache {
    #probe;
    #recheckMs;
    #now;
    #shouldCache;
    #entries = new Map();
    #pending = new Map();
    #generation = 0;
    constructor(options = {}) {
        this.#shouldCache = options.shouldCache;
        this.#recheckMs = options.recheckMs;
        this.#now = options.now ?? (() => testNow?.() ?? performance.now());
        // Look the probe up on every call, not once here: tests replace the
        // node:fs/promises functions (and SettingsFs methods) after caches exist.
        this.#probe = options.followSymlinks
            ? (path) => (options.stat ?? stat)(path)
            : (path) => (options.lstat ?? lstat)(path);
    }
    clear() {
        this.#entries.clear();
        this.#pending.clear();
        // An uncached read that started before a write must not refill the cache.
        this.#generation++;
    }
    read(paths, read, validateHit) {
        return this.#read(paths, read, false, validateHit);
    }
    /** Recheck identity even if request reads can still reuse its current value. */
    readWithIdentityCheck(paths, read) {
        return this.#read(paths, read, true);
    }
    async #read(paths, read, checkIdentity, validateHit) {
        const resolvedPaths = paths.map((path) => resolve(path));
        const key = JSON.stringify(resolvedPaths);
        const now = this.#recheckMs === undefined ? undefined : this.#now();
        const trusted = this.#entries.get(key);
        // A lookup that starts during an explicit check must not reuse the value
        // that check is about to replace.
        if (checkIdentity && trusted)
            trusted.recheckAt = undefined;
        // Hit validators can depend on current file permissions, not just identity.
        if (!checkIdentity &&
            !validateHit &&
            now !== undefined &&
            trusted?.recheckAt !== undefined &&
            now < trusted.recheckAt) {
            return trusted.value;
        }
        const generation = this.#generation;
        // Measure from the start of the probe so I/O time cannot extend staleness.
        const recheckAt = now !== undefined && this.#recheckMs !== undefined
            ? now + this.#recheckMs
            : undefined;
        // A slow read must not give an older observation a new window after a
        // newer read has already noticed a change to the same file.
        const attempt = recheckAt === undefined ? undefined : Symbol();
        if (attempt)
            this.#pending.set(key, attempt);
        const current = () => generation === this.#generation &&
            (attempt === undefined || this.#pending.get(key) === attempt);
        try {
            const probed = await Promise.all(resolvedPaths.map((path) => identity(path, this.#probe)));
            const identities = probed.every((entry) => entry !== undefined)
                ? probed
                : undefined;
            const cached = this.#entries.get(key);
            if (identities &&
                cached &&
                identities.every((entry, index) => {
                    const previous = cached.identities[index];
                    return previous !== undefined && sameIdentity(entry, previous);
                })) {
                if (current())
                    cached.recheckAt = undefined;
                validateHit?.(identities);
                if (current())
                    cached.recheckAt = recheckAt;
                return cached.value;
            }
            // A failed probe or read must not leave a previous successful value reusable.
            if (current())
                this.#entries.delete(key);
            const value = await read(resolvedPaths);
            if (identities &&
                (this.#shouldCache?.(value, identities) ?? true) &&
                current()) {
                if (this.#entries.size >= 64) {
                    const oldest = this.#entries.keys().next().value;
                    if (oldest !== undefined)
                        this.#entries.delete(oldest);
                }
                this.#entries.set(key, { identities, value, recheckAt });
            }
            return value;
        }
        finally {
            if (attempt && current())
                this.#pending.delete(key);
        }
    }
}
