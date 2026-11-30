import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { ensurePrivateDirectory } from '../fs/private-files.js';
import { acquireRefreshFileLockAtPath, } from '../fs/refresh-file-lock.js';
import { isChangingLockRecordAtPath } from '../fs/with-lock.js';
// Give quick registrations time to finish without waiting indefinitely on migration.
const SETUP_LOCK_WAIT_MS = 5_000;
const SETUP_LOCK_LEASE_MS = 30_000;
const SETUP_LOCK_RETRY_MS = 50;
const SETUP_LOCK_NAME = 'setup';
async function canonicalSetupDirectory(config) {
    let ancestor = resolve(config);
    const missing = [];
    for (;;) {
        try {
            // A dangling link still exists. Do not treat it as a missing folder.
            await lstat(ancestor);
        }
        catch (error) {
            const parent = dirname(ancestor);
            if (error.code !== 'ENOENT' ||
                parent === ancestor)
                throw error;
            missing.unshift(basename(ancestor));
            ancestor = parent;
            continue;
        }
        return join(await realpath(ancestor), ...missing);
    }
}
export async function acquireSetupLock(configDirectory, stateHome, { now = () => performance.now(), wait, }) {
    // A directory link and its target must share a lease even before setup
    // creates the profile directory.
    const target = await canonicalSetupDirectory(configDirectory);
    // Store the shared profile lease in user state: the config's parent need
    // not be owned by the user or safe for private-file creation.
    const directory = join(stateHome, 'cortexkit', 'setup-locks');
    const key = createHash('sha256').update(target).digest('hex').slice(0, 16);
    const lockPath = join(directory, key);
    await ensurePrivateDirectory(directory);
    const deadline = now() + SETUP_LOCK_WAIT_MS;
    let changingRecordError;
    do {
        try {
            const lock = await acquireRefreshFileLockAtPath(lockPath, {
                path: target,
                name: SETUP_LOCK_NAME,
                ttlMs: SETUP_LOCK_LEASE_MS,
                renew: true,
            });
            if (lock)
                return lock;
            changingRecordError = undefined;
        }
        catch (error) {
            if (!isChangingLockRecordAtPath(error, lockPath))
                throw error;
            // Windows can refuse a read while the other setup replaces its record.
            // Retry without treating an unreadable record as an expired lease.
            changingRecordError = error;
        }
        const remaining = deadline - now();
        if (remaining <= 0)
            break;
        await wait(Math.min(SETUP_LOCK_RETRY_MS, Math.ceil(remaining)));
    } while (now() < deadline);
    if (changingRecordError)
        throw changingRecordError;
    throw new Error('Another setup is already running for this profile. Run setup again when it finishes.');
}
