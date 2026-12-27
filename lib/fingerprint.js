import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {readJsonFile} from './fsUtils.js';

const TRACKED_EXTENSIONS = new Set([
    '.js',
    '.mjs',
    '.json',
    '.css',
    '.xml',
    '.compiled',
    '.gresource',
    '.ui',
    '.svg',
    '.png',
    '.mo',
]);

const IGNORED_DIRS = new Set([
    '.git',
    'node_modules',
    '__pycache__',
    '.cache',
]);

const MAX_DEPTH = 10;

function isTrackedFile(name) {
    const dot = name.lastIndexOf('.');
    if (dot === -1)
        return false;
    return TRACKED_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

/**
 * Recursively collect file metadata records for fingerprinting.
 * Uses `id::file` (device+inode) to avoid symlink cycles.
 *
 * @param {Gio.File} dir
 * @param {string} prefix
 * @param {number} depth
 * @param {Set<string>} visitedDirs
 * @param {string[]} records
 */
function walkDirectory(dir, prefix, depth, visitedDirs, records) {
    if (depth > MAX_DEPTH)
        return;

    let dirInfo;
    try {
        dirInfo = dir.query_info('id::file', Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        return;
    }

    const dirId = dirInfo.get_attribute_string('id::file');
    if (dirId) {
        if (visitedDirs.has(dirId))
            return;
        visitedDirs.add(dirId);
    }

    let fileEnum;
    try {
        fileEnum = dir.enumerate_children(
            'standard::name,standard::type,standard::size,time::modified,time::modified-usec',
            Gio.FileQueryInfoFlags.NONE,
            null);
    } catch {
        return;
    }

    let info;
    while ((info = fileEnum.next_file(null)) !== null) {
        const name = info.get_name();
        const type = info.get_file_type();
        const relPath = prefix ? `${prefix}/${name}` : name;

        if (type === Gio.FileType.DIRECTORY) {
            if (name.startsWith('.') || IGNORED_DIRS.has(name))
                continue;
            walkDirectory(fileEnum.get_child(info), relPath, depth + 1, visitedDirs, records);
        } else if (type === Gio.FileType.REGULAR) {
            if (!isTrackedFile(name))
                continue;
            const size = info.get_size();
            const mtime = info.get_attribute_uint64('time::modified');
            const mtimeUsec = info.get_attribute_uint32('time::modified-usec');
            records.push(`${relPath}|${size}|${mtime}.${mtimeUsec}`);
        }
    }
    fileEnum.close(null);
}

/**
 * Compute a deterministic SHA-256 fingerprint of an extension directory's
 * tracked files (path + size + mtime).
 *
 * @param {Gio.File} extDir
 * @returns {string}
 */
export function computeExtensionFingerprint(extDir) {
    const records = [];
    const visitedDirs = new Set();
    walkDirectory(extDir, '', 0, visitedDirs, records);
    records.sort();

    const checksum = new GLib.Checksum(GLib.ChecksumType.SHA256);
    for (const rec of records)
        checksum.update(`${rec}\n`);
    return checksum.get_string();
}

/**
 * Read on-disk `metadata.json` for an extension directory.
 *
 * @param {Gio.File} extDir
 * @returns {object|null}
 */
export function readExtensionMetadata(extDir) {
    return readJsonFile(extDir.get_child('metadata.json'));
}

/**
 * Check if on-disk metadata differs from loaded metadata in a way that
 * indicates an extension was updated on disk (even before our snapshot ran).
 *
 * @param {object|null} loadedMeta
 * @param {object|null} diskMeta
 * @returns {boolean}
 */
export function hasMetadataChanged(loadedMeta, diskMeta) {
    if (!loadedMeta || !diskMeta)
        return false;

    if (loadedMeta.version !== diskMeta.version)
        return true;

    if ((loadedMeta['version-name'] ?? null) !== (diskMeta['version-name'] ?? null))
        return true;

    const loadedShell = JSON.stringify(loadedMeta['shell-version'] ?? []);
    const diskShell = JSON.stringify(diskMeta['shell-version'] ?? []);
    return loadedShell !== diskShell;
}
