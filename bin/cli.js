#!/usr/bin/env node
"use strict";

/**
 * azaan-widget — CLI launcher for the GNOME desktop prayer-times widget.
 *
 * The widget itself is a Python/GTK3 app (src/azaan_widget.py). This launcher
 * wires up the `azaan` data source, runs the widget detached, and manages an
 * autostart entry so it returns on login.
 */

const { spawn, spawnSync, execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PKG_ROOT = path.resolve(__dirname, "..");
const PY_SCRIPT = path.join(PKG_ROOT, "src", "azaan_widget.py");
const CONFIG_DIR = path.join(os.homedir(), ".config", "azaan-widget");
const PID_FILE = path.join(CONFIG_DIR, "widget.pid");
const AUTOSTART = path.join(
  os.homedir(),
  ".config",
  "autostart",
  "azaan-widget.desktop"
);

// GNOME Shell extension (the "embedded in the wallpaper + draggable" mode)
const EXT_UUID = "azaan-widget@anasmunaf.github.io";
const EXT_SRC = path.join(PKG_ROOT, "extension");
const EXT_DEST = path.join(
  os.homedir(),
  ".local",
  "share",
  "gnome-shell",
  "extensions",
  EXT_UUID
);
const EXT_CONFIG = path.join(CONFIG_DIR, "ext-config.json");

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

function shquote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** Build the shell command string the Python widget uses to call azaan. */
function azaanCmd() {
  if (process.env.AZAAN_CMD) return process.env.AZAAN_CMD;
  try {
    const pjPath = require.resolve("azaan/package.json", { paths: [PKG_ROOT] });
    const pj = require(pjPath);
    let bin = pj.bin;
    if (bin && typeof bin === "object") bin = bin.azaan || Object.values(bin)[0];
    if (bin) {
      const binPath = path.join(path.dirname(pjPath), bin);
      return `${shquote(process.execPath)} ${shquote(binPath)}`;
    }
  } catch (_) {
    /* fall through — Python will discover azaan from PATH/npx */
  }
  return "";
}

/** The azaan invocation as an argv array — used by the GNOME extension. */
function azaanArgv() {
  try {
    const pjPath = require.resolve("azaan/package.json", { paths: [PKG_ROOT] });
    const pj = require(pjPath);
    let bin = pj.bin;
    if (bin && typeof bin === "object") bin = bin.azaan || Object.values(bin)[0];
    if (bin) return [process.execPath, path.join(path.dirname(pjPath), bin)];
  } catch (_) {}
  return ["azaan"];
}

function childEnv(extra = {}) {
  const env = { ...process.env, GDK_BACKEND: "x11" };
  const cmd = azaanCmd();
  if (cmd) env.AZAAN_CMD = cmd;
  return { ...env, ...extra };
}

function ensureConfigDir() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

function readPid() {
  try {
    const pid = parseInt(fs.readFileSync(PID_FILE, "utf8").trim(), 10);
    if (pid > 0) {
      process.kill(pid, 0); // throws if not alive
      return pid;
    }
  } catch (_) {}
  return null;
}

function python() {
  return process.env.PYTHON || "python3";
}

function checkPython() {
  const r = spawnSync(python(), ["--version"], { encoding: "utf8" });
  return r.status === 0;
}

function checkGtk() {
  const r = spawnSync(
    python(),
    ["-c", "import gi; gi.require_version('Gtk','3.0'); from gi.repository import Gtk"],
    { encoding: "utf8" }
  );
  return r.status === 0;
}

// ---- commands ---------------------------------------------------------------

function cmdStart(opts = {}) {
  if (os.platform() !== "linux") {
    console.error(
      C.red("✗ azaan-widget runs on Linux (GNOME/X11 or XWayland) only.")
    );
    process.exit(1);
  }
  if (!checkPython() || !checkGtk()) {
    console.error(C.red("✗ Missing Python 3 + GTK 3 (PyGObject)."));
    console.error("  Run " + C.bold("azaan-widget doctor") + " for install hints.");
    process.exit(1);
  }
  const existing = readPid();
  if (existing) {
    console.log(C.yellow(`• Widget already running (pid ${existing}).`));
    console.log("  Use " + C.bold("azaan-widget restart") + " to reload it.");
    return;
  }
  ensureConfigDir();
  const extra = {};
  if (opts.corner) extra.AZAAN_CORNER = opts.corner;
  if (opts.layer) extra.AZAAN_LAYER = opts.layer;
  const env = childEnv(extra);

  if (opts.foreground) {
    const r = spawnSync(python(), ["-u", PY_SCRIPT], { env, stdio: "inherit" });
    process.exit(r.status || 0);
  }

  const out = fs.openSync(path.join(CONFIG_DIR, "widget.log"), "a");
  const child = spawn(python(), ["-u", PY_SCRIPT], {
    env,
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  fs.writeFileSync(PID_FILE, String(child.pid));
  console.log(C.green(`✓ Widget started`) + C.dim(` (pid ${child.pid})`));
  console.log(C.dim("  Pinned to your desktop. Press Super+D to reveal it."));
}

function cmdStop({ quiet } = {}) {
  const pid = readPid();
  if (!pid) {
    if (!quiet) console.log(C.dim("• Widget is not running."));
    return false;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (_) {}
  try {
    fs.unlinkSync(PID_FILE);
  } catch (_) {}
  if (!quiet) console.log(C.green("✓ Widget stopped."));
  return true;
}

function cmdRestart(opts) {
  cmdStop({ quiet: true });
  setTimeout(() => cmdStart(opts), 400);
}

function cmdStatus() {
  const pid = readPid();
  if (pid) console.log(C.green(`● running`) + C.dim(` (pid ${pid})`));
  else console.log(C.dim("○ stopped"));
  console.log(
    C.dim("  autostart: ") +
      (fs.existsSync(AUTOSTART) ? C.green("enabled") : C.dim("disabled"))
  );
}

function cmdInstall(opts = {}) {
  ensureConfigDir();
  fs.mkdirSync(path.dirname(AUTOSTART), { recursive: true });
  // Absolute node + cli.js path so it works even when npm's global bin (or
  // nvm) isn't on the login-session PATH.
  const exec =
    `${process.execPath} ${path.join(__dirname, "cli.js")} start` +
    (opts.corner ? ` --corner ${opts.corner}` : "") +
    (opts.layer ? ` --layer ${opts.layer}` : "");
  const desktop = [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Azaan Widget",
    "Comment=Prayer-times desktop widget",
    `Exec=${exec}`,
    "Icon=preferences-system-time",
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "X-GNOME-Autostart-Delay=8",
    "Categories=Utility;",
    "",
  ].join("\n");
  fs.writeFileSync(AUTOSTART, desktop);
  console.log(C.green("✓ Autostart enabled") + C.dim(` (${AUTOSTART})`));
  console.log(C.dim("  The widget will launch automatically on login."));
}

function cmdUninstall() {
  cmdStop({ quiet: true });
  try {
    fs.unlinkSync(AUTOSTART);
    console.log(C.green("✓ Autostart removed."));
  } catch (_) {
    console.log(C.dim("• Autostart was not enabled."));
  }
}

function cmdDoctor() {
  const line = (ok, label, hint) =>
    console.log(
      (ok ? C.green("✓") : C.red("✗")) + " " + label + (ok ? "" : C.dim("  → " + hint))
    );
  console.log(C.bold("azaan-widget doctor\n"));
  line(os.platform() === "linux", "Linux platform", "this widget is Linux/GNOME only");
  const sess = process.env.XDG_SESSION_TYPE || "unknown";
  console.log(C.dim(`  session: ${sess}, desktop: ${process.env.XDG_CURRENT_DESKTOP || "?"}`));
  line(checkPython(), "Python 3", "sudo apt install python3");
  line(
    checkGtk(),
    "GTK 3 + PyGObject",
    "sudo apt install python3-gi gir1.2-gtk-3.0   (Fedora: python3-gobject gtk3)"
  );
  let azaanOk = false;
  try {
    const cmd = azaanCmd();
    const parts = cmd ? cmd.match(/'[^']*'|\S+/g).map((s) => s.replace(/^'|'$/g, "")) : ["azaan"];
    const r = spawnSync(parts[0], parts.slice(1).concat(["-v"]), { encoding: "utf8" });
    azaanOk = r.status === 0;
  } catch (_) {}
  line(azaanOk, "azaan CLI (prayer data)", "bundled as a dependency; try reinstalling");
  console.log("\n" + C.dim("If all check, run: ") + C.bold("azaan-widget start"));
}

function gnomeEnable(uuid) {
  // Prefer the official tool; fall back to editing the gsettings key directly
  // (needed when the shell hasn't scanned a freshly-copied extension yet).
  let r = spawnSync("gnome-extensions", ["enable", uuid], { encoding: "utf8" });
  if (r.status === 0) return true;
  try {
    const get = spawnSync(
      "gsettings",
      ["get", "org.gnome.shell", "enabled-extensions"],
      { encoding: "utf8" }
    );
    if (get.status !== 0) return false;
    let list = [];
    const raw = get.stdout.trim().replace(/^@as\s+/, "").replace(/'/g, '"');
    try { list = JSON.parse(raw); } catch (_) { list = []; }
    if (!list.includes(uuid)) list.push(uuid);
    const variant = "[" + list.map((s) => `'${s}'`).join(", ") + "]";
    const set = spawnSync(
      "gsettings",
      ["set", "org.gnome.shell", "enabled-extensions", variant],
      { encoding: "utf8" }
    );
    return set.status === 0;
  } catch (_) {
    return false;
  }
}

function cmdEnableExtension() {
  if (process.env.XDG_CURRENT_DESKTOP && !/GNOME/i.test(process.env.XDG_CURRENT_DESKTOP)) {
    console.log(C.yellow("• This is the GNOME Shell extension; you don't appear to be on GNOME."));
  }
  // Stop the standalone GTK window + its autostart so we don't run two widgets.
  cmdStop({ quiet: true });
  try { fs.unlinkSync(AUTOSTART); } catch (_) {}

  // Install the extension files.
  fs.mkdirSync(EXT_DEST, { recursive: true });
  for (const f of ["metadata.json", "extension.js", "stylesheet.css"]) {
    fs.copyFileSync(path.join(EXT_SRC, f), path.join(EXT_DEST, f));
  }
  // Write the azaan command the extension should spawn (absolute node + script
  // so it works inside the gnome-shell session, with no nvm on PATH).
  ensureConfigDir();
  fs.writeFileSync(EXT_CONFIG, JSON.stringify({ azaanCmd: azaanArgv() }, null, 2));

  const ok = gnomeEnable(EXT_UUID);
  console.log(C.green("✓ Extension installed") + C.dim(` (${EXT_DEST})`));
  console.log(
    (ok ? C.green("✓") : C.yellow("•")) +
      " Enabled in settings" +
      (ok ? "" : " (run: gnome-extensions enable " + EXT_UUID + ")")
  );
  console.log();
  console.log(C.bold("  One more step:") + " log out and back in to load it.");
  console.log(C.dim("  (Wayland can't hot-load a new extension into the running session.)"));
  console.log(C.dim("  After login it appears on your desktop; drag the ⠿ handle to move it."));
}

function cmdDisableExtension() {
  spawnSync("gnome-extensions", ["disable", EXT_UUID], { encoding: "utf8" });
  try {
    fs.rmSync(EXT_DEST, { recursive: true, force: true });
    console.log(C.green("✓ Extension disabled and removed."));
  } catch (_) {
    console.log(C.dim("• Extension was not installed."));
  }
  console.log(C.dim("  Log out/in to fully unload it from the running session."));
}

function help() {
  console.log(`
${C.bold("azaan-widget")} — macOS-style prayer-times desktop widget for GNOME/Linux

${C.bold("Usage")}
  azaan-widget [command] [options]

${C.bold("Commands")}
  start            Launch the widget (default), pinned to the desktop
  stop             Stop the running widget
  restart          Reload the widget
  status           Show running / autostart status
  install          Enable autostart on login (window mode)
  uninstall        Disable autostart and stop the widget

  ${C.bold("GNOME desktop mode (recommended on GNOME)")}
  enable-extension   Install + enable the GNOME Shell extension: the widget
                     becomes part of the desktop (never in overview/alt-tab,
                     no window transitions) and is draggable. Log out/in after.
  disable-extension  Remove the GNOME Shell extension

  doctor           Check prerequisites (Python, GTK, azaan)
  help             Show this help

${C.bold("Options")}
  --corner <pos>   top-right (default) | top-left | bottom-right | bottom-left
  --layer <mode>   below (default, draggable) | desktop (fused to wallpaper,
                   not draggable)
  --foreground     Run in the foreground (don't detach) — useful for debugging

${C.bold("Moving it")}
  Hold and drag the small ⠿ handle (top-right of the card) to reposition;
  release to lock it there. Stays put otherwise. (Drag needs --layer below.)

${C.bold("Examples")}
  npx azaan-widget                 # run it once
  azaan-widget install             # start automatically on login
  azaan-widget start --corner bottom-left
  azaan-widget doctor

${C.dim("Prayer data from the `azaan` CLI · https://www.npmjs.com/package/azaan")}
`);
}

// ---- arg parsing ------------------------------------------------------------

function parse(argv) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--corner") opts.corner = argv[++i];
    else if (a === "--layer") opts.layer = argv[++i];
    else if (a === "--foreground" || a === "-f") opts.foreground = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else positional.push(a);
  }
  return { cmd: positional[0] || "start", opts };
}

function main() {
  const { cmd, opts } = parse(process.argv.slice(2));
  if (opts.help) return help();
  switch (cmd) {
    case "start": return cmdStart(opts);
    case "stop": return cmdStop();
    case "restart": return cmdRestart(opts);
    case "status": return cmdStatus();
    case "install": return cmdInstall(opts);
    case "uninstall": return cmdUninstall();
    case "enable-extension":
    case "install-extension": return cmdEnableExtension();
    case "disable-extension":
    case "uninstall-extension": return cmdDisableExtension();
    case "doctor": return cmdDoctor();
    case "help": return help();
    default:
      console.error(C.red(`Unknown command: ${cmd}`));
      help();
      process.exit(1);
  }
}

main();
