import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

export const HotReloadIndicator = GObject.registerClass(
class HotReloadIndicator extends PanelMenu.Button {
    _init({reloader, onReloadAll, onForceReload, onOpenPrefs}) {
        super._init(0.0, 'Hot Extension Reload', false);

        this._reloader = reloader;
        this._onReloadAll = onReloadAll;
        this._onForceReload = onForceReload;
        this._onOpenPrefs = onOpenPrefs;
        this._lastSummary = null;

        this._icon = new St.Icon({
            icon_name: 'view-refresh-symbolic',
            style_class: 'system-status-icon',
        });
        this.add_child(this._icon);

        this._menuOpenId = this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen)
                this._rebuildMenu();
        });

        this._rebuildMenu();
    }

    vfunc_event(event) {
        if (
            event.type() === Clutter.EventType.BUTTON_PRESS &&
            event.get_button() === Clutter.BUTTON_MIDDLE
        ) {
            this.menu.close();
            this._onReloadAll();
            return Clutter.EVENT_STOP;
        }
        return super.vfunc_event(event);
    }

    setBusy(busy) {
        if (busy)
            this._icon.add_style_class_name('hot-reload-indicator-busy');
        else
            this._icon.remove_style_class_name('hot-reload-indicator-busy');
    }

    setLastSummary(summary) {
        this._lastSummary = summary;
    }

    _rebuildMenu() {
        this.menu.removeAll();

        let changes = {pendingUpdates: [], modified: [], newlyAdded: [], removed: []};
        try {
            changes = this._reloader.detectChanges();
        } catch {
            // Best-effort preview
        }

        const totalPending =
            changes.pendingUpdates.length +
            changes.modified.length +
            changes.newlyAdded.length +
            changes.removed.length;

        const actionLabel = totalPending > 0
            ? `Hot Reload Updated & New (${totalPending})`
            : 'Hot Reload Updated & New';

        const reloadItem = new PopupMenu.PopupImageMenuItem(
            actionLabel,
            'view-refresh-symbolic');
        reloadItem.setSensitive(!this._reloader.isBusy);
        reloadItem.connect('activate', () => {
            this._onReloadAll();
        });
        this.menu.addMenuItem(reloadItem);

        // Pending details summary
        const statusLines = [];
        if (changes.pendingUpdates.length > 0)
            statusLines.push(`Pending updates: ${changes.pendingUpdates.length}`);
        if (changes.modified.length > 0)
            statusLines.push(`Modified on disk: ${changes.modified.length}`);
        if (changes.newlyAdded.length > 0)
            statusLines.push(`New manual extensions: ${changes.newlyAdded.length}`);
        if (changes.removed.length > 0)
            statusLines.push(`Removed from disk: ${changes.removed.length}`);

        if (statusLines.length > 0) {
            const detailItem = new PopupMenu.PopupMenuItem(statusLines.join(' · '), {
                reactive: false,
                style_class: 'hot-reload-status-item',
            });
            this.menu.addMenuItem(detailItem);
        } else if (this._lastSummary) {
            const lastItem = new PopupMenu.PopupMenuItem(this._lastSummary, {
                reactive: false,
                style_class: 'hot-reload-status-item',
            });
            this.menu.addMenuItem(lastItem);
        } else {
            const idleItem = new PopupMenu.PopupMenuItem('No pending changes detected', {
                reactive: false,
                style_class: 'hot-reload-status-item',
            });
            this.menu.addMenuItem(idleItem);
        }

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Per-extension force reload submenu
        const forceSubmenu = new PopupMenu.PopupSubMenuMenuItem('Force Reload Extension');
        const userExtensions = this._reloader.listUserExtensions();
        if (userExtensions.length === 0) {
            const emptyItem = new PopupMenu.PopupMenuItem('No user extensions found', {
                reactive: false,
            });
            forceSubmenu.menu.addMenuItem(emptyItem);
        } else {
            for (const ext of userExtensions) {
                const item = new PopupMenu.PopupMenuItem(ext.name);
                item.connect('activate', () => {
                    this._onForceReload(ext.uuid);
                });
                forceSubmenu.menu.addMenuItem(item);
            }
        }
        this.menu.addMenuItem(forceSubmenu);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const settingsItem = new PopupMenu.PopupMenuItem('Settings');
        settingsItem.connect('activate', () => {
            this._onOpenPrefs();
        });
        this.menu.addMenuItem(settingsItem);
    }

    destroy() {
        if (this._menuOpenId && this.menu) {
            this.menu.disconnect(this._menuOpenId);
            this._menuOpenId = 0;
        }
        super.destroy();
    }
});
