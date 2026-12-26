// Adapted from T3 Code 450315e7 ClaudeHome.ts (MIT). See THIRD_PARTY_NOTICES.md.
// Keep the user's HOME and program homes. In particular, never inherit the parent Claude/Codex
// session, an API credential, an Electron Node bootstrap or Formicand's private environment.
import { proxyEnvironment } from "../kit/model/http-transport.js";

const INHERITED = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PATH",
  "LANG",
  "TZ",
  "TMP",
  "TEMP",
  "TMPDIR",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "APPDATA",
  "PROGRAMDATA",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROCESSOR_ARCHITECTURE",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "TERM",
  "COLORTERM",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "ANTIGRAVITY_HOME",
  "GEMINI_HOME",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_UNIFIED_LOGIN",
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS"
]);

export function localProgramEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of Object.keys(source)) {
    if (INHERITED.has(name.toUpperCase()) || name.startsWith("LC_")) env[name] = source[name];
  }
  return env;
}

/** Build tools need the user's complete development environment (including Git and SSH).
 * Drop parent sessions as in T3 ClaudeHome.ts. Even a user-exported API key can make
 * a logged-in CLI charge the API account instead of using the subscription. */
export function localRunEnvironment(source: NodeJS.ProcessEnv, path: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (
      /^(FORMICAND_|PI_|ELECTRON_|CLAUDE_CODE_|ANTHROPIC_|OPENAI_|AZURE_OPENAI_|CODEX_(?:THREAD|SESSION|SHELL|SANDBOX|INTERNAL|TURN|PARENT|RUN|EXEC|MANAGED|HISTORY|CI|ORIGINATOR|APP_SERVER|IPC|WS)_?)/i.test(
        name
      ) ||
      /^(PATH|CLAUDECODE|CLAUDE_EFFORT|CLAUDE_PID|CLAUDE_AGENT_SDK_VERSION|NODE_OPTIONS|NODE_CHANNEL_FD|NODE_CHANNEL_SERIALIZATION_MODE|NODE_UNIQUE_ID)$/i.test(
        name
      ) ||
      /(?:^|_)(?:KEY|APIKEY|ACCESS_KEY_ID|TOKEN|SECRET|PASSWORD|CREDENTIALS)$/i.test(name)
    )
      continue;
    env[name] = value;
  }
  env.PATH = path;
  // Keep project proxies, but never forward the authenticated tool connection to them.
  return proxyEnvironment({}, env);
}
