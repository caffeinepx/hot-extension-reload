import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    computeExtensionFingerprint,
    hasMetadataChanged,
    readExtensionMetadata,
} from './fingerprint.js';
import {
    listSubdirectories,
    recursivelyDeleteDir,
    recursivelyMoveDir,
} from './fsUtils.js';
import {compileSchemasIfNeeded} from './schemaCompiler.js';

/**
 * Core on-demand hot-reload and manual-extension discovery engine.
 *
 * Pure GJS (no hard `resource:///org/gnome/shell/...` imports) so it can be
 * driven both by `extension.js` inside GNOME Shell and by headless GJS tests.
 */
export class ExtensionReloader {
    #selfUuid;
    #extensionManager;
    #injectionManager;
    #ExtensionType;
    #ExtensionState;
    #userDataDir;
    #symlinkManager;
    #settings;
    #logger;

    #isBusy = false;
    #snapshots = new Map();
    #importUriOverrides = new Map();
    #previouslyImportedUuids = new Set();

    /**
     * @param {object} deps
     * @param {string} deps.selfUuid
     * @param {object} deps.extensionManager - `Main.extensionManager`
     * @param {object} deps.injectionManager - `InjectionManager` instance
     * @param {object} deps.ExtensionType - `{SYSTEM, PER_USER}`
     * @param {object} deps.ExtensionState - GNOME Shell `ExtensionState` enum
     * @param {string} deps.userDataDir - `global.userdatadir` (`~/.local/share/gnome-shell`)
     * @param {import('./symlinkManager.js').SymlinkManager} deps.symlinkManager
     * @param {object} deps.settings - `Gio.Settings` (or compatible mock)
     * @param {Console} [deps.logger]
     */
    constructor(deps) {
        this.#selfUuid = deps.selfUuid;
        this.#extensionManager = deps.extensionManager;
        this.#injectionManager = deps.injectionManager;
        this.#ExtensionType = deps.ExtensionType;
        this.#ExtensionState = deps.ExtensionState;
        this.#userDataDir = deps.userDataDir;
        this.#symlinkManager = deps.symlinkManager;
        this.#settings = deps.settings;
        this.#logger = deps.logger ?? console;
    }

    get isBusy() {
        return this.#isBusy;
    }

    get extensionsDir() {
        return Gio.File.new_for_path(
            GLib.build_filenamev([this.#userDataDir, 'extensions']));
    }

    get updatesDir() {
        return Gio.File.new_for_path(
            GLib.build_filenamev([this.#userDataDir, 'extension-updates']));
    }

    enable() {
        this.#symlinkManager.cleanupStaleSessions();
        this.#installInitHook();
        this.snapshotAll();
    }

    disable() {
        this.#injectionManager.clear();
        this.#importUriOverrides.clear();
        this.#snapshots.clear();
    }

    #installInitHook() {
        const reloader = this;
        const ExtensionState = this.#ExtensionState;
        const proto = Object.getPrototypeOf(this.#extensionManager);

        this.#injectionManager.overrideMethod(
            proto,
            '_callExtensionInit',
            originalMethod => {
                return async function (uuid) {
                    const overrideUri = reloader.#importUriOverrides.get(uuid);
                    if (!overrideUri)
                        return originalMethod.call(this, uuid);

                    if (!this._extensionSupportsSessionMode(uuid))
                        return false;

                    const extension = this.lookup(uuid);
                    if (!extension)
                        throw new Error('Extension was not properly created. Call createExtensionObject first');

                    const dir = extension.dir;
                    const extensionJs = dir.get_child('extension.js');
                    if (!extensionJs.query_exists(null)) {
                        this.logExtensionError(uuid, new Error('Missing extension.js'));
                        return false;
                    }

                    let extensionModule;
                    let extensionState = null;

                    try {
                        extensionModule = await import(overrideUri);
                        extension.isImported = true;
                        reloader.#previouslyImportedUuids.add(uuid);
                    } catch (e) {
                        this.logExtensionError(uuid, e);
                        return false;
                    }

                    try {
                        const {metadata, path} = extension;
                        extensionState =
                            new extensionModule.default({...metadata, dir, path});
                    } catch (e) {
                        this.logExtensionError(uuid, e);
                        return false;
                    }

                    extension.stateObj = extensionState;
                    this._changeExtensionState(extension, ExtensionState.INACTIVE);
                    return true;
                };
            });
    }

    /**
     * Snapshot fingerprints for all currently installed user extensions.
     */
    snapshotAll() {
        this.#snapshots.clear();
        for (const {name: uuid, file: dir} of listSubdirectories(this.extensionsDir)) {
            if (uuid === this.#selfUuid)
                continue;
            const ext = this.#extensionManager.lookup(uuid);
            if (ext?.isImported)
                this.#previouslyImportedUuids.add(uuid);
            if (dir.get_child('metadata.json').query_exists(null))
                this.#snapshots.set(uuid, computeExtensionFingerprint(dir));
        }
    }

    /**
     * Inspect disk & ExtensionManager state without making any changes.
     *
     * @returns {{pendingUpdates: string[], modified: string[], newlyAdded: string[], removed: string[]}}
     */
    detectChanges() {
        const pendingUpdates = [];
        const pendingSet = new Set();

        for (const {name: uuid, file: dir} of listSubdirectories(this.updatesDir)) {
            if (uuid === this.#selfUuid)
                continue;
            if (!dir.get_child('metadata.json').query_exists(null))
                continue;
            pendingUpdates.push(uuid);
            pendingSet.add(uuid);
        }

        const modified = [];
        const newlyAdded = [];
        const onDiskUuids = new Set();

        for (const {name: uuid, file: dir} of listSubdirectories(this.extensionsDir)) {
            if (uuid === this.#selfUuid)
                continue;
            if (!dir.get_child('metadata.json').query_exists(null))
                continue;

            onDiskUuids.add(uuid);

            if (pendingSet.has(uuid))
                continue;

            const existing = this.#extensionManager.lookup(uuid);
            if (!existing) {
                newlyAdded.push(uuid);
                continue;
            }

            if (existing.type !== this.#ExtensionType.PER_USER)
                continue;

            const prevFp = this.#snapshots.get(uuid);
            const currFp = computeExtensionFingerprint(dir);
            const diskMeta = readExtensionMetadata(dir);

            if (
                existing.hasUpdate ||
                (prevFp !== undefined && prevFp !== currFp) ||
                hasMetadataChanged(existing.metadata, diskMeta)
            ) {
                modified.push(uuid);
            }
        }

        const removed = [];
        for (const uuid of this.#extensionManager.getUuids()) {
            if (uuid === this.#selfUuid)
                continue;
            const ext = this.#extensionManager.lookup(uuid);
            if (!ext || ext.type !== this.#ExtensionType.PER_USER)
                continue;
            if (!onDiskUuids.has(uuid) && !pendingSet.has(uuid) && !ext.dir.query_exists(null))
                removed.push(uuid);
        }

        return {pendingUpdates, modified, newlyAdded, removed};
    }

    /**
     * Return sorted list of user extensions eligible for manual force-reload.
     *
     * @returns {Array<{uuid: string, name: string, state: number}>}
     */
    listUserExtensions() {
        const list = [];
        for (const uuid of this.#extensionManager.getUuids()) {
            if (uuid === this.#selfUuid)
                continue;
            const ext = this.#extensionManager.lookup(uuid);
            if (!ext || ext.type !== this.#ExtensionType.PER_USER)
                continue;
            if (!ext.dir?.query_exists(null))
                continue;
            list.push({
                uuid,
                name: ext.metadata?.name ?? uuid,
                state: ext.state,
            });
        }
        list.sort((a, b) => a.name.localeCompare(b.name));
        return list;
    }

    /**
     * Execute the full 4-phase on-demand hot-reload & discovery workflow.
     *
     * @returns {Promise<{busy?: boolean, updated: string[], reloaded: string[], discovered: string[], removed: string[], failed: Array<{uuid: string, error: string}>}>}
     */
    async reloadAll() {
        if (this.#isBusy) {
            return {
                busy: true,
                updated: [],
                reloaded: [],
                discovered: [],
                removed: [],
                failed: [],
            };
        }

        this.#isBusy = true;
        const result = {
            updated: [],
            reloaded: [],
            discovered: [],
            removed: [],
            failed: [],
        };

        try {
            const changes = this.detectChanges();
            const autoCompile = this.#settings.get_boolean('auto-compile-schemas');
            const autoEnableNew = this.#settings.get_boolean('auto-enable-new');
            const unloadRemoved = this.#settings.get_boolean('unload-removed');

            // Phase 1: Apply pending updates from extension-updates/<uuid>
            for (const uuid of changes.pendingUpdates) {
                try {
                    await this.#applyPendingUpdate(uuid, autoCompile);
                    result.updated.push(uuid);
                } catch (e) {
                    this.#logger.error?.(`Failed to apply update for ${uuid}: ${e.message}`);
                    result.failed.push({uuid, error: e.message ?? String(e)});
                }
            }

            if (result.updated.length > 0 && listSubdirectories(this.updatesDir).length === 0) {
                if ('_updateNotified' in this.#extensionManager)
                    this.#extensionManager._updateNotified = false;
            }

            // Phase 2: Hot-reload manually modified extensions
            for (const uuid of changes.modified) {
                try {
                    await this.#hotReloadExisting(uuid, autoCompile);
                    result.reloaded.push(uuid);
                } catch (e) {
                    this.#logger.error?.(`Failed to hot-reload ${uuid}: ${e.message}`);
                    result.failed.push({uuid, error: e.message ?? String(e)});
                }
            }

            // Phase 3: Discover & load newly installed manual extensions
            for (const uuid of changes.newlyAdded) {
                try {
                    await this.#discoverAndLoadNew(uuid, autoCompile, autoEnableNew);
                    result.discovered.push(uuid);
                } catch (e) {
                    this.#logger.error?.(`Failed to load new extension ${uuid}: ${e.message}`);
                    result.failed.push({uuid, error: e.message ?? String(e)});
                }
            }

            // Phase 4: Unload manually deleted extensions
            if (unloadRemoved) {
                for (const uuid of changes.removed) {
                    try {
                        await this.#unloadRemoved(uuid);
                        result.removed.push(uuid);
                    } catch (e) {
                        this.#logger.error?.(`Failed to unload removed extension ${uuid}: ${e.message}`);
                        result.failed.push({uuid, error: e.message ?? String(e)});
                    }
                }
            }
        } finally {
            this.#isBusy = false;
        }

        return result;
    }

    /**
     * Force hot-reload a single user extension on demand.
     *
     * @param {string} uuid
     * @returns {Promise<{busy?: boolean, reloaded: string[], failed: Array<{uuid: string, error: string}>}>}
     */
    async forceReloadExtension(uuid) {
        if (this.#isBusy)
            return {busy: true, reloaded: [], failed: []};

        if (uuid === this.#selfUuid)
            return {reloaded: [], failed: [{uuid, error: 'Cannot hot-reload Hot Extension Reload itself'}]};

        this.#isBusy = true;
        try {
            const autoCompile = this.#settings.get_boolean('auto-compile-schemas');
            const stagingDir = this.updatesDir.get_child(uuid);
            if (stagingDir.query_exists(null) && stagingDir.get_child('metadata.json').query_exists(null)) {
                await this.#applyPendingUpdate(uuid, autoCompile);
            } else {
                await this.#hotReloadExisting(uuid, autoCompile);
            }
            return {reloaded: [uuid], failed: []};
        } catch (e) {
            this.#logger.error?.(`Failed to force-reload ${uuid}: ${e.message}`);
            return {reloaded: [], failed: [{uuid, error: e.message ?? String(e)}]};
        } finally {
            this.#isBusy = false;
        }
    }

    async #applyPendingUpdate(uuid, autoCompile) {
        const stagingDir = this.updatesDir.get_child(uuid);
        const targetDir = this.extensionsDir.get_child(uuid);

        const stagedMeta = readExtensionMetadata(stagingDir);
        if (!stagedMeta || stagedMeta.uuid !== uuid)
            throw new Error(`Invalid or missing metadata.json in staged update for ${uuid}`);

        const oldExt = this.#extensionManager.lookup(uuid);
        const wasImported = Boolean(
            oldExt?.isImported ||
            this.#previouslyImportedUuids.has(uuid) ||
            this.#extensionManager._unloadedExtensions?.has(uuid));

        if (oldExt) {
            if (oldExt.isImported)
                this.#previouslyImportedUuids.add(uuid);
            await this.#extensionManager.unloadExtension(oldExt);
        }

        if (targetDir.query_exists(null))
            recursivelyDeleteDir(targetDir, true);
        recursivelyMoveDir(stagingDir, targetDir);

        await this.#loadFreshExtension(uuid, targetDir, {
            autoCompile,
            useSymlink: wasImported,
        });
    }

    async #hotReloadExisting(uuid, autoCompile) {
        const oldExt = this.#extensionManager.lookup(uuid);
        if (!oldExt)
            throw new Error(`Extension ${uuid} is not currently loaded`);
        if (oldExt.type !== this.#ExtensionType.PER_USER)
            throw new Error(`Cannot hot-reload system extension ${uuid}`);

        const extDir = oldExt.dir;
        if (!extDir.query_exists(null))
            throw new Error(`Extension directory no longer exists: ${extDir.get_path()}`);

        const wasImported = Boolean(
            oldExt.isImported ||
            this.#previouslyImportedUuids.has(uuid) ||
            this.#extensionManager._unloadedExtensions?.has(uuid));

        if (oldExt.isImported)
            this.#previouslyImportedUuids.add(uuid);

        await this.#extensionManager.unloadExtension(oldExt);

        await this.#loadFreshExtension(uuid, extDir, {
            autoCompile,
            useSymlink: wasImported,
        });
    }

    async #discoverAndLoadNew(uuid, autoCompile, autoEnableNew) {
        const extDir = this.extensionsDir.get_child(uuid);
        const wasPreviouslyImported = Boolean(
            this.#previouslyImportedUuids.has(uuid) ||
            this.#extensionManager._unloadedExtensions?.has(uuid));

        const newExt = await this.#loadFreshExtension(uuid, extDir, {
            autoCompile,
            useSymlink: wasPreviouslyImported,
        });

        if (autoEnableNew && newExt && newExt.state !== this.#ExtensionState.ERROR)
            this.#extensionManager.enableExtension(uuid);
    }

    async #unloadRemoved(uuid) {
        const ext = this.#extensionManager.lookup(uuid);
        if (!ext)
            return;
        if (ext.isImported)
            this.#previouslyImportedUuids.add(uuid);
        await this.#extensionManager.unloadExtension(ext);
        this.#snapshots.delete(uuid);
    }

    async #loadFreshExtension(uuid, extDir, {autoCompile, useSymlink}) {
        if (autoCompile)
            await compileSchemasIfNeeded(extDir);

        // Clear GNOME Shell's version-mismatch reload blocker
        this.#extensionManager._unloadedExtensions?.delete(uuid);

        if (useSymlink) {
            const {entryUri} = this.#symlinkManager.createGenerationLink(uuid, extDir.get_path());
            this.#importUriOverrides.set(uuid, entryUri);
        }

        const newExt = this.#extensionManager.createExtensionObject(
            uuid, extDir, this.#ExtensionType.PER_USER);

        await this.#extensionManager.loadExtension(newExt);

        if (newExt.hasUpdate) {
            newExt.hasUpdate = false;
            this.#extensionManager.emit?.('extension-state-changed', newExt);
        }

        if (newExt.state === this.#ExtensionState.ERROR) {
            this.#snapshots.set(uuid, computeExtensionFingerprint(extDir));
            throw new Error(newExt.error || `Extension ${uuid} entered ERROR state`);
        }

        this.#snapshots.set(uuid, computeExtensionFingerprint(extDir));
        return newExt;
    }
}
