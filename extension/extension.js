/**
 * Azaan Widget — GNOME Shell extension.
 *
 * Renders an Islamic prayer-times card that behaves like a desktop icon:
 *
 *  - The card lives in `global.window_group`, stacked just above the
 *    desktop-type windows (wallpaper / Desktop-Icons-NG) and below every app
 *    window. It is therefore part of the desktop: never in the overview,
 *    alt-tab, or window animations — but, unlike an actor buried in the
 *    background group, it still sits above ding's full-screen desktop window,
 *    so it is visible and receives clicks (on Wayland input follows actor
 *    picking; on X11 we additionally track it into the shell's input region).
 *
 *  - Moving it works like moving a desktop icon: plain left-drag anywhere on
 *    the card, release to drop. The position is saved and restored.
 *
 *  - During workspace switches the shell covers the screen with per-workspace
 *    groups that contain a fresh wallpaper plus clones of the desktop windows
 *    (that is how desktop icons appear glued to every sliding workspace). The
 *    card is not a window, so it would freeze/vanish during the animation;
 *    we inject a clone of it into each workspace group's background so it
 *    slides with the workspaces exactly like the icons do.
 *
 * Prayer data comes from the `azaan` CLI. The command to run it (an argv
 * array, e.g. [node, /path/to/azaan]) is read from a config file written by
 * the `azaan-widget` npm launcher so it works inside the gnome-shell session
 * even when nvm/npm bin dirs aren't on the login PATH.
 */
import St from 'gi://St';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Clutter from 'gi://Clutter';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WorkspaceAnimation from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';

const CONFIG_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'azaan-widget']);
const CONFIG_FILE = GLib.build_filenamev([CONFIG_DIR, 'ext-config.json']);
const POS_FILE = GLib.build_filenamev([CONFIG_DIR, 'ext-position.json']);
const MARGIN = 24;
// Pixels of motion before a press turns into a drag (same feel as icons).
const DRAG_THRESHOLD = 6;

const ORDER = ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha'];
const ICONS = {
    fajr: '🌅', sunrise: '☀', dhuhr: '🌞',
    asr: '🌤', maghrib: '🌇', isha: '🌙',
};

function readJson(path) {
    try {
        const [ok, bytes] = Gio.File.new_for_path(path).load_contents(null);
        if (!ok)
            return null;
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch (_e) {
        return null;
    }
}

function writeJson(path, obj) {
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
        const bytes = new TextEncoder().encode(JSON.stringify(obj));
        Gio.File.new_for_path(path).replace_contents(
            bytes, null, false, Gio.FileCreateFlags.NONE, null);
    } catch (e) {
        logError(e, 'azaan-widget: writeJson');
    }
}

function cap(s) {
    return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function fmt12(hhmm) {
    const m = /^(\d{1,2}):(\d{2})/.exec(hhmm || '');
    if (!m)
        return hhmm || '';
    let h = parseInt(m[1], 10);
    const ap = h < 12 ? 'AM' : 'PM';
    h = h % 12 || 12;
    return `${h}:${m[2]} ${ap}`;
}

export default class AzaanWidgetExtension extends Extension {
    enable() {
        const cfg = readJson(CONFIG_FILE) || {};
        this._azaanCmd =
            Array.isArray(cfg.azaanCmd) && cfg.azaanCmd.length
                ? cfg.azaanCmd
                : ['azaan'];
        this._placed = false;
        this._tracked = false;
        this._press = null;
        this._grab = null;
        this._motionId = 0;
        this._releaseId = 0;

        this._build();
        // Desktop layer: inside window_group, kept just above the desktop
        // windows (wallpaper / ding icons) and below every app window.
        global.window_group.add_child(this._card);
        this._restack();
        this._restackedId = global.display.connect(
            'restacked', () => this._restack());

        // On X11 events only reach shell actors inside the tracked input
        // region. (Caveat: the region is screen-space, so on X11 a click on
        // an app window covering the card lands on the card — acceptable for
        // the non-default session; on Wayland picking handles this correctly
        // and the region is unused, see layoutManager._updateRegions.)
        if (!Meta.is_wayland_compositor()) {
            Main.layoutManager._trackActor(this._card, {affectsInputRegion: true});
            this._tracked = true;
        }

        this._patchSwitchAnimation();

        this._monitorsChangedId = Main.layoutManager.connect(
            'monitors-changed', () => this._place());

        this._refresh();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    disable() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (this._retryTimer) {
            GLib.source_remove(this._retryTimer);
            this._retryTimer = 0;
        }
        this._lastGood = null;
        this._endDrag();
        this._unpatchSwitchAnimation();
        if (this._restackedId) {
            global.display.disconnect(this._restackedId);
            this._restackedId = 0;
        }
        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }
        if (this._card && this._tracked) {
            Main.layoutManager._untrackActor(this._card);
            this._tracked = false;
        }
        if (this._card) {
            this._card.destroy();
            this._card = null;
        }
        this._azaanCmd = null;
    }

    // ---- stacking ----
    // Keep the card just above the topmost desktop window (the full-screen
    // icon window of Desktop-Icons-NG / ding) so it is visible and clickable,
    // yet below every app window. Window creation/raising restacks
    // window_group, so re-assert on every 'restacked'.
    _isDesktopWindow(mw) {
        if (!mw)
            return false;
        if (mw.get_window_type() === Meta.WindowType.DESKTOP)
            return true;
        // Ubuntu's ding cannot make a real DESKTOP window on Wayland; it uses
        // a normal window kept at the bottom, tagged with customJS_ding and
        // titled "Desktop Icons <n>" (see ding's emulateX11WindowType.js).
        if (mw.customJS_ding?.keepAtBottom)
            return true;
        const title = mw.get_title();
        return typeof title === 'string' && title.startsWith('Desktop Icons ');
    }

    _restack() {
        if (!this._card)
            return;
        const wg = global.window_group;
        if (this._card.get_parent() !== wg)
            return;
        let sibling = Main.layoutManager._backgroundGroup;
        // Walk window_group directly: ding patches get_window_actors() to
        // hide its desktop window, so that list cannot be trusted here.
        for (const child of wg.get_children()) {
            // children are bottom-to-top: the last match is the topmost
            if (child instanceof Meta.WindowActor &&
                this._isDesktopWindow(child.meta_window))
                sibling = child;
        }
        wg.set_child_above_sibling(this._card, sibling);
    }

    // ---- workspace-switch animation ----
    // The shell clones desktop windows into every sliding workspace group
    // (WorkspaceGroup._createDesktopWindows); do the same for the card so it
    // travels with the workspaces exactly like the desktop icons.
    _patchSwitchAnimation() {
        const ext = this;
        const proto = WorkspaceAnimation.WorkspaceAnimationController.prototype;
        this._origPrepareSwitch = proto._prepareWorkspaceSwitch;
        proto._prepareWorkspaceSwitch = function (...args) {
            ext._origPrepareSwitch.apply(this, args);
            ext._addSwitchClones(this._switchData);
        };
    }

    _unpatchSwitchAnimation() {
        if (this._origPrepareSwitch) {
            WorkspaceAnimation.WorkspaceAnimationController
                .prototype._prepareWorkspaceSwitch = this._origPrepareSwitch;
            this._origPrepareSwitch = null;
        }
    }

    _addSwitchClones(switchData) {
        if (!switchData || switchData._azaanCloned || !this._card)
            return;
        switchData._azaanCloned = true;
        const cx = this._card.x + this._card.width / 2;
        const cy = this._card.y + this._card.height / 2;
        for (const monitorGroup of switchData.monitors) {
            const mon = monitorGroup._monitor;
            if (cx < mon.x || cx >= mon.x + mon.width ||
                cy < mon.y || cy >= mon.y + mon.height)
                continue;
            for (const wsGroup of monitorGroup._workspaceGroups) {
                if (!wsGroup._background)
                    continue;
                // Above the wallpaper and the desktop-window clones already
                // in _background, below the app-window clones — icon layer.
                wsGroup._background.add_child(new Clutter.Clone({
                    source: this._card,
                    x: this._card.x - mon.x,
                    y: this._card.y - mon.y,
                }));
            }
        }
        // Clones die with the monitor groups in _finishWorkspaceSwitch; the
        // real card was underneath all along, so the hand-off is seamless.
    }

    // ---- UI ----
    _build() {
        this._card = new St.BoxLayout({
            vertical: true,
            style_class: 'azaan-card',
            reactive: true,
        });
        this._card.connect('button-press-event', this._onButtonPress.bind(this));

        const header = new St.BoxLayout({style_class: 'azaan-header'});
        this._city = new St.Label({style_class: 'azaan-loc', x_expand: true});
        // Visual affordance only — the whole card is the drag target.
        this._grip = new St.Label({
            text: '⠿',
            style_class: 'azaan-grip',
        });
        header.add_child(this._city);
        header.add_child(this._grip);
        this._card.add_child(header);

        this._heroName = new St.Label({style_class: 'azaan-hero-name'});
        this._heroSub = new St.Label({style_class: 'azaan-hero-sub'});
        this._card.add_child(this._heroName);
        this._card.add_child(this._heroSub);

        this._card.add_child(new St.Widget({style_class: 'azaan-sep', x_expand: true}));

        this._list = new St.BoxLayout({vertical: true, style_class: 'azaan-list'});
        this._card.add_child(this._list);

        this._card.add_child(new St.Widget({style_class: 'azaan-sep', x_expand: true}));
        this._foot = new St.Label({style_class: 'azaan-foot'});
        this._card.add_child(this._foot);
    }

    _render(d) {
        if (!this._card)
            return;
        if (d && d.error) {
            this._city.text = '⚠ azaan';
            this._heroName.text = 'unavailable';
            this._heroSub.text = String(d.error).slice(0, 40);
            this._list.destroy_all_children();
            this._foot.text = '';
            return;
        }
        const loc = (d && d.location) || {};
        const timings = (d && d.timings) || {};
        const current = (d && d.current) || '';
        const next = (d && d.next) || {};

        this._city.text = (loc.city || '').toUpperCase();
        if (next.prayer) {
            this._heroName.text = cap(next.prayer);
            let sub = fmt12(next.time);
            if (next.remaining)
                sub += `   ·   in ${next.remaining}`;
            this._heroSub.text = sub;
        } else {
            this._heroName.text = '';
            this._heroSub.text = '';
        }

        this._list.destroy_all_children();
        for (const key of ORDER) {
            if (!(key in timings))
                continue;
            const row = new St.BoxLayout({style_class: 'azaan-row'});
            if (key === current)
                row.add_style_class_name('azaan-row-current');
            const name = new St.Label({
                text: `${ICONS[key] || '•'}  ${cap(key)}`,
                style_class: 'azaan-name',
                x_expand: true,
            });
            const time = new St.Label({
                text: fmt12(timings[key]),
                style_class: 'azaan-time',
            });
            row.add_child(name);
            row.add_child(time);
            this._list.add_child(row);
        }

        const date = (d && d.date) || {};
        this._foot.text = date.hijri || '';
    }

    // ---- data ----
    _refresh() {
        let proc;
        try {
            proc = Gio.Subprocess.new(
                [...this._azaanCmd, '-j'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            this._render({error: String(e)});
            return;
        }
        proc.communicate_utf8_async(null, null, (p, res) => {
            let data = null;
            let errText = '';
            try {
                const [, stdout, stderr] = p.communicate_utf8_finish(res);
                errText = (stderr || '').trim();
                data = JSON.parse(stdout);
            } catch (e) {
                if (!errText)
                    errText = String(e);
            }
            if (data && !data.error) {
                this._lastGood = data;
                this._render(data);
            } else {
                // Typically a transient failure — the fetch at login often
                // runs before the network is up. Keep showing the last good
                // data if we have any, and retry soon instead of in 60 s.
                if (!this._lastGood)
                    this._render({error: (data && data.error) || errText || 'no data'});
                this._scheduleRetry();
            }
            if (!this._placed) {
                this._placed = true;
                this._place();
            }
        });
    }

    _scheduleRetry() {
        if (this._retryTimer)
            return;
        this._retryTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            this._retryTimer = 0;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- placement ----
    _place() {
        if (!this._card)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const [, natW] = this._card.get_preferred_width(-1);
        const [, natH] = this._card.get_preferred_height(-1);

        const saved = readJson(POS_FILE);
        let x, y;
        if (saved && isFinite(saved.x) && isFinite(saved.y)) {
            x = saved.x;
            y = saved.y;
        } else {
            x = mon.x + mon.width - natW - MARGIN;
            y = mon.y + Main.panel.height + MARGIN;
        }
        // keep it on-screen
        x = Math.max(mon.x, Math.min(x, mon.x + mon.width - natW));
        y = Math.max(mon.y, Math.min(y, mon.y + mon.height - natH));
        this._card.set_position(Math.round(x), Math.round(y));
    }

    // ---- dragging (plain left-drag anywhere on the card, like an icon) ----
    _onButtonPress(actor, event) {
        if (event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        const [px, py] = event.get_coords();
        this._press = {px, py, ax: this._card.x, ay: this._card.y, moved: false};
        // Grab so motion/release arrive even when the pointer outruns the card.
        this._grab = global.stage.grab(this._card);
        this._motionId = this._card.connect(
            'motion-event', this._onDragMotion.bind(this));
        this._releaseId = this._card.connect(
            'button-release-event', this._onDragEnd.bind(this));
        return Clutter.EVENT_STOP;
    }

    _onDragMotion(actor, event) {
        if (!this._press)
            return Clutter.EVENT_PROPAGATE;
        const [px, py] = event.get_coords();
        const dx = px - this._press.px;
        const dy = py - this._press.py;
        if (!this._press.moved) {
            if (Math.hypot(dx, dy) < DRAG_THRESHOLD)
                return Clutter.EVENT_STOP;
            this._press.moved = true;
            this._card.add_style_class_name('azaan-dragging');
            // macOS-style pickup: a slight lift-scale and translucency.
            // Clutter transforms only — box-shadow smears when moved.
            this._card.set_pivot_point(0.5, 0.5);
            this._card.ease({
                scale_x: 1.04,
                scale_y: 1.04,
                opacity: 210,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        this._card.set_position(
            Math.round(this._press.ax + dx),
            Math.round(this._press.ay + dy));
        return Clutter.EVENT_STOP;
    }

    _onDragEnd() {
        const moved = this._press && this._press.moved;
        this._endDrag();
        if (moved)
            this._dropCard();
        return Clutter.EVENT_STOP;
    }

    _dropCard() {
        // Snap back on-screen if dropped hanging off an edge, then save.
        const mon = Main.layoutManager.findMonitorForActor(this._card) ||
            Main.layoutManager.primaryMonitor;
        let x = this._card.x;
        let y = this._card.y;
        if (mon) {
            x = Math.max(mon.x, Math.min(x, mon.x + mon.width - this._card.width));
            y = Math.max(mon.y, Math.min(y, mon.y + mon.height - this._card.height));
        }
        x = Math.round(x);
        y = Math.round(y);
        this._card.set_position(x, y);
        writeJson(POS_FILE, {x, y});
    }

    _endDrag() {
        if (this._motionId && this._card) {
            this._card.disconnect(this._motionId);
            this._motionId = 0;
        }
        if (this._releaseId && this._card) {
            this._card.disconnect(this._releaseId);
            this._releaseId = 0;
        }
        if (this._grab) {
            this._grab.dismiss();
            this._grab = null;
        }
        if (this._card) {
            this._card.remove_style_class_name('azaan-dragging');
            this._card.ease({
                scale_x: 1,
                scale_y: 1,
                opacity: 255,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        this._press = null;
    }
}
