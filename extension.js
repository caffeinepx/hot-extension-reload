import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {
    Extension,
    InjectionManager,
} from 'resource:///org/gnome/shell/extensions/extension.js';
import {
    ExtensionState,
    ExtensionType,
} from 'resource:///org/gnome/shell/misc/extensionUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {GTypePatcher} from './lib/gtypePatcher.js';
import {HotReloadIndicator} from './lib/indicator.js';
import {ExtensionReloader} from './lib/reloader.js';
import {SymlinkManager} from './lib/symlinkManager.js';

const KEYBINDING_NAME = 'reload-shortcut';

export default class HotExtensionReloadExtension extends Extension {
    enable() {
        this._logger = this.getLogger();
        this._settings = this.getSettings();
        this._injectionManager = new InjectionManager();
        this._symlinkManager = new SymlinkManager();
        this._gtypePatcher = new GTypePatcher(this._symlinkManager.cacheMarker);
        this._reloader = new ExtensionReloader({
            selfUuid: this.uuid,
            extensionManager: Main.extensionManager,
            injectionManager: this._injectionManager,
            ExtensionType,
            ExtensionState,
            userDataDir: global.userdatadir,
            symlinkManager: this._symlinkManager,
            settings: this._settings,
            logger: this._logger,
        });

        this._gtypePatcher.enable();
        this._reloader.enable();

        this._indicator = null;
        this._keybindingActive = false;
        this._settingsSignalIds = [];

        this._syncIndicator();
        this._syncKeybinding();

        this._settingsSignalIds.push(
            this._settings.connect('changed::show-indicator', () => this._syncIndicator()),
            this._settings.connect('changed::indicator-position', () => this._syncIndicator()),
            this._settings.connect('changed::enable-shortcut', () => this._syncKeybinding()),
            this._settings.connect('changed::reload-shortcut', () => this._syncKeybinding()),
        );
    }

    disable() {
        for (const id of this._settingsSignalIds ?? [])
            this._settings?.disconnect(id);
        this._settingsSignalIds = [];

        this._removeKeybinding();
        this._destroyIndicator();

        this._reloader?.disable();
        this._gtypePatcher?.disable();

        this._reloader = null;
        this._gtypePatcher = null;
        this._symlinkManager = null;
        this._injectionManager = null;
        this._settings = null;
        this._logger = null;
    }

    _syncIndicator() {
        this._destroyIndicator();

        if (!this._settings.get_boolean('show-indicator'))
            return;

        const box = this._settings.get_string('indicator-position') || 'right';
        this._indicator = new HotReloadIndicator({
            reloader: this._reloader,
            onReloadAll: () => {
                this._triggerReloadAll().catch(e => this._logger.error(e));
            },
            onForceReload: uuid => {
                this._triggerForceReload(uuid).catch(e => this._logger.error(e));
            },
            onOpenPrefs: () => {
                this.openPreferences();
            },
        });

        Main.panel.addToStatusArea(this.uuid, this._indicator, 1, box);
    }

    _destroyIndicator() {
        if (!this._indicator)
            return;
        this._indicator.destroy();
        this._indicator = null;
    }

    _syncKeybinding() {
        this._removeKeybinding();

        if (!this._settings.get_boolean('enable-shortcut'))
            return;

        const accels = this._settings.get_strv(KEYBINDING_NAME);
        if (!accels || accels.length === 0 || !accels[0])
            return;

        Main.wm.addKeybinding(
            KEYBINDING_NAME,
            this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => {
                this._triggerReloadAll().catch(e => this._logger.error(e));
            });
        this._keybindingActive = true;
    }

    _removeKeybinding() {
        if (!this._keybindingActive)
            return;
        Main.wm.removeKeybinding(KEYBINDING_NAME);
        this._keybindingActive = false;
    }

    async _triggerReloadAll() {
        if (!this._reloader || this._reloader.isBusy)
            return;

        this._indicator?.setBusy(true);
        try {
            const res = await this._reloader.reloadAll();
            if (res.busy)
                return;

            const parts = [];
            if (res.updated.length > 0)
                parts.push(`${res.updated.length} updated`);
            if (res.reloaded.length > 0)
                parts.push(`${res.reloaded.length} reloaded`);
            if (res.discovered.length > 0)
                parts.push(`${res.discovered.length} newly loaded`);
            if (res.removed.length > 0)
                parts.push(`${res.removed.length} unloaded`);

            let title;
            let body;
            if (parts.length === 0 && res.failed.length === 0) {
                title = 'Hot Extension Reload';
                body = 'All extensions are already up to date.';
            } else if (res.failed.length === 0) {
                title = 'Hot Reload Complete';
                body = parts.join(', ');
            } else {
                title = 'Hot Reload Finished with Errors';
                const failedNames = res.failed.map(f => `${f.uuid}: ${f.error}`).join('\n');
                body = parts.length > 0
                    ? `${parts.join(', ')}\nFailed:\n${failedNames}`
                    : `Failed:\n${failedNames}`;
            }

            const shortSummary = parts.length > 0
                ? `Last: ${parts.join(', ')}`
                : (res.failed.length > 0 ? `Last: ${res.failed.length} failed` : 'Last: up to date');
            this._indicator?.setLastSummary(shortSummary);

            if (this._settings?.get_boolean('show-notifications'))
                Main.notify(title, body);
        } finally {
            this._indicator?.setBusy(false);
        }
    }

    async _triggerForceReload(uuid) {
        if (!this._reloader || this._reloader.isBusy)
            return;

        this._indicator?.setBusy(true);
        try {
            const res = await this._reloader.forceReloadExtension(uuid);
            if (res.busy)
                return;

            if (res.failed.length > 0) {
                const err = res.failed[0].error;
                this._indicator?.setLastSummary(`Failed: ${uuid}`);
                if (this._settings?.get_boolean('show-notifications'))
                    Main.notify('Hot Reload Failed', `${uuid}: ${err}`);
            } else {
                this._indicator?.setLastSummary(`Reloaded: ${uuid}`);
                if (this._settings?.get_boolean('show-notifications'))
                    Main.notify('Extension Hot Reloaded', uuid);
            }
        } finally {
            this._indicator?.setBusy(false);
        }
    }
}
