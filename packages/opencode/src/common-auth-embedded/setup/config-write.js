import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalFilePath } from '../fs/canonical-file-path.js';
async function sourceStillCurrent(file, target, expected) {
    // The editor may have redirected a symlink while the process check was running.
    try {
        if ((await canonicalFilePath(file, fs)) !== target)
            return false;
    }
    catch (error) {
        if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code ?? ''))
            return false;
        throw error;
    }
    try {
        if (expected !== null)
            return (await fs.readFile(target)).equals(expected);
        await fs.lstat(target);
        return false;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return expected === null;
        throw error;
    }
}
/** Ordinary host config inherits Windows ACLs and preserves an existing POSIX mode. */
export async function writeHostConfigAtomic(file, content, options = {}) {
    const windows = (options.platform ?? process.platform) === 'win32';
    let target;
    try {
        await fs.mkdir(dirname(file), { recursive: true });
        // Rename would replace a symlink itself. Stage beside its target so the rename stays atomic.
        target = await canonicalFilePath(file, fs);
    }
    catch (cause) {
        throw new Error(`Unable to resolve host config ${file}. Check access to its folder and make sure any symlinks point to an existing file without forming a loop, then rerun setup.`, { cause });
    }
    let mode;
    if (!windows) {
        try {
            mode = (await fs.stat(target)).mode & 0o7777;
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
    }
    const stage = join(dirname(target), `.${basename(target)}.${(options.stageName ?? randomUUID)()}.tmp`);
    let created = false;
    try {
        const handle = await fs.open(stage, 'wx', mode ?? 0o666);
        created = true;
        try {
            await handle.writeFile(content, 'utf8');
            // An existing mode is deliberate; restore bits masked by the current umask.
            if (mode !== undefined)
                await handle.chmod(mode);
        }
        finally {
            await handle.close();
        }
        const now = options.now ?? (() => performance.now());
        const started = now();
        for (let attempt = 0;; attempt++) {
            await options.beforeRename?.();
            if (options.expectedSource !== undefined &&
                !(await sourceStillCurrent(file, target, options.expectedSource)))
                return 'source-changed';
            try {
                await (options.rename ?? fs.rename)(stage, target);
                created = false;
                return;
            }
            catch (error) {
                const code = error.code;
                const remaining = 2000 - (now() - started);
                if (!windows ||
                    !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '') ||
                    remaining <= 0 ||
                    attempt >= 40)
                    throw new Error(`Unable to replace host config ${file}. Close editors or other programs using the file, then rerun setup.`);
                await (options.wait ?? delay)(Math.min(remaining, 25 * 2 ** Math.min(attempt, 2)));
            }
        }
    }
    finally {
        // Never remove a colliding stage that this call did not create.
        if (created)
            await fs.unlink(stage).catch(() => { });
    }
}
