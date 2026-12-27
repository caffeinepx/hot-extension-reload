# Agents.md — Hot Extension Reload

Reference guide for AI coding agents working on **Hot Extension Reload** in future sessions.

## Project Overview

**Hot Extension Reload** (`hot-extension-reload@hot-extension-reload.local`) is a GNOME Shell extension targeting **GNOME Shell 45–51** (developed and verified on **GNOME Shell 51.1** / **GJS 1.90.1** on Wayland).

It provides **on-demand** (never polling/background-looping) hot reloading and discovery of user GNOME Shell extensions without logging out:
1. Applies pending updates staged in `~/.local/share/gnome-shell/extension-updates/<uuid>` and reloads them live.
2. Detects manually modified extensions in `~/.local/share/gnome-shell/extensions/<uuid>` (via file mtime/size/metadata fingerprinting) and hot-reloads them.
3. Discovers and loads brand-new manually installed extensions in `~/.local/share/gnome-shell/extensions/<uuid>` (auto-compiling `schemas/*.gschema.xml` if needed) so they appear immediately in GNOME Extensions / Extension Manager.
4. Unloads user extensions whose directories were deleted from disk.
5. Supports force-reloading any single user extension on demand from the top bar menu.

Triggers are configurable in Settings (`prefs.js`):
- Top bar tray indicator (`PanelMenu.Button`, toggleable, position configurable, middle-click for instant reload).
- Global keyboard shortcut (`Main.wm.addKeybinding`, toggleable, default `<Super><Shift>r`).

## Critical GNOME Shell 51 / GJS 1.90.1 Internals

Keep these verified invariants in mind when editing the codebase:

1. **Why symlink generation paths are required (instead of `?v=` query strings):**
   - In GJS (`/org/gnome/gjs/modules/internal/loader.js`), the module registry keys entries by `uri.uriWithQuery`, **but** `ModulePrivate.uri` stores `uri.uri` (stripped of query params). Consequently, relative imports (`import ... from './lib/foo.js'`) inside a query-busted `extension.js` still resolve to the old cached URI!
   - Instead, `lib/symlinkManager.js` creates per-session, per-reload symlinks:
     ```
     ~/.cache/hot-extension-reload/session-<pid>/r<N>/gnome-shell/extensions/<uuid>
       -> ~/.local/share/gnome-shell/extensions/<uuid>
     ```
   - Importing `extension.js` via this symlink forces GJS/SpiderMonkey to load **both `extension.js` and every relative submodule** fresh.
   - **Invariant:** The symlink path **must** include `/gnome-shell/extensions/<uuid>` because GNOME Shell's `ExtensionBase.lookupByURL()` walks up directories matching `uuid`, and `GettextWrapper.#detectUrl()` searches stack frames for the literal substring `/gnome-shell/extensions/`.
   - **Invariant:** Keep `extension.dir` and `extension.path` pointing to the **real** `~/.local/share/gnome-shell/extensions/<uuid>` directory; only override the `import()` URI in `_callExtensionInit`.
   - **Invariant:** Never delete the current GNOME Shell session's symlink directory while active; only prune dead `session-<dead_pid>` directories on init so hot-reloaded extensions can still execute lazy dynamic `import()` calls later.

2. **`GObject.registerClass` GType collision deduplication (`lib/gtypePatcher.js`):**
   - GLib `GType` names are process-global and cannot be unregistered. GNOME Shell sets `GObject.gtypeNameBasedOnJSPath = true`, naming classes `Gjs_<parentDir>_<fileBasename>_<ClassName>`, which collides across symlink reloads (`Error: Type name <X> is already registered`).
   - `GTypePatcher` wraps `GObject.registerClass` with zero normal-path overhead: on `Type name (\S+) is already registered`, if the stack trace contains our cache marker (`hot-extension-reload/session-`), it retries with a unique `GTypeName` (`<base>_hr<N>`).
   - Note: `GObject.TYPE_INVALID` is `undefined` in GJS; `GObject.type_from_name(name)` returns `null` when unregistered and a truthy `GType` when registered.

3. **`ExtensionManager` hooks (`lib/reloader.js` & `extension.js`):**
   - `Main.extensionManager.unloadExtension(ext)` is `async`, calls `_callExtensionDisableWithRebase(uuid)`, and records `this._unloadedExtensions.set(uuid, ext.metadata.version)`. We **must** `await unloadExtension(ext)` and delete `uuid` from `_unloadedExtensions` before calling `createExtensionObject` + `loadExtension`.
   - `ExtensionManager.prototype._callExtensionInit` is overridden via `InjectionManager` and restored cleanly in `disable()`. Keep the latest `overrideUri` mapped per `uuid` so even disabled extensions that get updated load the new code when later toggled on.
   - **Never** hot-reload our own UUID (`hot-extension-reload@hot-extension-reload.local`) or `ExtensionType.SYSTEM` extensions.

4. **Testability boundary:**
   - All modules under `lib/` except `lib/indicator.js` (`fsUtils.js`, `fingerprint.js`, `symlinkManager.js`, `gtypePatcher.js`, `schemaCompiler.js`, `reloader.js`) depend **only** on standard `gi://` modules (`GLib`, `Gio`, `GObject`), NOT on `resource:///org/gnome/shell/...`. Keep this boundary so the entire core engine stays runnable in headless `gjs -m` tests.

## Directory Layout

- `metadata.json` — Extension manifest (UUID, `shell-version`, `settings-schema`)
- `extension.js` — Shell entry point (`Extension` subclass, wires `Main.extensionManager`, indicator, keybinding, notifications)
- `prefs.js` — GTK4 / Adwaita `ExtensionPreferences` UI
- `stylesheet.css` — Panel indicator styling
- `schemas/org.gnome.shell.extensions.hot-extension-reload.gschema.xml` — GSettings schema
- `lib/reloader.js` — Core 4-phase hot-reload & discovery orchestrator
- `lib/symlinkManager.js` — Per-session generation symlink management & dead-session cleanup
- `lib/gtypePatcher.js` — Scoped `GObject.registerClass` collision handler
- `lib/fingerprint.js` — Recursive extension directory fingerprinting & `metadata.json` comparison
- `lib/schemaCompiler.js` — Async `glib-compile-schemas` runner
- `lib/fsUtils.js` — Safe pure-Gio recursive delete/move helpers (symlink-safe)
- `lib/indicator.js` — Top bar `PanelMenu.Button` & dynamic popup menu
- `tests/test_hot_reload.mjs` — Headless GJS unit & integration test suite
- `Makefile` — Build, schema compilation, test, install, uninstall, pack targets
- `plan.md` — Project implementation plan and current progress checklist

## Useful Commands

```bash
# Compile GSettings schemas
make schemas

# Run automated GJS unit & integration tests
make test

# Install/update into ~/.local/share/gnome-shell/extensions/
make install

# Package distributable .shell-extension.zip
make pack

# Inspect GNOME Shell 51 bundled JS sources directly (read-only)
gresource list /usr/lib/gnome-shell/libshell-51.so | grep -i extension
gresource extract /usr/lib/gnome-shell/libshell-51.so /org/gnome/shell/ui/extensionSystem.js

# Live GNOME Shell logs
journalctl /usr/bin/gnome-shell -f
```
