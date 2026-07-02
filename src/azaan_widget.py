#!/usr/bin/env python3
"""Azaan desktop widget — a macOS-style frosted prayer-times card for GNOME.

A true desktop-layer window (_NET_WM_WINDOW_TYPE_DESKTOP): pinned to the
wallpaper beneath every app window, sticky across workspaces, locked in place.
Prayer data comes from the `azaan` CLI (https://www.npmjs.com/package/azaan).

The Node launcher injects the exact azaan command via the AZAAN_CMD env var
(a shell-style string); if absent we discover it from PATH / nvm / npx.
"""
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, Gdk, GLib

import json
import os
import shlex
import shutil
import subprocess

CONFIG_DIR = os.path.expanduser("~/.config/azaan-widget")
POS_FILE = os.path.join(CONFIG_DIR, "position.json")

DATA_REFRESH_SEC = 60        # re-run azaan (keeps "next in" fresh) every minute
MARGIN = 24                  # gap from screen edge for default placement
TOPBAR = 28                  # vertical offset to clear the GNOME top bar

ICONS = {
    "fajr": "🌅", "sunrise": "☀", "dhuhr": "🌞",
    "asr": "🌤", "maghrib": "🌇", "isha": "🌙",
}
ORDER = ["fajr", "sunrise", "dhuhr", "asr", "maghrib", "isha"]

CSS = b"""
.azaan-card {
  background-color: rgba(28, 28, 32, 0.72);
  border-radius: 22px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  padding: 18px 20px;
}
.azaan-loc {
  color: rgba(235, 235, 245, 0.6);
  font-size: 11px;
  font-weight: bold;
  letter-spacing: 2px;
}
.azaan-hero-name  { color: #ffffff; font-size: 26px; font-weight: bold; }
.azaan-hero-sub   { color: #5ac8fa; font-size: 13px; }
.azaan-row .azaan-name { color: rgba(235,235,245,0.85); font-size: 13px; }
.azaan-row .azaan-time { color: rgba(235,235,245,0.85); font-size: 13px; }
.azaan-row-current .azaan-name,
.azaan-row-current .azaan-time { color: #30d158; font-weight: bold; }
.azaan-foot { color: rgba(235,235,245,0.45); font-size: 11px; }
.azaan-err  { color: #ff453a; font-size: 12px; }
.azaan-grip { color: rgba(235,235,245,0.30); font-size: 14px; }
.azaan-grip:hover { color: rgba(235,235,245,0.85); }
"""


def find_azaan_cmd():
    env_cmd = os.environ.get("AZAAN_CMD")
    if env_cmd:
        return shlex.split(env_cmd)
    p = shutil.which("azaan")
    if p:
        return [p]
    base = os.path.expanduser("~/.nvm/versions/node")
    if os.path.isdir(base):
        for ver in sorted(os.listdir(base), reverse=True):
            cand = os.path.join(base, ver, "bin", "azaan")
            if os.path.exists(cand):
                return [cand]
    npx = shutil.which("npx")
    if npx:
        return [npx, "azaan"]
    return ["azaan"]


AZAAN_CMD = find_azaan_cmd()


def fetch_data():
    try:
        out = subprocess.run(
            AZAAN_CMD + ["-j"], capture_output=True, text=True, timeout=30
        )
        return json.loads(out.stdout)
    except Exception as e:
        return {"error": str(e)}


def fmt12(hhmm):
    try:
        h, m = (int(x) for x in hhmm.split(":"))
        ap = "AM" if h < 12 else "PM"
        return f"{h % 12 or 12}:{m:02d} {ap}"
    except Exception:
        return hhmm


class AzaanWidget(Gtk.Window):
    def __init__(self):
        super().__init__(type=Gtk.WindowType.TOPLEVEL)
        self.set_decorated(False)
        self.set_resizable(False)
        # Desktop-pinned: part of the wallpaper layer, below windows, all
        # workspaces, no focus stealing — like a macOS desktop widget.
        self.set_keep_below(True)
        self.set_skip_taskbar_hint(True)
        self.set_skip_pager_hint(True)
        self.set_accept_focus(False)
        self.stick()
        # Layer choice:
        #   "below"   (default) — interactive window kept beneath app windows.
        #             Behaves like a desktop widget AND can be dragged.
        #   "desktop" — true _NET_WM_WINDOW_TYPE_DESKTOP (fused into the
        #             wallpaper) but typically NOT interactive (no dragging),
        #             since mutter routes clicks through to the desktop.
        layer = os.environ.get("AZAAN_LAYER", "below")
        hint = (
            Gdk.WindowTypeHint.DESKTOP
            if layer == "desktop"
            else Gdk.WindowTypeHint.UTILITY
        )
        try:
            self.set_type_hint(hint)
        except Exception:
            pass

        screen = self.get_screen()
        visual = screen.get_rgba_visual()
        if visual:
            self.set_visual(visual)
        self.set_app_paintable(True)

        style = Gtk.CssProvider()
        style.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_screen(
            screen, style, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        )

        self.card = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
        self.card.get_style_context().add_class("azaan-card")
        self.add(self.card)

        self._drag = None          # (start_x_root, start_y_root, win_x, win_y)
        self._grab_cursor = None
        self.data = {}
        self.refresh_data()
        self.show_all()
        GLib.idle_add(self.place)  # place after the card is realized & sized
        GLib.timeout_add_seconds(DATA_REFRESH_SEC, self._on_data_timer)

    # ---- data / rendering ----
    def refresh_data(self):
        self.data = fetch_data()
        self.render()

    def render(self):
        for c in self.card.get_children():
            self.card.remove(c)
        d = self.data

        if d.get("error"):
            self._lbl("⚠ azaan unavailable", "azaan-err")
            self._lbl(str(d["error"])[:46], "azaan-foot")
            self.card.show_all()
            return

        loc = d.get("location", {})
        timings = d.get("timings", {})
        current = d.get("current", "")
        nxt = d.get("next", {}) or {}

        # header: city on the left, a small drag handle on the right
        header = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL)
        city = Gtk.Label(label=loc.get("city", "").upper(), xalign=0)
        city.get_style_context().add_class("azaan-loc")
        header.pack_start(city, True, True, 0)
        header.pack_end(self._make_grip(), False, False, 0)
        self.card.pack_start(header, False, False, 0)

        nxt_key = nxt.get("prayer", "")
        if nxt_key:
            self._lbl(nxt_key.capitalize(), "azaan-hero-name", top=6)
            sub = fmt12(nxt.get("time", ""))
            if nxt.get("remaining"):
                sub += f"   ·   in {nxt['remaining']}"
            self._lbl(sub, "azaan-hero-sub", bottom=8)

        self.card.pack_start(
            Gtk.Separator(orientation=Gtk.Orientation.HORIZONTAL), False, False, 6
        )

        for key in ORDER:
            if key not in timings:
                continue
            row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=10)
            row.get_style_context().add_class("azaan-row")
            if key == current:
                row.get_style_context().add_class("azaan-row-current")
            name = Gtk.Label(label=f"{ICONS.get(key,'•')}  {key.capitalize()}", xalign=0)
            name.get_style_context().add_class("azaan-name")
            t = Gtk.Label(label=fmt12(timings[key]), xalign=1)
            t.get_style_context().add_class("azaan-time")
            row.pack_start(name, True, True, 0)
            row.pack_end(t, False, False, 0)
            self.card.pack_start(row, False, False, 3)

        date = d.get("date", {})
        if date.get("hijri"):
            self.card.pack_start(
                Gtk.Separator(orientation=Gtk.Orientation.HORIZONTAL), False, False, 6
            )
            self._lbl(date.get("hijri", ""), "azaan-foot")

        self.card.show_all()

    def _lbl(self, text, cls, top=0, bottom=0):
        l = Gtk.Label(label=text, xalign=0)
        l.get_style_context().add_class(cls)
        l.set_margin_top(top)
        l.set_margin_bottom(bottom)
        self.card.pack_start(l, False, False, 0)

    # ---- drag handle ----
    def _make_grip(self):
        """A small ⠿ handle: press-and-hold to move the widget, release to lock."""
        grip = Gtk.EventBox()
        grip.set_visible_window(False)
        lbl = Gtk.Label(label="⠿")  # braille dots, reads as a grip
        lbl.get_style_context().add_class("azaan-grip")
        lbl.set_tooltip_text("Hold and drag to move · release to lock here")
        grip.add(lbl)
        grip.add_events(
            Gdk.EventMask.BUTTON_PRESS_MASK
            | Gdk.EventMask.BUTTON_RELEASE_MASK
            | Gdk.EventMask.POINTER_MOTION_MASK
            | Gdk.EventMask.BUTTON1_MOTION_MASK
            | Gdk.EventMask.ENTER_NOTIFY_MASK
        )
        grip.connect("button-press-event", self._grip_press)
        grip.connect("button-release-event", self._grip_release)
        grip.connect("motion-notify-event", self._grip_motion)
        grip.connect("enter-notify-event", self._grip_enter)
        return grip

    def _grip_enter(self, widget, event):
        # show a "grab" cursor over the handle
        win = widget.get_window()
        if win is not None:
            if self._grab_cursor is None:
                disp = Gdk.Display.get_default()
                for name in ("grab", "openhand", "move", "all-scroll"):
                    try:
                        self._grab_cursor = Gdk.Cursor.new_from_name(disp, name)
                        if self._grab_cursor:
                            break
                    except Exception:
                        continue
            win.set_cursor(self._grab_cursor)
        return False

    def _grip_press(self, widget, event):
        if event.button == 1:
            wx, wy = self.get_position()
            self._drag = (event.x_root, event.y_root, wx, wy)
        return True

    def _grip_motion(self, widget, event):
        if self._drag:
            sx, sy, wx, wy = self._drag
            self.move(int(wx + event.x_root - sx), int(wy + event.y_root - sy))
        return True

    def _grip_release(self, widget, event):
        if self._drag:
            self._drag = None
            self.save_position()
        return True

    def save_position(self):
        try:
            os.makedirs(CONFIG_DIR, exist_ok=True)
            x, y = self.get_position()
            with open(POS_FILE, "w") as f:
                json.dump({"x": x, "y": y}, f)
        except Exception:
            pass

    # ---- placement: honor saved position, else snap to a corner ----
    def place(self):
        try:
            with open(POS_FILE) as f:
                p = json.load(f)
            self.move(int(p["x"]), int(p["y"]))
            return False
        except Exception:
            pass
        corner = os.environ.get("AZAAN_CORNER", "top-right")
        try:
            disp = Gdk.Display.get_default()
            mon = disp.get_primary_monitor() or disp.get_monitor(0)
            geo = mon.get_geometry()
            w, h = self.get_size()
            right = geo.x + geo.width - w - MARGIN
            left = geo.x + MARGIN
            top = geo.y + MARGIN + TOPBAR
            bottom = geo.y + geo.height - h - MARGIN
            pos = {
                "top-right": (right, top),
                "top-left": (left, top),
                "bottom-right": (right, bottom),
                "bottom-left": (left, bottom),
            }.get(corner, (right, top))
            self.move(*pos)
        except Exception:
            self.move(1700, 60)
        return False

    # ---- timers ----
    def _on_data_timer(self):
        if self._drag:
            return True  # don't rebuild the card while the user is dragging
        self.refresh_data()
        self.set_keep_below(True)  # re-assert in case the WM raised it
        return True


def main():
    win = AzaanWidget()
    win.connect("destroy", Gtk.main_quit)
    Gtk.main()


if __name__ == "__main__":
    main()
