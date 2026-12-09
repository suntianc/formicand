/**
 * Desktop applications the Agent never observes or operates, whatever the request or a page says.
 * Local terminals run commands outside the Agent's own command permissions; password managers,
 * the keychain and system authorization dialogs hold or release secrets; Formicand's and the
 * personal Agent's own windows would let the Agent approve itself. A web terminal is a page and follows the browser rules.
 */
type Category = "terminal" | "passwords" | "keychain" | "authorization" | "formicand";

const LABELS: Record<Category, string> = {
  terminal: "本机终端",
  passwords: "密码管理器",
  keychain: "钥匙串",
  authorization: "系统授权弹窗",
  formicand: "Formicand 自身"
};

const MACOS_BUNDLES = new Map<string, Category>(
  Object.entries({
    "com.apple.terminal": "terminal",
    "com.googlecode.iterm2": "terminal",
    "dev.warp.warp-stable": "terminal",
    "dev.warp.warp-preview": "terminal",
    "net.kovidgoyal.kitty": "terminal",
    "org.alacritty": "terminal",
    "io.alacritty": "terminal",
    "com.github.wez.wezterm": "terminal",
    "co.zeit.hyper": "terminal",
    "com.mitchellh.ghostty": "terminal",
    "org.tabby": "terminal",
    "com.superlogical.rex": "terminal",
    "com.raphaelamorim.rio": "terminal",
    "dev.commandline.waveterm": "terminal",
    "com.termius-dmg.mac": "terminal",
    "com.1password.1password": "passwords",
    "com.agilebits.onepassword7": "passwords",
    "com.bitwarden.desktop": "passwords",
    "org.keepassxc.keepassxc": "passwords",
    "com.lastpass.lastpass": "passwords",
    "in.sinew.enpass-desktop": "passwords",
    "com.apple.passwords": "passwords",
    "me.proton.pass.electron": "passwords",
    "com.markmcguill.strongbox.mac": "passwords",
    "com.hicknhacksoftware.macpass": "passwords",
    "com.apple.keychainaccess": "keychain",
    "com.apple.securityagent": "authorization",
    "com.apple.localauthentication.uiagent": "authorization"
  })
);

/** Windows reports the executable name, without its directory. */
const WINDOWS_EXECUTABLES = new Map<string, Category>(
  Object.entries({
    windowsterminal: "terminal",
    wt: "terminal",
    openconsole: "terminal",
    conhost: "terminal",
    cmd: "terminal",
    powershell: "terminal",
    powershell_ise: "terminal",
    pwsh: "terminal",
    mintty: "terminal",
    alacritty: "terminal",
    "wezterm-gui": "terminal",
    tabby: "terminal",
    hyper: "terminal",
    warp: "terminal",
    conemu: "terminal",
    conemu64: "terminal",
    putty: "terminal",
    mobaxterm: "terminal",
    "1password": "passwords",
    bitwarden: "passwords",
    keepassxc: "passwords",
    keepass: "passwords",
    lastpass: "passwords",
    enpass: "passwords",
    "proton pass": "passwords",
    consent: "authorization",
    credentialuibroker: "authorization",
    logonui: "authorization",
    formicand: "formicand",
    "formicand dev": "formicand"
  })
);

/** Names an Agent may pass to open an application; the window check above still applies after launch. */
const APPLICATION_NAMES = new Map<string, Category>(
  Object.entries({
    terminal: "terminal",
    终端: "terminal",
    iterm: "terminal",
    iterm2: "terminal",
    "windows terminal": "terminal",
    "command prompt": "terminal",
    rex: "terminal",
    ghostty: "terminal",
    kitty: "terminal",
    wezterm: "terminal",
    passwords: "passwords",
    密码: "passwords",
    "1password 7": "passwords",
    "keychain access": "keychain",
    钥匙串访问: "keychain",
    "formicand dev": "formicand",
    "formicand agent": "formicand"
  })
);

/**
 * Linux windows are named by app ID (Wayland) or WM class (X11), lower case; the driver also marks
 * any window it finds a terminal program behind. The last dot segment of an app ID is matched too.
 */
const LINUX_APPLICATIONS = new Map<string, Category>(
  Object.entries({
    "org.gnome.terminal": "terminal",
    "gnome-terminal-server": "terminal",
    "org.gnome.console": "terminal",
    kgx: "terminal",
    "org.gnome.ptyxis": "terminal",
    "org.kde.konsole": "terminal",
    konsole: "terminal",
    kitty: "terminal",
    alacritty: "terminal",
    "org.wezfurlong.wezterm": "terminal",
    foot: "terminal",
    footclient: "terminal",
    xterm: "terminal",
    urxvt: "terminal",
    "xfce4-terminal": "terminal",
    tilix: "terminal",
    "com.gexperts.tilix": "terminal",
    terminator: "terminal",
    "com.mitchellh.ghostty": "terminal",
    "com.system76.cosmicterm": "terminal",
    st: "terminal",
    guake: "terminal",
    tilda: "terminal",
    yakuake: "terminal",
    "org.kde.yakuake": "terminal",
    "com.raggesilver.blackbox": "terminal",
    "org.keepassxc.keepassxc": "passwords",
    keepassxc: "passwords",
    "1password": "passwords",
    bitwarden: "passwords",
    "com.bitwarden.desktop": "passwords",
    "org.gnome.seahorse.application": "keychain",
    seahorse: "keychain",
    "org.kde.kwalletmanager5": "keychain",
    "org.kde.kwalletmanager": "keychain",
    "polkit-gnome-authentication-agent-1": "authorization",
    "org.kde.polkit-kde-authentication-agent-1": "authorization",
    "gcr-prompter": "authorization",
    "org.gnome.shell.portal-helper": "authorization"
  })
);

const FORMICAND_BUNDLE = "io.github.suntianc.formicand";
/** The personal Agent's own programs, which may run outside an app bundle; matched by name on every platform. */
const AGENT_PROGRAMS = new Set(["formicand agent", "formicand-agent-menu", "formicand-agent-host"]);
/** A console window belongs to the program running in it (wsl, ssh, python), so its class decides. */
const WINDOWS_CONSOLE_CLASSES = new Set([
  "consolewindowclass",
  "cascadia_hosting_window_class",
  "pseudoconsolewindow",
  "mintty",
  "virtualconsoleclass"
]);

const executable = (application: string) =>
  application
    .trim()
    .toLowerCase()
    .replace(/\.(exe|app)$/, "");

function category(window: { bundleId: string; application: string }): Category | undefined {
  const bundle = window.bundleId.toLowerCase();
  if (bundle === FORMICAND_BUNDLE || bundle.startsWith(FORMICAND_BUNDLE + ".")) return "formicand";
  if (AGENT_PROGRAMS.has(executable(window.application))) return "formicand";
  if (bundle.startsWith("linux-terminal:")) return "terminal";
  if (bundle.startsWith("linux:")) {
    const application = bundle.slice("linux:".length);
    return (
      LINUX_APPLICATIONS.get(application) ??
      LINUX_APPLICATIONS.get(application.split(".").at(-1) ?? "") ??
      (application.startsWith("formicand") ? "formicand" : undefined) ??
      // Terminals the list misses (mate-terminal, lxterminal, qterminal, terminology, …) nearly all say so.
      // This also blocks other apps with "term" in their ID, on purpose: blocking too much is the safe side.
      (application.includes("term") ? "terminal" : undefined)
    );
  }
  // Windows identities look like win:<pid>:<started>:<thread>:<class>; the application is the executable.
  if (bundle.startsWith("win:")) {
    const windowClass = bundle.split(":").slice(4).join(":");
    return WINDOWS_CONSOLE_CLASSES.has(windowClass)
      ? "terminal"
      : WINDOWS_EXECUTABLES.get(executable(window.application));
  }
  return MACOS_BUNDLES.get(bundle);
}

/** Returns why the window is off limits, or undefined when the Agent may use it. */
export function blockedWindowReason(window: { bundleId: string; application: string }) {
  const found = category(window);
  return found && LABELS[found];
}

/** Checks an application name or bundle ID before launching it. */
export function blockedApplicationReason(app: string) {
  const name = executable(app);
  const found =
    category({ bundleId: name, application: name }) ??
    WINDOWS_EXECUTABLES.get(name) ??
    LINUX_APPLICATIONS.get(name) ??
    APPLICATION_NAMES.get(name);
  return found && LABELS[found];
}
