# 🕌 azaan-widget

Islamic prayer times, right on your desktop. On GNOME the widget becomes
**part of the desktop itself** — like an icon: it sits on your wallpaper under
every window, drags anywhere with the mouse, slides along when you switch
workspaces, and never shows up in the overview or alt-tab. Prayer data comes
from the excellent [`azaan`](https://www.npmjs.com/package/azaan) CLI.

```
┌──────────────────────┐
│  KARACHI             │
│  Asr                 │   ← next prayer (hero)
│  5:13 PM · in 4h 28m │
│  ──────────────────  │
│  🌅  Fajr     4:13 AM │
│  ☀  Sunrise  5:41 AM │
│  🌞  Dhuhr   12:31 PM │   ← current prayer highlighted
│  🌤  Asr      5:13 PM │
│  🌇  Maghrib  7:20 PM │
│  🌙  Isha     8:49 PM │
│  ──────────────────  │
│  22 Dhū al-Ḥijjah    │
└──────────────────────┘
```

## Get started

```bash
npm install -g azaan-widget
azaan-widget start
```

That's it. The widget appears on your desktop and comes back on every login.
If it doesn't show up right away (some GNOME sessions can't load a brand-new
extension live), log out and back in once.

**Move it** by dragging the card anywhere — it locks where you drop it and
remembers the spot.

## Commands

| Command | What it does |
| --- | --- |
| `start` | Put the widget on your desktop (picks the best mode automatically) |
| `stop` | Remove it from the desktop (`start` brings it back) |
| `uninstall` | Remove everything: widget, autostart, and the npm package itself |
| `status` | Show what's installed and running |
| `doctor` | Check prerequisites |

Advanced commands and options: `azaan-widget --help`.

## Setting your location

The widget shows whatever location the `azaan` CLI is configured with:

```bash
npx azaan config --city "Cairo" --country "Egypt"
# or by coordinates
npx azaan config --lat 30.0444 --lon 31.2357
```

Then `azaan-widget restart`.

## Requirements

- **Linux** with **Node.js** ≥ 16
- **GNOME** for the desktop mode (GNOME Shell 45–48)

That's all for GNOME. The fallback **window mode** (non-GNOME desktops, or
`start --window`) additionally needs Python 3 + GTK 3:

```bash
# Debian / Ubuntu
sudo apt install python3-gi gir1.2-gtk-3.0
# Fedora
sudo dnf install python3-gobject gtk3
# Arch
sudo pacman -S python-gobject gtk3
```

## The two modes (under the hood)

`start` picks automatically; you normally never think about this.

| Mode | Feel | When |
| --- | --- | --- |
| **GNOME extension** | Truly part of the desktop, like an icon: below windows, drags anywhere, slides with workspace switches, invisible to overview/alt-tab. | GNOME (automatic) |
| **Standalone window** | A GTK window kept beneath your windows; reveal with Super+D. Drag by its ⠿ handle. | non-GNOME, or `start --window` |

Window-mode extras: `--corner top-left|top-right|bottom-left|bottom-right`,
`--layer below|desktop`, `--foreground`, and `install` for login autostart.
While the GNOME mode is active, window-mode commands refuse to run a second
widget (override with `--force`).

## Configuration files

| Path | Purpose |
| --- | --- |
| `~/.config/azaan-widget/ext-position.json` | Saved position (GNOME mode) |
| `~/.config/azaan-widget/ext-config.json` | How the extension invokes `azaan` |
| `~/.config/azaan-widget/position.json` | Saved position (window mode) |
| `~/.config/azaan-widget/widget.pid` | Window-mode process id |
| `~/.config/autostart/azaan-widget.desktop` | Window-mode autostart entry |

Delete a position file to reset the widget to its default corner.

## License

[MIT](./LICENSE)

## Credits

- Prayer times by [`azaan`](https://www.npmjs.com/package/azaan)
- Built for the GNOME desktop
