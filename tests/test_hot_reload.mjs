import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {
    computeExtensionFingerprint,
    hasMetadataChanged,
    readExtensionMetadata,
} from '../lib/fingerprint.js';
import {
    ensureDir,
    recursivelyDeleteDir,
} from '../lib/fsUtils.js';
import {GTypePatcher} from '../lib/gtypePatcher.js';
import {ExtensionReloader} from '../lib/reloader.js';
import {
    compileSchemasIfNeeded,
    needsSchemaCompilation,
} from '../lib/schemaCompiler.js';
import {SymlinkManager} from '../lib/symlinkManager.js';

// Match GNOME Shell's real environment setting
GObject.gtypeNameBasedOnJSPath = true;

const ExtensionType = {SYSTEM: 1, PER_USER: 2};
const ExtensionState = {
    ACTIVE: 1,
    INACTIVE: 2,
    ERROR: 3,
    OUT_OF_DATE: 4,
    DOWNLOADING: 5,
    INITIALIZED: 6,
    DEACTIVATING: 7,
    ACTIVATING: 8,
    UNINSTALLED: 99,
};

let passed = 0;
let failed = 0;

function assert(cond, msg) {
    if (!cond)
        throw new Error(`Assertion failed: ${msg}`);
}

function assertEqual(actual, expected, msg) {
    if (actual !== expected)
        throw new Error(`Assertion failed (${msg}): expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function test(name, fn) {
    try {
        await fn();
        passed++;
        print(`  [PASS] ${name}`);
    } catch (e) {
        failed++;
        printerr(`  [FAIL] ${name}: ${e.message}\n${e.stack ?? ''}`);
    }
}

function writeText(path, text) {
    ensureDir(GLib.path_get_dirname(path));
    const file = Gio.File.new_for_path(path);
    file.replace_contents(text, null, false, Gio.FileCreateFlags.NONE, null);
}

class MockInjectionManager {
    #saved = new Map();

    overrideMethod(proto, name, createOverride) {
        const orig = proto[name];
        this.#saved.set(`${name}`, {proto, name, orig});
        proto[name] = createOverride(orig);
    }

    clear() {
        for (const {proto, name, orig} of this.#saved.values())
            proto[name] = orig;
        this.#saved.clear();
    }
}

class MockSettings {
    #map;
    constructor(initial = {}) {
        this.#map = new Map(Object.entries({
            'auto-compile-schemas': true,
            'auto-enable-new': false,
            'unload-removed': true,
            ...initial,
        }));
    }

    get_boolean(key) {
        return Boolean(this.#map.get(key));
    }

    set_boolean(key, val) {
        this.#map.set(key, Boolean(val));
    }
}

/**
 * Realistic mock matching GNOME Shell 51's ExtensionManager lifecycle
 * (extensionSystem.js lines 397-541).
 */
class MockExtensionManager {
    constructor() {
        this._extensions = new Map();
        this._unloadedExtensions = new Map();
        this._enabledExtensions = [];
        this._updateNotified = false;
        this.events = [];
    }

    lookup(uuid) {
        return this._extensions.get(uuid);
    }

    getUuids() {
        return [...this._extensions.keys()];
    }

    emit(signal, ext) {
        this.events.push({signal, uuid: ext.uuid, state: ext.state, hasUpdate: ext.hasUpdate});
    }

    _extensionSupportsSessionMode(uuid) {
        return this._extensions.has(uuid);
    }

    _changeExtensionState(ext, newState) {
        ext.state = newState;
        this.emit('extension-state-changed', ext);
    }

    logExtensionError(uuid, error) {
        const ext = this.lookup(uuid);
        if (!ext)
            return;
        ext.error = error.message ?? String(error);
        ext.state = ExtensionState.ERROR;
        this.emit('extension-state-changed', ext);
    }

    createExtensionObject(uuid, dir, type) {
        const metadata = readExtensionMetadata(dir);
        if (!metadata || metadata.uuid !== uuid)
            throw new Error(`Invalid metadata.json for ${uuid}`);
        const extension = {
            metadata,
            uuid,
            type,
            dir,
            path: dir.get_path(),
            error: '',
            hasPrefs: dir.get_child('prefs.js').query_exists(null),
            enabled: this._enabledExtensions.includes(uuid),
            hasUpdate: false,
            canChange: true,
            sessionModes: metadata['session-modes'] ?? ['user'],
            state: ExtensionState.INITIALIZED,
            isImported: false,
            stateObj: null,
        };
        this._extensions.set(uuid, extension);
        return extension;
    }

    _canLoad(extension) {
        if (!this._unloadedExtensions.has(extension.uuid))
            return true;
        return extension.metadata.version === this._unloadedExtensions.get(extension.uuid);
    }

    async _callExtensionInit(uuid) {
        const extension = this.lookup(uuid);
        const dir = extension.dir;
        const extensionJs = dir.get_child('extension.js');
        if (!extensionJs.query_exists(null)) {
            this.logExtensionError(uuid, new Error('Missing extension.js'));
            return false;
        }
        try {
            const mod = await import(extensionJs.get_uri());
            extension.isImported = true;
            extension.stateObj = new mod.default({...extension.metadata, dir, path: extension.path});
            this._changeExtensionState(extension, ExtensionState.INACTIVE);
            return true;
        } catch (e) {
            this.logExtensionError(uuid, e);
            return false;
        }
    }

    async loadExtension(extension) {
        const {uuid} = extension;
        extension.state = ExtensionState.ERROR;
        if (!this._canLoad(extension)) {
            this.logExtensionError(uuid, new Error(
                'A different version was loaded previously. You need to log out for changes to take effect.'));
            return;
        }
        const enabled = this._enabledExtensions.includes(uuid);
        if (enabled) {
            if (!await this._callExtensionInit(uuid))
                return;
            if (extension.state === ExtensionState.INACTIVE) {
                try {
                    await extension.stateObj.enable();
                    this._changeExtensionState(extension, ExtensionState.ACTIVE);
                } catch (e) {
                    this.logExtensionError(uuid, e);
                    return;
                }
            }
        } else {
            extension.state = ExtensionState.INITIALIZED;
        }
        this._unloadedExtensions.delete(uuid);
        this.emit('extension-state-changed', extension);
    }

    async unloadExtension(extension) {
        const {uuid, type} = extension;
        if (extension.state === ExtensionState.ACTIVE && extension.stateObj) {
            extension.stateObj.disable();
            this._changeExtensionState(extension, ExtensionState.INACTIVE);
        }
        this._changeExtensionState(extension, ExtensionState.UNINSTALLED);
        if (type === ExtensionType.PER_USER && extension.isImported)
            this._unloadedExtensions.set(uuid, extension.metadata.version);
        this._extensions.delete(uuid);
        return true;
    }

    enableExtension(uuid) {
        if (!this._extensions.has(uuid))
            return false;
        if (!this._enabledExtensions.includes(uuid))
            this._enabledExtensions.push(uuid);
        const ext = this.lookup(uuid);
        ext.enabled = true;
        return true;
    }
}

function createSampleExtension(dirPath, uuid, version, tag) {
    const safeId = uuid.replace(/[^a-zA-Z0-9]/g, '_');
    const helperClassName = `HelperWidget_${safeId}`;

    writeText(`${dirPath}/metadata.json`, JSON.stringify({
        uuid,
        name: `Sample ${uuid}`,
        description: 'Test extension',
        'shell-version': ['51'],
        version,
    }, null, 2));

    writeText(`${dirPath}/lib/helper.js`, `
import GObject from 'gi://GObject';

export const HELPER_TAG = ${JSON.stringify(tag)};

export const HelperWidget = GObject.registerClass(
class ${helperClassName} extends GObject.Object {
    getTag() {
        return HELPER_TAG;
    }
});
`);

    writeText(`${dirPath}/extension.js`, `
import GObject from 'gi://GObject';
import {HELPER_TAG, HelperWidget} from './lib/helper.js';

const ExplicitObj = GObject.registerClass({
    GTypeName: ${JSON.stringify(`SampleExplicit_${safeId}`)},
}, class ExplicitObj_${safeId} extends GObject.Object {
    getVersion() {
        return ${JSON.stringify(`${version}:${tag}`)};
    }
});

export default class SampleExtension {
    constructor(metadata) {
        this.metadata = metadata;
        this.dir = metadata.dir;
        this.path = metadata.path;
        this.enabledCount = 0;
        this.disabledCount = 0;
        this.moduleUrl = import.meta.url;
        this.helperTag = HELPER_TAG;
    }

    enable() {
        this.enabledCount++;
        this.widget = new HelperWidget();
        this.explicit = new ExplicitObj();
        this.liveValue = this.widget.getTag() + '|' + this.explicit.getVersion();
    }

    disable() {
        this.disabledCount++;
        this.widget = null;
        this.explicit = null;
    }
}
`);
}

function createSampleSchema(dirPath, schemaId) {
    writeText(`${dirPath}/schemas/${schemaId}.gschema.xml`, `<?xml version="1.0" encoding="UTF-8"?>
<schemalist>
  <schema id="${schemaId}" path="/org/gnome/shell/extensions/test/">
    <key name="enabled" type="b">
      <default>true</default>
    </key>
  </schema>
</schemalist>
`);
}

// ============================================================
// Run Test Suite
// ============================================================
const tmpRoot = GLib.dir_make_tmp('hot-ext-reload-tests-XXXXXX');

try {
    print('Running Hot Extension Reload test suite...');

    await test('SymlinkManager cleans dead sessions and keeps active session', async () => {
        const cacheBase = `${tmpRoot}/cache-test`;
        ensureDir(`${cacheBase}/session-99999999/r1`);
        const mgr = new SymlinkManager({cacheBaseDir: cacheBase});
        const realExt = `${tmpRoot}/dummy-real`;
        ensureDir(realExt);

        const link = mgr.createGenerationLink('alpha@test', realExt);
        assert(link.entryUri.includes('/gnome-shell/extensions/alpha@test/extension.js'),
            `Expected /gnome-shell/extensions/<uuid> in URI, got ${link.entryUri}`);

        const cleaned = mgr.cleanupStaleSessions();
        assertEqual(cleaned, 1, 'should clean dead session-99999999');
        assert(!GLib.file_test(`${cacheBase}/session-99999999`, GLib.FileTest.EXISTS), 'dead session removed');
        assert(GLib.file_test(link.linkDir, GLib.FileTest.EXISTS), 'active session preserved');
    });

    await test('Fingerprint detects file edits, additions, metadata diffs, and ignores .git', async () => {
        const dirPath = `${tmpRoot}/fp-ext`;
        createSampleExtension(dirPath, 'fp@test', 1, 'v1');
        const dir = Gio.File.new_for_path(dirPath);

        const fp1 = computeExtensionFingerprint(dir);
        writeText(`${dirPath}/.git/HEAD`, 'ref: refs/heads/main\n');
        const fpAfterGit = computeExtensionFingerprint(dir);
        assertEqual(fp1, fpAfterGit, '.git changes must be ignored');

        writeText(`${dirPath}/lib/helper.js`, '// modified content longer than before\n');
        const fpAfterEdit = computeExtensionFingerprint(dir);
        assert(fp1 !== fpAfterEdit, 'fingerprint must change on .js modification');

        const meta1 = readExtensionMetadata(dir);
        assert(!hasMetadataChanged(meta1, {...meta1}), 'identical metadata should not trigger diff');
        assert(hasMetadataChanged(meta1, {...meta1, version: 2}), 'version bump should trigger diff');
    });

    await test('SchemaCompiler compiles missing schemas and skips when up to date', async () => {
        const extPath = `${tmpRoot}/schema-ext`;
        createSampleSchema(extPath, 'org.gnome.shell.extensions.hotreloadtest');
        const extDir = Gio.File.new_for_path(extPath);

        assert(needsSchemaCompilation(extDir), 'missing gschemas.compiled should require compilation');
        const r1 = await compileSchemasIfNeeded(extDir);
        assert(r1.compiled, 'should compile schemas');
        assert(extDir.get_child('schemas').get_child('gschemas.compiled').query_exists(null),
            'gschemas.compiled should exist');

        assert(!needsSchemaCompilation(extDir), 'up-to-date schema should not recompile');
        const r2 = await compileSchemasIfNeeded(extDir);
        assert(!r2.compiled, 'second call should skip');
    });

    await test('GTypePatcher deduplicates only hot-reloaded modules, never unrelated collisions', async () => {
        const cacheBase = `${tmpRoot}/gtype-cache`;
        const mgr = new SymlinkManager({cacheBaseDir: cacheBase});
        const patcher = new GTypePatcher(mgr.cacheMarker);
        patcher.enable();

        try {
            // Unrelated duplicate registration outside cacheMarker must still throw!
            GObject.registerClass({GTypeName: 'UnrelatedCollisionTest'}, class A extends GObject.Object {});
            let threw = false;
            try {
                GObject.registerClass({GTypeName: 'UnrelatedCollisionTest'}, class B extends GObject.Object {});
            } catch (e) {
                threw = e.message.includes('already registered');
            }
            assert(threw, 'non-hot-reloaded duplicate GType should still throw');
        } finally {
            patcher.disable();
        }
    });

    await test('End-to-end 4-phase hot reload: update, modify, discover+schema, remove, re-add, force reload', async () => {
        const userDataDir = `${tmpRoot}/gnome-shell`;
        const extsDir = `${userDataDir}/extensions`;
        const updatesDir = `${userDataDir}/extension-updates`;
        const cacheBase = `${tmpRoot}/e2e-cache`;
        ensureDir(extsDir);
        ensureDir(updatesDir);

        // Pre-installed extensions at login:
        // 1) ext-upd@test (will receive a staged update in extension-updates/)
        // 2) ext-mod@test (will be edited directly on disk)
        // 3) ext-del@test (will be deleted from disk)
        // 4) self@test (must never be touched)
        // 5) sys@test (SYSTEM extension, must never be touched)
        createSampleExtension(`${extsDir}/ext-upd@test`, 'ext-upd@test', 1, 'initial-upd');
        createSampleExtension(`${extsDir}/ext-mod@test`, 'ext-mod@test', 1, 'initial-mod');
        createSampleExtension(`${extsDir}/ext-del@test`, 'ext-del@test', 1, 'initial-del');
        createSampleExtension(`${extsDir}/self@test`, 'self@test', 1, 'self');
        createSampleExtension(`${tmpRoot}/sys-ext/sys@test`, 'sys@test', 1, 'sys');

        const em = new MockExtensionManager();
        em._enabledExtensions = ['ext-upd@test', 'ext-mod@test', 'ext-del@test', 'self@test', 'sys@test'];

        for (const uuid of ['ext-upd@test', 'ext-mod@test', 'ext-del@test', 'self@test']) {
            const ext = em.createExtensionObject(
                uuid, Gio.File.new_for_path(`${extsDir}/${uuid}`), ExtensionType.PER_USER);
            await em.loadExtension(ext);
        }
        const sysExt = em.createExtensionObject(
            'sys@test', Gio.File.new_for_path(`${tmpRoot}/sys-ext/sys@test`), ExtensionType.SYSTEM);
        await em.loadExtension(sysExt);

        assertEqual(em.lookup('ext-upd@test').stateObj.liveValue, 'initial-upd|1:initial-upd', 'initial upd value');
        assertEqual(em.lookup('ext-mod@test').stateObj.liveValue, 'initial-mod|1:initial-mod', 'initial mod value');

        const symlinkManager = new SymlinkManager({cacheBaseDir: cacheBase});
        const gtypePatcher = new GTypePatcher(symlinkManager.cacheMarker);
        const injectionManager = new MockInjectionManager();
        const settings = new MockSettings();

        const reloader = new ExtensionReloader({
            selfUuid: 'self@test',
            extensionManager: em,
            injectionManager,
            ExtensionType,
            ExtensionState,
            userDataDir,
            symlinkManager,
            settings,
        });

        gtypePatcher.enable();
        reloader.enable();

        try {
            // Simulate changes on disk:
            // Phase 1: Staged update for ext-upd@test (version 2 + new submodule + new schema)
            createSampleExtension(`${updatesDir}/ext-upd@test`, 'ext-upd@test', 2, 'updated-v2');
            createSampleSchema(`${updatesDir}/ext-upd@test`, 'org.gnome.shell.extensions.extupd');
            em.lookup('ext-upd@test').hasUpdate = true;
            em._updateNotified = true;

            // Phase 2: Manual overwrite of ext-mod@test (same version, edited submodule + extension.js)
            createSampleExtension(`${extsDir}/ext-mod@test`, 'ext-mod@test', 1, 'edited-live-v1b');

            // Phase 3: Brand new manual extension copied into extensions/ (with uncompiled schema!)
            createSampleExtension(`${extsDir}/ext-new@test`, 'ext-new@test', 1, 'brand-new');
            createSampleSchema(`${extsDir}/ext-new@test`, 'org.gnome.shell.extensions.extnew');

            // Phase 4: Manually deleted extension
            recursivelyDeleteDir(Gio.File.new_for_path(`${extsDir}/ext-del@test`), true);

            // Also edit self@test to verify self is completely ignored
            createSampleExtension(`${extsDir}/self@test`, 'self@test', 2, 'self-edited');

            const detected = reloader.detectChanges();
            assertEqual(detected.pendingUpdates.join(','), 'ext-upd@test', 'detect pending update');
            assertEqual(detected.modified.join(','), 'ext-mod@test', 'detect modified ext');
            assertEqual(detected.newlyAdded.join(','), 'ext-new@test', 'detect newly added ext');
            assertEqual(detected.removed.join(','), 'ext-del@test', 'detect removed ext');

            const res = await reloader.reloadAll();
            assertEqual(res.failed.length, 0, `expected 0 failures, got ${JSON.stringify(res.failed)}`);
            assertEqual(res.updated.join(','), 'ext-upd@test', 'updated list');
            assertEqual(res.reloaded.join(','), 'ext-mod@test', 'reloaded list');
            assertEqual(res.discovered.join(','), 'ext-new@test', 'discovered list');
            assertEqual(res.removed.join(','), 'ext-del@test', 'removed list');

            // Verify Phase 1 results
            const updExt = em.lookup('ext-upd@test');
            assertEqual(updExt.state, ExtensionState.ACTIVE, 'ext-upd active');
            assertEqual(updExt.metadata.version, 2, 'ext-upd version bumped to 2');
            assertEqual(updExt.hasUpdate, false, 'hasUpdate cleared');
            assertEqual(em._updateNotified, false, '_updateNotified reset');
            assertEqual(updExt.stateObj.liveValue, 'updated-v2|2:updated-v2', 'ext-upd runs new code + submodule');
            assertEqual(updExt.path, `${extsDir}/ext-upd@test`, 'real path preserved');
            assert(updExt.stateObj.moduleUrl.includes('/gnome-shell/extensions/ext-upd@test/extension.js'),
                'import.meta.url preserves /gnome-shell/extensions/<uuid>');
            assert(Gio.File.new_for_path(`${extsDir}/ext-upd@test/schemas/gschemas.compiled`).query_exists(null),
                'ext-upd schema compiled');
            assert(!Gio.File.new_for_path(`${updatesDir}/ext-upd@test`).query_exists(null),
                'staging dir cleaned up');

            // Verify Phase 2 results
            const modExt = em.lookup('ext-mod@test');
            assertEqual(modExt.state, ExtensionState.ACTIVE, 'ext-mod active');
            assertEqual(modExt.stateObj.liveValue, 'edited-live-v1b|1:edited-live-v1b',
                'ext-mod runs updated submodule + extension.js');

            // Verify Phase 3 results (auto-enable-new is false -> INITIALIZED, ready to toggle)
            const newExt = em.lookup('ext-new@test');
            assert(newExt !== undefined, 'ext-new registered');
            assertEqual(newExt.state, ExtensionState.INITIALIZED, 'ext-new initialized but not auto-enabled');
            assert(Gio.File.new_for_path(`${extsDir}/ext-new@test/schemas/gschemas.compiled`).query_exists(null),
                'ext-new schema auto-compiled');

            // Verify Phase 4 results
            assertEqual(em.lookup('ext-del@test'), undefined, 'ext-del unloaded');

            // Second trigger with no changes should be a clean no-op
            const resNoop = await reloader.reloadAll();
            assertEqual(resNoop.updated.length + resNoop.reloaded.length + resNoop.discovered.length + resNoop.removed.length, 0,
                'second reloadAll should be a no-op');

            // Test 2nd consecutive reload + forceReloadExtension on ext-mod@test (Gen 2!)
            createSampleExtension(`${extsDir}/ext-mod@test`, 'ext-mod@test', 3, 'third-gen');
            const forceRes = await reloader.forceReloadExtension('ext-mod@test');
            assertEqual(forceRes.failed.length, 0, 'force reload succeeded');
            assertEqual(em.lookup('ext-mod@test').stateObj.liveValue, 'third-gen|3:third-gen',
                '3rd generation submodule + GObject class loaded cleanly');

            // Test re-adding previously deleted ext-del@test with new code!
            createSampleExtension(`${extsDir}/ext-del@test`, 'ext-del@test', 5, 'reborn-v5');
            const resReborn = await reloader.reloadAll();
            assertEqual(resReborn.discovered.join(','), 'ext-del@test', 'reborn ext discovered');
            assertEqual(em.lookup('ext-del@test').state, ExtensionState.ACTIVE, 'reborn ext active again');
            assertEqual(em.lookup('ext-del@test').stateObj.liveValue, 'reborn-v5|5:reborn-v5',
                'reborn ext bypassed old ESM cache via symlink');

            // Self force-reload must be refused
            const selfRes = await reloader.forceReloadExtension('self@test');
            assertEqual(selfRes.failed.length, 1, 'self reload refused');
        } finally {
            reloader.disable();
            gtypePatcher.disable();
        }
    });

    await test('Per-extension error isolation keeps batch reload running', async () => {
        const userDataDir = `${tmpRoot}/err-gnome-shell`;
        const extsDir = `${userDataDir}/extensions`;
        ensureDir(extsDir);

        const em = new MockExtensionManager();
        const symlinkManager = new SymlinkManager({cacheBaseDir: `${tmpRoot}/err-cache`});
        const gtypePatcher = new GTypePatcher(symlinkManager.cacheMarker);
        const injectionManager = new MockInjectionManager();
        const settings = new MockSettings({'auto-enable-new': true});

        const reloader = new ExtensionReloader({
            selfUuid: 'self@test',
            extensionManager: em,
            injectionManager,
            ExtensionType,
            ExtensionState,
            userDataDir,
            symlinkManager,
            settings,
            logger: {error() {}, log() {}, warn() {}},
        });

        gtypePatcher.enable();
        reloader.enable();
        try {
            // Broken extension (missing extension.js, invalid metadata uuid mismatch)
            writeText(`${extsDir}/broken@test/metadata.json`, JSON.stringify({
                uuid: 'wrong-uuid@test',
                name: 'Broken',
                description: 'Broken',
                'shell-version': ['51'],
            }));
            // Good extension
            createSampleExtension(`${extsDir}/good@test`, 'good@test', 1, 'good-v1');

            const res = await reloader.reloadAll();
            assertEqual(res.failed.length, 1, 'broken ext reported in failed');
            assertEqual(res.failed[0].uuid, 'broken@test', 'failed uuid matches');
            assertEqual(res.discovered.join(','), 'good@test', 'good ext still discovered');
            assert(em._enabledExtensions.includes('good@test'), 'auto-enable-new enabled good@test');
        } finally {
            reloader.disable();
            gtypePatcher.disable();
        }
    });
} finally {
    recursivelyDeleteDir(Gio.File.new_for_path(tmpRoot), true);
}

print(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0)
    imports.system.exit(1);
