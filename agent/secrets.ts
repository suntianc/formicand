import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findExecutable } from "../src/kit/executable.js";
import { type Exec, installedVersion, runCommand, settledRename } from "../src/kit/install/versions.js";
import { pathExists } from "../src/kit/path-exists.js";

/** The secret every data home has, from the first start on; identity.ts keeps it. */
export const IDENTITY_KEY = "identity-key";

/** Where the secrets of one data home live; each data home keeps its own. */
export type SecretStoreKind = "keychain" | "windows" | "secret-tool" | "file";

export interface SecretStore {
  kind: SecretStoreKind;
  /** undefined when nothing is saved under this name. */
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}

/** The native host built next to the compiled service (scripts/build-agent-host.mjs). */
export function nativeHostPath(platform: NodeJS.Platform = process.platform): string {
  return fileURLToPath(
    new URL(
      platform === "win32" ? "./native/formicand-agent-host.exe" : "./native/formicand-agent-host",
      import.meta.url
    )
  );
}

/** The app folder this module runs from. */
const ownRoot = () => fileURLToPath(new URL("../..", import.meta.url)).replace(/[\\/]$/, "");

const NAME = /^[a-z][a-z0-9-]{0,63}$/;
function checkName(name: string) {
  if (!NAME.test(name)) throw new Error(`密钥名称不合法：${name}`);
}

class SecretCommandError extends Error {
  constructor(
    command: string,
    readonly code: number | null,
    readonly stderr: string
  ) {
    super(stderr || `${command} 退出码 ${String(code)}`);
  }
}

/** Run a helper with the secret on stdin, never on the command line where other processes can see it. */
function runHelper(command: string, args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const stdout: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    // A helper that exits before reading its input reports why through its exit code.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.once("close", (code) => {
      if (code === 0) resolve(Buffer.concat(stdout));
      else reject(new SecretCommandError(command, code, stderr.trim()));
    });
    child.stdin.end(input);
  });
}

function missing(error: unknown, code: number): boolean {
  return error instanceof SecretCommandError && error.code === code;
}

function notFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** macOS: the login keychain, through the signed native host. */
function keychainStore(home: string, host: string): SecretStore {
  // The keychain is shared by every data home of this user, so the account names the home.
  const account = (name: string) => `${name}@${home}`;
  return {
    kind: "keychain",
    async get(name) {
      checkName(name);
      try {
        return (await runHelper(host, ["secret", "get", account(name)])).toString("utf8");
      } catch (error) {
        if (missing(error, 3)) return undefined;
        throw error;
      }
    },
    async set(name, value) {
      checkName(name);
      await runHelper(host, ["secret", "set", account(name)], Buffer.from(value, "utf8"));
    },
    async delete(name) {
      checkName(name);
      try {
        await runHelper(host, ["secret", "delete", account(name)]);
      } catch (error) {
        if (!missing(error, 3)) throw error;
      }
    }
  };
}

/** Write a file only this user can read, replacing any older one in one step. */
export async function writePrivate(file: string, data: Buffer) {
  // Two writes at once must not take each other's file away.
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(staged, data, { mode: 0o600 });
    await settledRename(staged, file);
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
}

async function readOptional(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (error) {
    if (notFound(error)) return undefined;
    throw error;
  }
}

/** Files under <home>/secrets, sealed on the way in and opened on the way out. */
function fileStore(
  kind: "windows" | "file",
  home: string,
  suffix: string,
  seal: (data: Buffer) => Promise<Buffer>,
  open: (data: Buffer) => Promise<Buffer>
): SecretStore {
  const directory = join(home, "secrets");
  const file = (name: string) => join(directory, name + suffix);
  return {
    kind,
    async get(name) {
      checkName(name);
      const data = await readOptional(file(name));
      return data && (await open(data)).toString("utf8");
    },
    async set(name, value) {
      checkName(name);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writePrivate(file(name), await seal(Buffer.from(value, "utf8")));
    },
    async delete(name) {
      checkName(name);
      await rm(file(name), { force: true });
    }
  };
}

/** Linux desktops: the Secret Service keyring (GNOME Keyring, KWallet) through secret-tool. */
function secretToolStore(home: string, command: string): SecretStore {
  const attributes = (name: string) => ["service", "formicand-agent", "home", home, "name", name];
  return {
    kind: "secret-tool",
    async get(name) {
      checkName(name);
      try {
        return (await runHelper(command, ["lookup", ...attributes(name)])).toString("utf8");
      } catch (error) {
        // secret-tool reports a missing item with exit code 1 and no message.
        if (error instanceof SecretCommandError && error.code === 1 && !error.stderr) return undefined;
        throw error;
      }
    },
    async set(name, value) {
      checkName(name);
      await runHelper(
        command,
        ["store", `--label=Formicand Agent ${name}`, ...attributes(name)],
        Buffer.from(value, "utf8")
      );
    },
    async delete(name) {
      checkName(name);
      await runHelper(command, ["clear", ...attributes(name)]);
    }
  };
}

/** An install by the command has no signed host, and may run while nobody is logged in to open a keychain. */
const byCommand = (platform: NodeJS.Platform, appRoot = ownRoot()) =>
  platform !== "linux" && installedVersion(appRoot) !== undefined;

/**
 * Whether an install by the command follows the edition with a window on this
 * data home: its secrets are kept where only that edition can read them, and
 * none have been set anew.
 */
export async function secretsLeftWithApp(
  home: string,
  options: { platform?: NodeJS.Platform; appRoot?: string; exec?: Exec } = {}
): Promise<boolean> {
  const { platform = process.platform, exec = runCommand } = options;
  const own = join(home, "secrets", IDENTITY_KEY);
  if (!byCommand(platform, options.appRoot) || (await pathExists(own))) return false;
  if (platform === "win32") return pathExists(`${own}.sealed`);
  try {
    // Finds the item without reading it, so the keychain asks nothing.
    const account = `${IDENTITY_KEY}@${home}`;
    await exec("/usr/bin/security", ["find-generic-password", "-s", "Formicand Agent", "-a", account]);
    return true;
  } catch (error) {
    // Not there, or no keychain to look in.
    if (typeof (error as { code?: unknown }).code !== "number") throw error;
    return false;
  }
}

/**
 * The system keychain where there is one: macOS keychain, Windows data
 * protection, a Linux desktop keyring. Containers and machines without a
 * keyring, or FORMICAND_AGENT_SECRET_STORE=file, keep files readable only by
 * this user.
 */
export async function openSecretStore(
  home: string,
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; host?: string; appRoot?: string } = {}
): Promise<SecretStore> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const plain = (data: Buffer) => Promise.resolve(data);
  if (byCommand(platform, options.appRoot) || env.FORMICAND_AGENT_SECRET_STORE === "file")
    return fileStore("file", home, "", plain, plain);
  if (env.FORMICAND_AGENT_SECRET_STORE)
    throw new Error(`FORMICAND_AGENT_SECRET_STORE 只能是 file：${env.FORMICAND_AGENT_SECRET_STORE}`);
  const host = options.host ?? nativeHostPath(platform);
  if (platform === "darwin") return keychainStore(home, host);
  if (platform === "win32")
    return fileStore(
      "windows",
      home,
      ".sealed",
      (data) => runHelper(host, ["secret", "protect"], data),
      (data) => runHelper(host, ["secret", "unprotect"], data)
    );
  const secretTool = env.DBUS_SESSION_BUS_ADDRESS ? await findExecutable("secret-tool", env) : undefined;
  return secretTool ? secretToolStore(home, secretTool) : fileStore("file", home, "", plain, plain);
}
