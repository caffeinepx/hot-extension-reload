<div align="center">

<img src="icon.png" width="120" alt="Hot Extension Reload icon">

# Hot Extension Reload

**Reload updated GNOME Shell extensions without logging out.**

<a href="https://github.com/caffeinepx/hot-extension-reload/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/caffeinepx/hot-extension-reload?label=release"></a>
<img alt="GNOME" src="https://img.shields.io/badge/platform-GNOME-4A86CF?logo=gnome&logoColor=white">
<img alt="GNOME Shell 45–51" src="https://img.shields.io/badge/GNOME%20Shell-45%E2%80%9351-4A86CF">
<img alt="GJS" src="https://img.shields.io/badge/built%20with-GJS-F7DF1E?logo=javascript&logoColor=black">

</div>

A GNOME Shell extension that hot-reloads updated or edited user extensions, and picks up newly installed ones, without logging out. It only runs when you trigger it.

- Applies pending updates from `extension-updates` and reloads those extensions live.
- Detects manually edited extensions and reloads them.
- Discovers newly installed extensions, compiling GSettings schemas when needed.
- Unloads user extensions whose folders were deleted.
- Trigger from the top bar icon, middle-click, or `<Super><Shift>r`.
- Supports GNOME Shell 45 to 51.

## Install from Releases

1. Download `hot-extension-reload@hot-extension-reload.local.shell-extension.zip` from the [Releases](https://github.com/caffeinepx/hot-extension-reload/releases) page.
2. Install it:
   ```bash
   gnome-extensions install --force hot-extension-reload@hot-extension-reload.local.shell-extension.zip
   ```
3. Log out and log back in (required on Wayland the first time a new extension is installed).
4. Enable it:
   ```bash
   gnome-extensions enable hot-extension-reload@hot-extension-reload.local
   ```

## Use

- Left-click the top bar icon to see pending updates and reload.
- Middle-click the icon to reload immediately.
- Press `<Super><Shift>r` to reload from anywhere.
- Open extension settings to change the icon, shortcut, notifications, and reload behavior.

## Build Manually

Clone the repository, pack the extension, and install it:

```bash
git clone https://github.com/caffeinepx/hot-extension-reload.git
cd hot-extension-reload
make pack
gnome-extensions install --force hot-extension-reload@hot-extension-reload.local.shell-extension.zip
```

Then log out and log back in if needed, and enable it:

```bash
gnome-extensions enable hot-extension-reload@hot-extension-reload.local
```

You can also install straight into your user extensions folder:

```bash
make install
```

## Uninstall

```bash
gnome-extensions uninstall hot-extension-reload@hot-extension-reload.local
```
