import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const POSITIONS = ['left', 'center', 'right'];
const POSITION_LABELS = ['Left', 'Center', 'Right'];

const MODIFIER_KEYS = new Set([
    Gdk.KEY_Shift_L,
    Gdk.KEY_Shift_R,
    Gdk.KEY_Control_L,
    Gdk.KEY_Control_R,
    Gdk.KEY_Alt_L,
    Gdk.KEY_Alt_R,
    Gdk.KEY_Super_L,
    Gdk.KEY_Super_R,
    Gdk.KEY_Meta_L,
    Gdk.KEY_Meta_R,
    Gdk.KEY_Hyper_L,
    Gdk.KEY_Hyper_R,
    Gdk.KEY_ISO_Level3_Shift,
    Gdk.KEY_Caps_Lock,
]);

function formatAccelerator(accel) {
    if (!accel)
        return 'Disabled';
    const [ok, keyval, mods] = Gtk.accelerator_parse(accel);
    if (!ok || keyval === 0)
        return accel;
    return Gtk.accelerator_get_label(keyval, mods) || accel;
}

function openShortcutDialog(parentWindow, currentAccel, onSelected) {
    const dialog = new Adw.Window({
        transient_for: parentWindow,
        modal: true,
        resizable: false,
        default_width: 400,
        default_height: 220,
        title: 'Set Hot Reload Shortcut',
    });

    const toolbarView = new Adw.ToolbarView();
    toolbarView.add_top_bar(new Adw.HeaderBar());

    const contentBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 14,
        margin_top: 24,
        margin_bottom: 24,
        margin_start: 24,
        margin_end: 24,
        valign: Gtk.Align.CENTER,
        halign: Gtk.Align.CENTER,
    });

    const promptLabel = new Gtk.Label({
        label: 'Press a key combination to bind as the hot reload shortcut.',
        wrap: true,
        justify: Gtk.Justification.CENTER,
    });

    const currentLabel = new Gtk.Label({
        label: `Current: ${formatAccelerator(currentAccel)}`,
        css_classes: ['dim-label'],
    });

    const hintLabel = new Gtk.Label({
        label: 'Press Escape to cancel, or Backspace to clear.',
        css_classes: ['dim-label', 'caption'],
    });

    contentBox.append(promptLabel);
    contentBox.append(currentLabel);
    contentBox.append(hintLabel);

    toolbarView.set_content(contentBox);
    dialog.set_content(toolbarView);

    const keyController = new Gtk.EventControllerKey();
    keyController.connect('key-pressed', (_ctrl, keyval, _keycode, state) => {
        const mask = state & Gtk.accelerator_get_default_mod_mask();

        if (keyval === Gdk.KEY_Escape && mask === 0) {
            dialog.close();
            return Gdk.EVENT_STOP;
        }

        if (keyval === Gdk.KEY_BackSpace && mask === 0) {
            onSelected([]);
            dialog.close();
            return Gdk.EVENT_STOP;
        }

        if (MODIFIER_KEYS.has(keyval))
            return Gdk.EVENT_STOP;

        if (!Gtk.accelerator_valid(keyval, mask))
            return Gdk.EVENT_STOP;

        // Require at least one modifier unless it's a function key
        const isFunctionKey = keyval >= Gdk.KEY_F1 && keyval <= Gdk.KEY_F35;
        if (mask === 0 && !isFunctionKey)
            return Gdk.EVENT_STOP;

        const accel = Gtk.accelerator_name(keyval, mask);
        if (accel) {
            onSelected([accel]);
            dialog.close();
        }
        return Gdk.EVENT_STOP;
    });

    dialog.add_controller(keyController);
    dialog.present();
}

export default class HotExtensionReloadPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'view-refresh-symbolic',
        });
        window.add(page);

        // --- Triggers Group ---
        const triggerGroup = new Adw.PreferencesGroup({
            title: 'Triggers',
            description: 'Hot reload runs only when you explicitly trigger it via the top bar icon or keyboard shortcut.',
        });
        page.add(triggerGroup);

        const showIndicatorRow = new Adw.SwitchRow({
            title: 'Top Bar Tray Icon',
            subtitle: 'Show a panel indicator to view pending updates and trigger hot reloads',
        });
        settings.bind('show-indicator', showIndicatorRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        triggerGroup.add(showIndicatorRow);

        const positionRow = new Adw.ComboRow({
            title: 'Top Bar Icon Position',
            subtitle: 'Panel area where the tray icon is placed',
            model: Gtk.StringList.new(POSITION_LABELS),
        });
        const currentPos = settings.get_string('indicator-position');
        positionRow.selected = Math.max(0, POSITIONS.indexOf(currentPos));
        positionRow.connect('notify::selected', row => {
            const value = POSITIONS[row.selected] ?? 'right';
            if (settings.get_string('indicator-position') !== value)
                settings.set_string('indicator-position', value);
        });
        settings.bind('show-indicator', positionRow, 'sensitive', Gio.SettingsBindFlags.GET);
        triggerGroup.add(positionRow);

        const enableShortcutRow = new Adw.SwitchRow({
            title: 'Global Keyboard Shortcut',
            subtitle: 'Trigger hot reload from anywhere using a key combination',
        });
        settings.bind('enable-shortcut', enableShortcutRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        triggerGroup.add(enableShortcutRow);

        const shortcutRow = new Adw.ActionRow({
            title: 'Hot Reload Shortcut',
            subtitle: 'Key combination to reload updated and manually installed extensions',
        });

        const shortcutBadge = new Gtk.Label({
            valign: Gtk.Align.CENTER,
            css_classes: ['dim-label'],
        });

        const updateShortcutLabel = () => {
            const accels = settings.get_strv('reload-shortcut');
            shortcutBadge.label = formatAccelerator(accels[0] ?? '');
        };
        updateShortcutLabel();
        const shortcutChangedId = settings.connect('changed::reload-shortcut', updateShortcutLabel);
        window.connect('close-request', () => {
            settings.disconnect(shortcutChangedId);
            return false;
        });

        const setBtn = new Gtk.Button({
            label: 'Set…',
            valign: Gtk.Align.CENTER,
        });
        setBtn.connect('clicked', () => {
            const current = settings.get_strv('reload-shortcut')[0] ?? '';
            openShortcutDialog(window, current, newAccels => {
                settings.set_strv('reload-shortcut', newAccels);
            });
        });

        const resetBtn = new Gtk.Button({
            icon_name: 'edit-undo-symbolic',
            tooltip_text: 'Reset to default (<Super><Shift>r)',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        resetBtn.connect('clicked', () => {
            settings.reset('reload-shortcut');
        });

        const suffixBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
            valign: Gtk.Align.CENTER,
        });
        suffixBox.append(shortcutBadge);
        suffixBox.append(setBtn);
        suffixBox.append(resetBtn);

        shortcutRow.add_suffix(suffixBox);
        settings.bind('enable-shortcut', shortcutRow, 'sensitive', Gio.SettingsBindFlags.GET);
        triggerGroup.add(shortcutRow);

        // --- Reload Behavior Group ---
        const behaviorGroup = new Adw.PreferencesGroup({
            title: 'Reload Behavior',
            description: 'Control how newly installed, updated, and deleted user extensions are handled.',
        });
        page.add(behaviorGroup);

        const autoEnableRow = new Adw.SwitchRow({
            title: 'Auto-Enable Newly Discovered Extensions',
            subtitle: 'Immediately enable manually installed extensions after loading them (otherwise they appear in Extensions ready to toggle)',
        });
        settings.bind('auto-enable-new', autoEnableRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(autoEnableRow);

        const compileSchemasRow = new Adw.SwitchRow({
            title: 'Compile GSettings Schemas Automatically',
            subtitle: 'Run glib-compile-schemas when a manual or updated extension has missing or outdated compiled schemas',
        });
        settings.bind('auto-compile-schemas', compileSchemasRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(compileSchemasRow);

        const unloadRemovedRow = new Adw.SwitchRow({
            title: 'Unload Removed Extensions',
            subtitle: 'Cleanly unload user extensions whose directory was deleted from disk',
        });
        settings.bind('unload-removed', unloadRemovedRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(unloadRemovedRow);

        const notificationsRow = new Adw.SwitchRow({
            title: 'Show Summary Notifications',
            subtitle: 'Show a desktop notification summarizing what was reloaded, discovered, or failed',
        });
        settings.bind('show-notifications', notificationsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(notificationsRow);
    }
}
