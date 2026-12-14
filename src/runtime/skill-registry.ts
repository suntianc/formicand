import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { formicandHome } from "../../scripts/data-home.cjs";
import { projectAgentsSkillRoots, projectTrustDecision } from "./project-trust.js";
import { removedSkillDirectories } from "./skill-index.js";
import { scanSkillRoot, type SkillMetadata } from "../kit/skills/skill-catalog.js";

// Delayed approvals must still refer to the same instructions and scripts,
// even when a file was edited in place without changing its name.
export async function skillRevision(directory: string) {
  const hash = createHash("sha256");
  async function add(name: string): Promise<void> {
    const path = join(directory, name);
    const file = await lstat(path);
    hash.update(JSON.stringify([name, file.mode]));
    if (file.isSymbolicLink()) hash.update(JSON.stringify(await readlink(path)));
    if (file.isDirectory()) {
      for (const child of (await readdir(path)).sort()) await add(join(name, child));
    } else if (file.isFile()) {
      const content = createHash("sha256");
      for await (const chunk of createReadStream(path)) content.update(chunk);
      hash.update(content.digest());
    }
  }
  await add(".");
  return hash.digest("hex");
}

/** The skill catalog bundled with this install. */
export function bundledSkillRoot(harnessRoot: string): string {
  return join(harnessRoot, ".pi", "skills");
}

/** Where Formicand installs global skills: `~/.formicand/skills`. */
export function installedSkillRoot(home: string): string {
  return join(home, "skills");
}

/** The installed skill folder of the data home this process uses. */
export function installedSkillRootNow(env: NodeJS.ProcessEnv = process.env): string {
  return installedSkillRoot(formicandHome(env));
}

/**
 * Where a skill came from, highest priority first.
 *
 * `project` and `global` are Formicand's own `.formicand/skills`; the `-agents`
 * sources are the shared `.agents/skills` convention other tools also read,
 * which Formicand never writes to.
 */
export const SKILL_SOURCES = ["project", "project-agents", "global", "global-agents", "bundled"] as const;
export type SkillSource = (typeof SKILL_SOURCES)[number];

export interface SkillRoot {
  source: SkillSource;
  root: string;
}

export interface SkillLocations {
  harnessRoot: string;
  /** Omitted for the global catalog. */
  projectDirectory?: string;
  /** Formicand's data home (`~/.formicand`). */
  home: string;
  /** The user's home folder, where `~/.agents/skills` lives. */
  userHome: string;
  /** Project roots are read only for a project the user trusted. */
  projectTrusted: boolean;
}

/** Every directory skills are read from, highest priority first. */
export function skillRootsFor(locations: SkillLocations): SkillRoot[] {
  const roots: SkillRoot[] = [];
  const { projectDirectory } = locations;
  if (projectDirectory && locations.projectTrusted) {
    roots.push({ source: "project", root: join(resolve(projectDirectory), ".formicand", "skills") });
    for (const root of projectAgentsSkillRoots(projectDirectory))
      roots.push({ source: "project-agents", root });
  }
  roots.push({ source: "global", root: installedSkillRoot(locations.home) });
  roots.push({ source: "global-agents", root: join(locations.userHome, ".agents", "skills") });
  roots.push({ source: "bundled", root: bundledSkillRoot(locations.harnessRoot) });
  return roots;
}

/** The locations a running process reads: its data home, trust and project. */
export async function processSkillLocations(
  harnessRoot: string,
  projectDirectory: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<SkillLocations> {
  const home = formicandHome(env);
  const trusted = projectDirectory
    ? (await projectTrustDecision(home, projectDirectory)) === "trusted"
    : false;
  return { harnessRoot, projectDirectory, home, userHome: homedir(), projectTrusted: trusted };
}

export interface SkillEntry extends SkillMetadata {
  source: SkillSource;
  /** Removed from Formicand's index: hidden from every Agent, file untouched. */
  removed: boolean;
  /** The directory of the higher-priority skill with the same name, when one wins. */
  shadowedBy?: string;
}

/**
 * Every skill under the given roots, including removed and shadowed ones, so
 * the management screen can show and restore them.
 */
export async function listSkillEntries(
  roots: SkillRoot[],
  removed: ReadonlySet<string>
): Promise<SkillEntry[]> {
  const entries: SkillEntry[] = [];
  const winner = new Map<string, string>();
  for (const { source, root } of roots) {
    const found: SkillMetadata[] = [];
    await scanSkillRoot(resolve(root), found, new Set());
    for (const skill of found) {
      const isRemoved = removed.has(skill.directory);
      const shadowedBy = isRemoved ? undefined : winner.get(skill.name);
      if (!isRemoved && !shadowedBy) winner.set(skill.name, skill.directory);
      entries.push({ ...skill, source, removed: isRemoved, ...(shadowedBy ? { shadowedBy } : {}) });
    }
  }
  return entries;
}

/** The skills an Agent can see: one per name, highest source first, none removed. */
export async function resolveSkillCatalog(locations: SkillLocations): Promise<SkillMetadata[]> {
  const entries = await listSkillEntries(
    skillRootsFor(locations),
    await removedSkillDirectories(locations.home)
  );
  return entries
    .filter((entry) => !entry.removed && !entry.shadowedBy)
    .map(({ name, description, path, directory }) => ({ name, description, path, directory }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
