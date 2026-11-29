import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ensurePrivateDirectory } from '../fs/private-files.js';
import { acquireRefreshFileLockAtPath, } from '../fs/refresh-file-lock.js';
import { isChangingLockRecordAtPath } from '../fs/with-lock.js';
// Give quick registrations time to finish without waiting indefinitely on migration.
const SETUP_LOCK_WAIT_MS = 5_000;
const SETUP_LOCK_LEASE_MS = 30_000;
const SETUP_LOCK_RETRY_MS = 50;
const SETUP_LOCK_NAME = 'setup';
export async function acquireSetupLock(configDirectory, stateHome, { now = () => performance.now(), wait, }) {
    const config = resolve(configDirectory);
    // A directory link and its target must contend on the same lease.
    // A new profile may not have a directory until setup writes its config.
    const target = await realpath(config).catch((error) => {
        if (error.code === 'ENOENT')
            return config;
        throw error;
    });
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
