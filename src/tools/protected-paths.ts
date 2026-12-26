import { existsSync } from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { containsFilePath } from "../kit/file-path.js";
import { realPlaceNow } from "../kit/real-place.js";
import { resolveFileTarget, resolveProtectedTarget } from "./file-path.js";

/**
 * Where this harness is installed.
 *
 * Derived from the module's own location so it holds however Formicand was
 * started, and used as an absolute protected root: an Agent must not edit the
 * runtime it runs in. `dist/src/tools/` is three levels below the install root.
 */
export function formicandInstallRoot(): string {
  return resolve(fileURLToPath(new URL("../../../", import.meta.url)));
}

/** Installed Windows code releases share the base application's dependencies and bootstrap. */
export function protectedInstallRoot(active: string): string {
  const versions = dirname(active);
  const base = dirname(versions);
  return /^[a-f0-9]{32}$/.test(basename(active)) &&
    basename(versions) === ".versions" &&
    basename(base) === "app" &&
    basename(dirname(base)) === "resources"
    ? base
    : active;
}

/**
 * Paths an Agent must not write, even where it is otherwise allowed to.
 *
 * The guard is enforced in the file tools, not requested in a prompt, and it
 * applies to Main as much as to a Subagent. It is NOT a sandbox: `bash` spawns
 * real processes that can write wherever the OS lets them.
 */

/**
 * None: everything in the user's project is the Agent's to change, `.git`
 * included, since rewriting history is sometimes the task. An operator run such
 * as an evaluation names its own through `FORMICAND_PROTECTED_PATHS`.
 */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [];

export interface ProtectedPathOptions {
  /** Root the patterns are relative to. Usually the user's project directory. */
  root: string;
  /** Overrides the defaults entirely when provided. */
  patterns?: readonly string[];
  /**
   * Absolute directories protected wherever they sit. The harness install goes
   * here, and it is usually not inside the project at all.
   */
  protectedRoots?: readonly string[];
}

export class ProtectedPaths {
  private readonly root: string;
  private readonly patterns: string[];
  private readonly roots: string[];

  constructor(options: ProtectedPathOptions) {
    this.root = resolve(options.root);
    this.patterns = [...(options.patterns ?? DEFAULT_PROTECTED_PATHS)]
      .map((pattern) => pattern.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, ""))
      .filter(Boolean);
    this.roots = [...(options.protectedRoots ?? [])].filter(Boolean).map((entry) => resolve(entry));
  }

  /** The pattern that protects this path, or undefined when it is writable. */
  match(candidate: string): string | undefined {
    const absolute = resolve(candidate);
    // An absolute protected root applies wherever the path lives, including
    // outside the project — the harness install usually is.
    // Links count for what they lead to: a moved data folder has more than one path.
    const real = this.roots.length ? realPlaceNow(absolute) : absolute;
    for (const root of this.roots) {
      if (containsFilePath(root, absolute) || containsFilePath(realPlaceNow(root), real)) return root;
    }
    const rel = relative(this.root, absolute).replaceAll(sep, "/");
    // Outside the guarded root entirely; a different check owns that path.
    if (!containsFilePath(this.root, absolute)) return undefined;
    if (!rel) return undefined;
    for (const pattern of this.patterns) {
      if (pattern.endsWith("/")) {
        const directory = pattern.slice(0, -1);
        if (rel === directory || rel.startsWith(`${directory}/`)) return pattern;
      } else if (rel === pattern || rel.startsWith(`${pattern}/`)) {
        return pattern;
      }
    }
    return undefined;
  }

  /**
   * The first pattern whose path currently exists under the guarded root.
   *
   * A relative write after a directory change we cannot follow could land on
   * any of them. Only patterns inside the project count: an absolute protected
   * root such as the harness install is not a plausible target of a relative
   * shell path, and blocking every relative write for it would stop ordinary
   * work in a project that is not the harness.
   */
  firstExistingPattern(): string | undefined {
    return this.patterns.find((pattern) => existsSync(resolve(this.root, pattern)));
  }

  /** Throw when a write would land on a protected path. */
  assertWritable(candidate: string): void {
    const pattern = this.match(candidate);
    if (!pattern) return;
    const absolute = resolve(candidate);
    const rel = relative(this.root, absolute).replaceAll(sep, "/");
    const shown = containsFilePath(this.root, absolute) ? rel : absolute;
    throw new Error(
      `${shown} is read-only for agents (protected by "${pattern}"). ` +
        `The Formicand runtime is not edited by agents; ask the user if this file must change.`
    );
  }

  /** Apply the guard to targets reached through aliases and linked parents. */
  async assertWritableTarget(candidate: string): Promise<void> {
    this.assertWritable(candidate);
    const target = await resolveFileTarget(candidate);
    const root = await resolveProtectedTarget(this.root);
    const roots = await Promise.all(this.roots.map(resolveProtectedTarget));
    const resolved = new ProtectedPaths({ root, patterns: this.patterns, protectedRoots: roots });
    resolved.assertWritable(target);
    // A protected directory may itself be a symlink. Its target stays
    // protected even when accessed through a different project path.
    for (const pattern of this.patterns) {
      const protectedTarget = await resolveProtectedTarget(resolve(this.root, pattern));
      if (containsFilePath(protectedTarget, target)) {
        throw new Error(`${candidate} is read-only for agents (protected by "${pattern}").`);
      }
    }
  }

  get describe(): string {
    return [...this.patterns, ...this.roots].join(", ");
  }

  /** Exact read-only paths for a native sandbox, including paths that do not yet exist. */
  get readOnlyPaths(): string[] {
    return [...this.roots, ...this.patterns.map((pattern) => resolve(this.root, pattern))];
  }
}

/**
 * Read the guard from the environment.
 *
 * `FORMICAND_PROTECTED_PATHS` replaces the default patterns wholesale, and an
 * empty value drops them; it cannot unprotect `protectedRoots`.
 */
export function configuredProtectedPaths(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  protectedRoots: readonly string[] = []
): ProtectedPaths {
  const raw = env.FORMICAND_PROTECTED_PATHS;
  const patterns = raw === undefined ? [...DEFAULT_PROTECTED_PATHS] : splitPatterns(raw);
  return new ProtectedPaths({ root, patterns, protectedRoots });
}

function splitPatterns(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * The operator preset for project writes.
 *
 * Capabilities are normally granted on the Task, after the work is understood.
 * This is the escape hatch for a run configured ahead of time — a benchmark
 * harness, an unattended job — and it grants nothing unless set, because an
 * ordinary task has no reason to hold permission over the user's code.
 */
export function projectWritesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.FORMICAND_PROJECT_WRITE?.trim();
  if (value === undefined || value === "") return false;
  return value !== "0" && value !== "false";
}
