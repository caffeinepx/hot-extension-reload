import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {ensureDir, recursivelyDeleteDir} from './fsUtils.js';

function getCurrentPid() {
    try {
        const selfTarget = GLib.file_read_link('/proc/self');
        if (selfTarget && /^\d+$/.test(selfTarget))
            return selfTarget;
    } catch {
        // Fallback if /proc is unavailable
    }
    return `rnd-${GLib.uuid_string_random().slice(0, 8)}`;
}

function isPidAlive(pidStr) {
    if (!/^\d+$/.test(pidStr))
        return false;
    return GLib.file_test(`/proc/${pidStr}`, GLib.FileTest.IS_DIR);
}

/**
 * Manages per-session, per-reload symlink generations so GJS/SpiderMonkey
 * imports an extension AND its entire relative ESM dependency graph fresh
 * while preserving `/gnome-shell/extensions/<uuid>` in `import.meta.url`
 * and stack traces.
 */
export class SymlinkManager {
    #cacheBaseDir;
    #pid;
    #sessionDir;
    #generation = 0;

    /**
     * @param {object} [options]
     * @param {string} [options.cacheBaseDir]
     * @param {string} [options.pid]
     */
    constructor(options = {}) {
        this.#cacheBaseDir = options.cacheBaseDir ??
            GLib.build_filenamev([GLib.get_user_cache_dir(), 'hot-extension-reload']);
        this.#pid = options.pid ?? getCurrentPid();
        this.#sessionDir = GLib.build_filenamev([this.#cacheBaseDir, `session-${this.#pid}`]);
    }

    get cacheBaseDir() {
        return this.#cacheBaseDir;
    }

    get sessionDir() {
        return this.#sessionDir;
    }

    /**
     * Substring present in all stack frames originating from hot-reloaded modules.
     */
    get cacheMarker() {
        return `${GLib.path_get_basename(this.#cacheBaseDir)}/session-`;
    }

    /**
     * Remove stale `session-*` directories belonging to dead GNOME Shell PIDs.
     * Never deletes the active session's symlinks so already hot-reloaded
     * extensions can still execute lazy dynamic imports later.
     */
    cleanupStaleSessions() {
        const baseFile = Gio.File.new_for_path(this.#cacheBaseDir);
        let fileEnum;
        try {
            fileEnum = baseFile.enumerate_children(
                'standard::name,standard::type',
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                null);
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                return 0;
            throw e;
        }

        let cleaned = 0;
        let info;
        while ((info = fileEnum.next_file(null)) !== null) {
            const name = info.get_name();
            if (!name.startsWith('session-'))
                continue;
            const pidStr = name.slice('session-'.length);
            if (pidStr === this.#pid)
                continue;
            if (isPidAlive(pidStr))
                continue;

            try {
                recursivelyDeleteDir(fileEnum.get_child(info), true);
                cleaned++;
            } catch {
                // Best-effort cleanup
            }
        }
        fileEnum.close(null);
        return cleaned;
    }

    /**
     * Create a fresh symlink generation pointing to `realDirPath`.
     *
     * Path structure:
     *   <sessionDir>/r<N>/gnome-shell/extensions/<uuid> -> <realDirPath>
     *
     * @param {string} uuid
     * @param {string} realDirPath
     * @returns {{generation: number, linkDir: string, entryFile: Gio.File, entryUri: string}}
     */
    createGenerationLink(uuid, realDirPath) {
        this.#generation++;
        const genName = `r${this.#generation}`;
        const extensionsParent = GLib.build_filenamev([
            this.#sessionDir,
            genName,
            'gnome-shell',
            'extensions',
        ]);
        ensureDir(extensionsParent);

        const linkDir = GLib.build_filenamev([extensionsParent, uuid]);
        const linkFile = Gio.File.new_for_path(linkDir);
        if (linkFile.query_exists(null))
            linkFile.delete(null);

        linkFile.make_symbolic_link(realDirPath, null);

        const entryFile = linkFile.get_child('extension.js');
        return {
            generation: this.#generation,
            linkDir,
            entryFile,
            entryUri: entryFile.get_uri(),
        };
    }
}
