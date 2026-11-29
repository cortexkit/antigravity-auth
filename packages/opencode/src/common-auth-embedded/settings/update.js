import { dirname } from 'node:path';
import { canonicalFilePath } from '../fs/canonical-file-path.js';
import { ensurePrivateDirectory } from '../fs/private-files.js';
import { withLock } from '../fs/with-lock.js';
import { deepFreeze } from './descriptors.js';
import { applySettingsEdits, } from './edit.js';
import { SettingsFs } from './fs.js';
import { rethrowSettingsLockError } from './lock-errors.js';
import { parseSettings } from './parse.js';
import { SettingsRefusal } from './refusal.js';
import { writeSettings } from './write.js';
const SETTINGS_WRITE_LOCK = Object.freeze({
    name: 'settings-write',
    ttlMs: 10_000,
    timeoutMs: 2_000,
    renew: true,
});
function unavailable(file, cause) {
    throw new SettingsRefusal('settings-unavailable', `Settings file is unavailable: ${file}`, { cause });
}
async function writeTarget(file) {
    try {
        return await canonicalFilePath(file, SettingsFs);
    }
    catch (error) {
        unavailable(file, error);
    }
}
function changed(file) {
    return new SettingsRefusal('settings-busy', `Settings file changed during the update: ${file}`);
}
async function targetMetadata(target) {
    try {
        return await SettingsFs.stat(target);
    }
    catch (error) {
        if (error.code !== 'ENOENT') {
            unavailable(target, error);
        }
    }
}
async function assertWriteTarget(file, target) {
    if ((await writeTarget(file)) !== target)
        throw changed(file);
}
async function sourceStillCurrent(file, target, source, before) {
    await assertWriteTarget(file, target);
    // This is a best-effort check for writers that don't take our lock, such as
    // an editor. The check and rename are not an atomic compare-and-swap.
    try {
        if ((await SettingsFs.readFile(target, 'utf8')) !== source)
            return false;
    }
    catch {
        // Re-read and validate under the lock rather than publish without a check.
        return false;
    }
    const now = await targetMetadata(target);
    return (now !== undefined &&
        now.dev === before.dev &&
        now.ino === before.ino &&
        now.mode === before.mode &&
        now.size === before.size &&
        now.mtimeMs === before.mtimeMs &&
        now.ctimeMs === before.ctimeMs);
}
function editSource(definition, source, missing, edits, context) {
    const parsed = parseSettings(source);
    if (!parsed.parseable || parsed.hasDuplicates) {
        throw new SettingsRefusal('settings-unparseable', 'Settings must be an object without duplicate keys');
    }
    const version = parsed.value.schema_version;
    if (Number.isInteger(version) && version > 1) {
        throw new SettingsRefusal('settings-newer-version', 'Settings were written by a newer version');
    }
    if (typeof edits === 'function') {
        const planned = edits(deepFreeze(missing
            ? { status: 'missing' }
            : { status: 'ready', document: structuredClone(parsed.value) }));
        if (planned !== null &&
            (typeof planned === 'object' || typeof planned === 'function') &&
            'then' in planned &&
            typeof planned.then === 'function') {
            throw new SettingsRefusal('settings-invalid-value', 'Settings update plans must be synchronous');
        }
        edits = planned;
    }
    if (!parsed.tree) {
        source = `${parsed.hasBom ? '\uFEFF' : ''}// ${definition.plugin} settings\n{\n  "schema_version": 1\n}\n`;
    }
    return applySettingsEdits(definition, source, edits, context);
}
async function updateUnderLock(definition, options, target, lock, edits, context) {
    for (const retry of [false, true]) {
        await assertWriteTarget(options.file, target);
        // Snapshot the file before reading so a rename during the read can't make
        // us associate old bytes with the replacement's identity or mode.
        const before = await targetMetadata(target);
        let source;
        let missing = false;
        try {
            source = await SettingsFs.readFile(target, 'utf8');
        }
        catch (error) {
            if (error.code !== 'ENOENT') {
                unavailable(target, error);
            }
            // Do not recreate a file another writer deleted while we were editing.
            if (retry)
                throw changed(target);
            if (before)
                continue;
            if (!options.createMissing)
                unavailable(target, error);
            missing = true;
            source = '';
        }
        if (!missing && !before)
            continue;
        const edited = editSource(definition, source, missing, edits, context);
        const checkSource = before && (() => sourceStillCurrent(options.file, target, source, before));
        if (edited.outcome === 'unchanged') {
            if (checkSource && !(await checkSource()))
                continue;
            return { outcome: 'unchanged' };
        }
        const result = await writeSettings({
            target,
            text: edited.text,
            hasBom: edited.hasBom,
            existingMode: before?.mode,
            sourceStillCurrent: checkSource,
            lock,
            logger: options.log,
        });
        if (result.outcome === 'updated')
            return { outcome: 'updated' };
    }
    throw changed(target);
}
/** Lock the canonical user file so symlink aliases serialize the same edits. */
export async function updateSettings(definition, options, edits, context) {
    if (options.separateInstall) {
        throw new SettingsRefusal('settings-unavailable', 'Settings are unavailable for a separate install');
    }
    const folder = dirname(options.file);
    try {
        if (!options.createMissing)
            await SettingsFs.stat(folder);
        else if (process.platform === 'win32')
            await ensurePrivateDirectory(folder);
        else
            await SettingsFs.mkdir(folder, { recursive: true, mode: 0o700 });
    }
    catch (error) {
        unavailable(options.file, error);
    }
    const target = await writeTarget(options.file);
    let settled;
    try {
        return await withLock(target, {
            ...SETTINGS_WRITE_LOCK,
            timeoutMs: options.lockTimeoutMs ?? SETTINGS_WRITE_LOCK.timeoutMs,
        }, async (lock) => {
            try {
                const result = await updateUnderLock(definition, options, target, lock, edits, context);
                settled = { outcome: 'fulfilled', result };
                return result;
            }
            catch (error) {
                settled = { outcome: 'rejected', error };
                throw error;
            }
        });
    }
    catch (error) {
        if (!settled)
            rethrowSettingsLockError(error, target, SETTINGS_WRITE_LOCK.name);
        // Release runs after the callback; it cannot undo a settings write or refusal.
        if (settled.outcome === 'fulfilled' || error !== settled.error) {
            try {
                options.log.warn('Settings lock release failed', { target, error });
            }
            catch {
                // A logger failure must not replace the callback's own outcome either.
            }
        }
        if (settled.outcome === 'rejected')
            throw settled.error;
        return settled.result;
    }
}
