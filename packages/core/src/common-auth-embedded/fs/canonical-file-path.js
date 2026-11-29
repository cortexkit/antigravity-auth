import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
const maxSymlinkHops = 40;
// Same shape as Node's realpath ELOOP, so callers that branch on `code` keep working.
function symlinkLoop(file) {
    return Object.assign(new Error(`ELOOP: too many symbolic links encountered, realpath '${file}'`), { code: 'ELOOP', syscall: 'realpath', path: file });
}
function linkTarget(parent, link) {
    // Windows needs resolve for drive- and root-relative paths. On POSIX, join
    // would erase '..' before we can find the directory it actually refers to.
    if (process.platform === 'win32')
        return resolve(parent, link);
    if (isAbsolute(link))
        return link;
    return `${parent.endsWith(sep) ? parent : parent + sep}${link}`;
}
function parentAndName(target) {
    const name = basename(target);
    if (process.platform !== 'win32' && name === '..')
        return { parent: target, name: '' };
    return { parent: dirname(target), name };
}
function posixParentWalk(parent) {
    if (process.platform === 'win32' || !/(?:^|\/)\.\.(?:\/|$)/.test(parent))
        return undefined;
    // Some runtimes collapse `alias/..` before looking up `alias`. Follow each
    // directory link first, so `..` climbs from its target and cannot skip a
    // missing directory. The walk stops at the parent, not the file being replaced.
    const pending = parent.split('/').reverse();
    let directory = isAbsolute(parent) ? '/' : process.cwd();
    return {
        next() {
            while (pending.length > 0) {
                const part = pending.pop();
                if (!part || part === '.')
                    continue;
                if (part === '..')
                    directory = dirname(directory);
                else
                    return join(directory, part);
            }
            return undefined;
        },
        enter(path, stats) {
            if (!stats.isDirectory())
                throw Object.assign(new Error(`ENOTDIR: not a directory, realpath '${path}'`), { code: 'ENOTDIR', syscall: 'realpath', path });
            directory = path;
        },
        follow(link) {
            if (isAbsolute(link))
                directory = '/';
            pending.push(...link.split('/').reverse());
        },
        get directory() {
            return directory;
        },
    };
}
function symlinkBudget(file) {
    let hops = 0;
    return () => {
        if (++hops > maxSymlinkHops)
            throw symlinkLoop(file);
    };
}
/**
 * Canonical path of a file that other processes may replace by write-and-rename.
 *
 * On Linux, Bun's realpath on such a file can answer "<file> (deleted)" (Bun
 * 1.3) or ENOENT (Bun 1.4) during the rename. So this resolves the folder with
 * realpath and appends the name, then follows file links with readlink. On
 * POSIX, a parent containing `..` is walked before calling realpath. A missing
 * file resolves to its would-be path; a dangling link or a loop throws. Pass
 * `node:fs/promises` (or a test double).
 */
export async function canonicalFilePath(file, fs) {
    let target = file;
    const countHop = symlinkBudget(file);
    for (let followedFileLink = false;; followedFileLink = true) {
        const { parent, name } = parentAndName(target);
        const walk = posixParentWalk(parent);
        if (walk) {
            for (let path = walk.next(); path !== undefined; path = walk.next()) {
                const stats = await fs.lstat(path);
                if (stats.isSymbolicLink()) {
                    countHop();
                    walk.follow(await fs.readlink(path));
                }
                else
                    walk.enter(path, stats);
            }
        }
        target = join(await fs.realpath(walk?.directory ?? parent), name);
        let isSymlink;
        try {
            isSymlink = (await fs.lstat(target)).isSymbolicLink();
        }
        catch (error) {
            if (error.code === 'ENOENT' &&
                !followedFileLink)
                return target;
            throw error;
        }
        if (!isSymlink)
            return target;
        countHop();
        target = linkTarget(dirname(target), await fs.readlink(target));
    }
}
/** Synchronous counterpart of canonicalFilePath; pass `node:fs`. */
export function canonicalFilePathSync(file, fs) {
    // Prefer the OS on POSIX: Node's JavaScript fallback can also collapse '..'
    // inside a directory link's stored target, even when the input has no '..'.
    const realpath = process.platform === 'win32'
        ? fs.realpathSync
        : (fs.realpathSync.native ?? fs.realpathSync);
    let target = file;
    const countHop = symlinkBudget(file);
    for (let followedFileLink = false;; followedFileLink = true) {
        const { parent, name } = parentAndName(target);
        const walk = posixParentWalk(parent);
        if (walk) {
            for (let path = walk.next(); path !== undefined; path = walk.next()) {
                const stats = fs.lstatSync(path);
                if (stats.isSymbolicLink()) {
                    countHop();
                    walk.follow(fs.readlinkSync(path));
                }
                else
                    walk.enter(path, stats);
            }
        }
        target = join(realpath(walk?.directory ?? parent), name);
        let isSymlink;
        try {
            isSymlink = fs.lstatSync(target).isSymbolicLink();
        }
        catch (error) {
            if (error.code === 'ENOENT' &&
                !followedFileLink)
                return target;
            throw error;
        }
        if (!isSymlink)
            return target;
        countHop();
        target = linkTarget(dirname(target), fs.readlinkSync(target));
    }
}
