# Hot Extension Reload — Plan & Progress

## Goal

Build an on-demand GNOME Shell extension (`hot-extension-reload@hot-extension-reload.local`, supporting GNOME Shell 45–51, verified on **GNOME Shell 51.1 / GJS 1.90.1 / Wayland**) that:
1. Hot-reloads extensions with pending updates in `~/.local/share/gnome-shell/extension-updates/<uuid>` without logging out.
2. Hot-reloads manually modified extensions in `~/.local/share/gnome-shell/extensions/<uuid>` (detected via file fingerprinting & `metadata.json` diffing).
3. Discovers and registers newly added manual extensions in `~/.local/share/gnome-shell/extensions/<uuid>` (automatically compiling GSettings schemas if missing/stale) so they immediately appear in GNOME Extensions / Extension Manager.
4. Unloads user extensions whose directories were deleted from disk.
5. Runs **only on demand** via a configurable **top bar tray indicator** (popup menu on left-click, instant reload on middle-click) and/or **global keyboard shortcut** (`<Super><Shift>r` default), all configurable in GTK4/Adwaita Extension Settings.

---

## Core Technical Design

- **Full ESM dependency-graph cache busting (`lib/symlinkManager.js`):**
  Creates `~/.cache/hot-extension-reload/session-<pid>/r<N>/gnome-shell/extensions/<uuid>` symlinks to the real extension directory. Importing through the symlink forces GJS/SpiderMonkey to freshly load `extension.js` and all relative submodules (`./lib/...`), while preserving `/gnome-shell/extensions/<uuid>` for `ExtensionBase.lookupByURL` and `GettextWrapper.#detectUrl`, and keeping `extension.dir`/`extension.path` pointing to the real directory.
- **Scoped GType deduplication (`lib/gtypePatcher.js`):**
  Wraps `GObject.registerClass` with zero normal-path overhead; catches `Type name <X> is already registered` only when the stack originates inside our cache symlink path and retries with a unique `GTypeName` (`<X>_hr<N>`).
- **Surgical `_callExtensionInit` override (`lib/reloader.js`):**
  Uses `InjectionManager` to intercept `ExtensionManager.prototype._callExtensionInit` only for UUIDs with a registered symlink override, leaving standard GNOME Shell extension loading untouched.
- **Zero-polling design:**
  Captures a baseline directory fingerprint once at `enable()`, then only scans and reloads when explicitly triggered via the top bar menu, middle-click, or keyboard shortcut.

---

## Progress Tracker

### Phase 1: Project Scaffolding & Configuration
- [x] Research GNOME Shell 51.1 (`libshell-51.so`) & GJS 1.90.1 (`libgjs.so`) internals
- [x] Verify symlink ESM reload & `GObject.registerClass` deduplication on GJS 1.90.1
- [x] Create `Agents.md` and `plan.md`
- [x] Create `metadata.json`, GSettings schema, `stylesheet.css`, and `Makefile`

### Phase 2: Core Hot-Reload Engine (`lib/`)
- [x] Implement `lib/fsUtils.js` (symlink-safe recursive delete & move)
- [x] Implement `lib/symlinkManager.js` (per-session generation symlinks & dead-session cleanup)
- [x] Implement `lib/gtypePatcher.js` (scoped `GObject.registerClass` GType deduplicator)
- [x] Implement `lib/fingerprint.js` (recursive extension directory fingerprinting & metadata diffing)
- [x] Implement `lib/schemaCompiler.js` (async `glib-compile-schemas` helper)
- [x] Implement `lib/reloader.js` (4-phase reload/discovery engine + single-extension force reload)

### Phase 3: GNOME Shell UI, Triggers & Settings
- [x] Implement `lib/indicator.js` (top bar `PanelMenu.Button`, dynamic menu, middle-click reload, per-extension force reload submenu)
- [x] Implement `extension.js` (lifecycle, `InjectionManager` wiring, indicator & `Main.wm.addKeybinding` management, desktop notifications)
- [x] Implement `prefs.js` (GTK4 / Adwaita settings UI with custom shortcut capture dialog)

### Phase 4: Verification & Packaging
- [x] Write automated headless GJS test suite (`tests/test_hot_reload.mjs`)
- [x] Compile schemas (`glib-compile-schemas --strict`) and run full test suite (`make test` — 6/6 passing)
- [x] Verify syntax across all JS/MJS modules & test `make pack` bundle creation
- [x] Update progress & create walkthrough summary
