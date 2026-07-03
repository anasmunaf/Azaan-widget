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

/**
 * Is the GNOME-extension mode active? If so, starting the standalone window
 * would put a second widget on screen — the classic footgun.
 */
function extensionEnabled() {
  if (!fs.existsSync(path.join(EXT_DEST, "metadata.json"))) return false;
  // gsettings is locale-independent; gnome-extensions output is translated.
  const g = spawnSync(
    "gsettings",
    ["get", "org.gnome.shell", "enabled-extensions"],
    { encoding: "utf8" }
  );
  if (g.status === 0) return g.stdout.includes(EXT_UUID);
  const r = spawnSync("gnome-extensions", ["list", "--enabled"], {
    encoding: "utf8",
  });
  return r.status === 0 && r.stdout.includes(EXT_UUID);
}

function warnExtensionActive(cmdName) {
  console.log(
    C.yellow("• The GNOME extension mode is active — the widget is already part of your desktop.")
  );
  console.log(`  \`${cmdName}\` runs the ${C.bold("standalone window")} widget, which would show a ${C.bold("second")} copy.`);
  console.log();
  console.log("  To reload prayer data: it refreshes itself every minute — nothing to do.");
  console.log("  To switch to window mode:  " + C.bold("azaan-widget disable-extension") + C.dim(" first, then retry."));
  console.log("  To really run both:        " + C.bold(`azaan-widget ${cmdName} --force`));
}

function isGnome() {
  return /GNOME/i.test(process.env.XDG_CURRENT_DESKTOP || "");
}

/** Copy the extension into the user's extensions dir + write its config. */
function installExtensionFiles() {
  fs.mkdirSync(EXT_DEST, { recursive: true });
  for (const f of ["metadata.json", "extension.js", "stylesheet.css"]) {
    fs.copyFileSync(path.join(EXT_SRC, f), path.join(EXT_DEST, f));
  }
  // Absolute node + script so the azaan call works inside the gnome-shell
  // session, where nvm/npm bin dirs aren't on PATH.
  ensureConfigDir();
  fs.writeFileSync(EXT_CONFIG, JSON.stringify({ azaanCmd: azaanArgv() }, null, 2));
}

/** Extension state via D-Bus (locale-independent). 1 = active. */
function extensionState() {
  const r = spawnSync(
    "gdbus",
    ["call", "--session",
      "--dest", "org.gnome.Shell.Extensions",
      "--object-path", "/org/gnome/Shell/Extensions",
      "--method", "org.gnome.Shell.Extensions.GetExtensionInfo", EXT_UUID],
    { encoding: "utf8" }
  );
  if (r.status === 0) {
    const m = /'state': <(\d+)/.exec(r.stdout);
    if (m) return parseInt(m[1], 10);
  }
  return 0;
}

function waitForActive(ms) {
  const t0 = Date.now();
  for (;;) {
    if (extensionState() === 1) return true;
    if (Date.now() - t0 > ms) return false;
    spawnSync("sleep", ["0.3"]);
  }
}

// ---- commands ---------------------------------------------------------------

/**
 * `start` picks the best mode by itself: on GNOME the widget becomes part of
 * the desktop via the shell extension; elsewhere (or with --window) it runs
 * as a standalone always-below window.
 */
function cmdStart(opts = {}) {
  if (os.platform() !== "linux") {
    console.error(
      C.red("✗ azaan-widget runs on Linux (GNOME/X11 or XWayland) only.")
    );
    process.exit(1);
  }
  if (!opts.window && isGnome()) return startExtension();
  return startWindow(opts);
}

function startExtension() {
  // Make sure the window mode isn't also running — one widget only.
  stopWindowProc({ quiet: true });
  try { fs.unlinkSync(AUTOSTART); } catch (_) {}

  installExtensionFiles();
  const ok = gnomeEnable(EXT_UUID);
  if (waitForActive(4000)) {
    console.log(C.green("✓ Widget is on your desktop."));
    console.log(C.dim("  Part of the desktop like an icon — drag it anywhere; it locks where you drop it."));
    console.log(C.dim("  It comes back on every login. Remove it with: azaan-widget stop"));
    return;
  }
  console.log(C.green("✓ Widget installed") + (ok ? C.green(" and enabled") : ""));
  if (!ok)
    console.log(C.yellow("• Couldn't enable it automatically — run: gnome-extensions enable " + EXT_UUID));
  console.log(C.bold("  Log out and back in to see it."));
  console.log(C.dim("  (The running GNOME session can't always load a fresh extension.)"));
}

function startWindow(opts = {}) {
  if (!opts.force && extensionEnabled()) {
    warnExtensionActive("start --window");
    return;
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

/** Kill the standalone window process (pidfile). Returns true if one ran. */
function stopWindowProc({ quiet } = {}) {
  const pid = readPid();
  if (!pid) return false;
  try {
    process.kill(pid, "SIGTERM");
  } catch (_) {}
  try {
    fs.unlinkSync(PID_FILE);
  } catch (_) {}
  if (!quiet) console.log(C.green("✓ Standalone window stopped."));
  return true;
}

/** `stop` removes the widget from the screen, whichever mode is active. */
function cmdStop() {
  let did = false;
  if (extensionEnabled()) {
    spawnSync("gnome-extensions", ["disable", EXT_UUID], { encoding: "utf8" });
    console.log(C.green("✓ Widget removed from the desktop.") + C.dim("  (`azaan-widget start` brings it back)"));
    did = true;
  }
  if (stopWindowProc()) did = true;
  if (!did) console.log(C.dim("• Widget is not running."));
  return did;
}

function cmdRestart(opts = {}) {
  if (!opts.window && extensionEnabled()) {
    spawnSync("gnome-extensions", ["disable", EXT_UUID], { encoding: "utf8" });
    const ok = gnomeEnable(EXT_UUID);
    if (ok && waitForActive(4000)) console.log(C.green("✓ Widget reloaded."));
    else console.log(C.yellow("• Re-enabled; log out/in if it doesn't reappear."));
    return;
  }
  stopWindowProc({ quiet: true });
  setTimeout(() => cmdStart(opts), 400);
}

function cmdStatus() {
  const extOn = extensionEnabled();
  console.log(
    "  desktop mode (GNOME extension): " +
      (extOn
        ? extensionState() === 1 ? C.green("● on") : C.yellow("● enabled (loads at next login)")
        : C.dim("○ off"))
  );
  const pid = readPid();
  console.log(
    "  window mode (standalone):       " +
      (pid ? C.green(`● running (pid ${pid})`) : C.dim("○ stopped"))
  );
  console.log(
    C.dim("  window-mode autostart: ") +
      (fs.existsSync(AUTOSTART) ? C.green("enabled") : C.dim("disabled"))
  );
}

function cmdInstall(opts = {}) {
  if (!opts.force && extensionEnabled()) {
    warnExtensionActive("install");
    return;
  }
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

/** Disable + delete the GNOME extension. Returns true if it was installed. */
function removeExtension({ quiet } = {}) {
  const installed = fs.existsSync(EXT_DEST);
  if (installed) {
    spawnSync("gnome-extensions", ["disable", EXT_UUID], { encoding: "utf8" });
    fs.rmSync(EXT_DEST, { recursive: true, force: true });
    console.log(C.green("✓ GNOME extension disabled and removed."));
    console.log(C.dim("  Log out/in to fully unload it from the running session."));
  } else if (!quiet) {
    console.log(C.dim("• GNOME extension was not installed."));
  }
  return installed;
}

/**
 * Remove the npm package we are running from, when that is safely
 * detectable (a global npm install). A running node process keeps its
 * loaded script in memory, so deleting our own files mid-run is fine.
 */
function selfRemovePackage() {
  const nm = `${path.sep}node_modules${path.sep}`;
  if (!PKG_ROOT.includes(nm)) {
    console.log(C.dim("  (Running from a source checkout — no npm package to remove.)"));
    return;
  }
  if (PKG_ROOT.includes(`${path.sep}_npx${path.sep}`)) {
    console.log(C.dim("  (Ran via npx — nothing installed globally to remove.)"));
    return;
  }
  // Use the npm that belongs to the running node (nvm-safe), else PATH.
  let npm = path.join(path.dirname(process.execPath), "npm");
  if (!fs.existsSync(npm)) npm = "npm";
  const rootG = spawnSync(npm, ["root", "-g"], { encoding: "utf8" });
  const globalRoot = rootG.status === 0 ? rootG.stdout.trim() : "";
  if (!globalRoot || !PKG_ROOT.startsWith(globalRoot + path.sep)) {
    console.log(C.dim("  Installed as a project dependency — remove it with `npm uninstall azaan-widget` in that project."));
    return;
  }
  const r = spawnSync(npm, ["uninstall", "-g", "azaan-widget"], { encoding: "utf8" });
  if (r.status === 0)
    console.log(C.green("✓ npm package removed") + C.dim(" (npm uninstall -g azaan-widget)"));
  else
    console.log(C.yellow("• Couldn't remove the npm package automatically — run: npm uninstall -g azaan-widget"));
}

/**
 * Full teardown in one command: stop the standalone window, remove its
 * autostart, disable + delete the GNOME extension, and finally uninstall
 * the npm package itself (when running from a global npm install).
 */
function cmdUninstall() {
  let didSomething = false;
  if (stopWindowProc({ quiet: true })) {
    console.log(C.green("✓ Standalone widget stopped."));
    didSomething = true;
  }
  try {
    fs.unlinkSync(AUTOSTART);
    console.log(C.green("✓ Autostart removed."));
    didSomething = true;
  } catch (_) {}
  if (removeExtension({ quiet: true })) didSomething = true;
  if (!didSomething)
    console.log(C.dim("• No widget was installed or running."));
  selfRemovePackage();
  if (didSomething)
    console.log(C.dim("  Config kept in ~/.config/azaan-widget (delete it to reset positions)."));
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
  if (process.env.XDG_CURRENT_DESKTOP && !isGnome()) {
    console.log(C.yellow("• This is the GNOME Shell extension; you don't appear to be on GNOME."));
  }
  startExtension();
}

function cmdDisableExtension() {
  removeExtension();
}

function help() {
  console.log(`
${C.bold("azaan-widget")} — prayer times on your desktop (GNOME/Linux)

${C.bold("Usage")}
  azaan-widget [command]

${C.bold("Commands")}
  start        Put the widget on your desktop. On GNOME it becomes part of
               the desktop itself — like an icon, draggable, back on every
               login. Elsewhere it runs as a small always-below window.
  stop         Remove the widget from the desktop
  uninstall    Remove everything: widget, autostart, and the npm package
  status       Show what's installed and running
  doctor       Check prerequisites
  help         Show this help

${C.bold("Advanced")}
  restart              Reload the widget
  start --window       Force the standalone-window mode (any X11 desktop)
    --corner <pos>       top-right | top-left | bottom-right | bottom-left
    --layer <mode>       below (draggable) | desktop (fused, not draggable)
    --foreground         run attached to the terminal (debugging)
    --force              allow a window alongside the extension mode
  install              Autostart the standalone window on login
  enable-extension     Same as start on GNOME (kept for compatibility)
  disable-extension    Disable + delete the GNOME extension only

${C.bold("Moving it")}
  GNOME mode: drag the card anywhere. Window mode: drag its ⠿ handle.

${C.bold("Getting started")}
  npm install -g azaan-widget
  azaan-widget start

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
    else if (a === "--force") opts.force = true;
    else if (a === "--window" || a === "-w") opts.window = true;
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
