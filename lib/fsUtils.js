import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const decoder = new TextDecoder('utf-8');

/**
 * Recursively delete a directory without following symlinks.
 *
 * @param {Gio.File} dir
 * @param {boolean} [deleteParent=true]
 */
export function recursivelyDeleteDir(dir, deleteParent = true) {
    let fileEnum;
    try {
        fileEnum = dir.enumerate_children(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            null);
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            return;
        throw e;
    }

    let info;
    while ((info = fileEnum.next_file(null)) !== null) {
        const child = fileEnum.get_child(info);
        const type = info.get_file_type();
        if (type === Gio.FileType.DIRECTORY)
            recursivelyDeleteDir(child, true);
        else
            child.delete(null);
    }
    fileEnum.close(null);

    if (deleteParent) {
        try {
            dir.delete(null);
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                throw e;
        }
    }
}

/**
 * Recursively move a directory to a destination path.
 * Uses atomic rename when possible, falling back to recursive copy+delete.
 *
 * @param {Gio.File} srcDir
 * @param {Gio.File} destDir
 */
export function recursivelyMoveDir(srcDir, destDir) {
    const destParent = destDir.get_parent();
    if (destParent && !destParent.query_exists(null))
        destParent.make_directory_with_parents(null);

    if (!destDir.query_exists(null)) {
        try {
            srcDir.move(destDir, Gio.FileCopyFlags.NO_FALLBACK_FOR_MOVE, null, null);
            return;
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_SUPPORTED) &&
                !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.WOULD_MERGE))
                throw e;
        }
    }

    if (!destDir.query_exists(null))
        destDir.make_directory_with_parents(null);

    const fileEnum = srcDir.enumerate_children(
        'standard::name,standard::type',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
        null);

    let info;
    while ((info = fileEnum.next_file(null)) !== null) {
        const srcChild = fileEnum.get_child(info);
        const destChild = destDir.get_child(info.get_name());
        const type = info.get_file_type();

        if (type === Gio.FileType.DIRECTORY) {
            recursivelyMoveDir(srcChild, destChild);
        } else {
            if (destChild.query_exists(null))
                destChild.delete(null);
            srcChild.move(
                destChild,
                Gio.FileCopyFlags.OVERWRITE | Gio.FileCopyFlags.NOFOLLOW_SYMLINKS,
                null,
                null);
        }
    }
    fileEnum.close(null);

    recursivelyDeleteDir(srcDir, true);
}

/**
 * List immediate non-hidden child directories of `parentDir` (following symlinks to dirs).
 *
 * @param {Gio.File} parentDir
 * @returns {Array<{name: string, file: Gio.File}>}
 */
export function listSubdirectories(parentDir) {
    const results = [];
    let fileEnum;
    try {
        fileEnum = parentDir.enumerate_children(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE,
            null);
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            return results;
        throw e;
    }

    let info;
    while ((info = fileEnum.next_file(null)) !== null) {
        const name = info.get_name();
        if (name.startsWith('.'))
            continue;
        if (info.get_file_type() !== Gio.FileType.DIRECTORY)
            continue;
        results.push({name, file: fileEnum.get_child(info)});
    }
    fileEnum.close(null);
    results.sort((a, b) => a.name.localeCompare(b.name));
    return results;
}

/**
 * Read and parse a UTF-8 JSON file. Returns null if missing or invalid.
 *
 * @param {Gio.File} file
 * @returns {object|null}
 */
export function readJsonFile(file) {
    try {
        const [ok, bytes] = file.load_contents(null);
        if (!ok)
            return null;
        return JSON.parse(decoder.decode(bytes));
    } catch {
        return null;
    }
}

/**
 * Ensure directory exists with 0755 permissions.
 *
 * @param {string} path
 */
export function ensureDir(path) {
    if (GLib.mkdir_with_parents(path, 0o755) !== 0)
        throw new Error(`Failed to create directory: ${path}`);
}
