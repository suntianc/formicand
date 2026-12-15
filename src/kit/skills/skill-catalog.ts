import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseSkillFrontmatter } from "../skill-frontmatter.js";
import type { RuntimeTool } from "../tool.js";

/**
 * Agent Skills: folders holding a `SKILL.md` whose frontmatter names the skill
 * and says when it applies. Each application decides which folders to read;
 * this finds the skills in them, writes the catalog the model chooses from and
 * loads the one it picks.
 */
/** UI languages a skill can describe itself in, from `metadata.summary-zh` / `summary-en`. */
export type SkillSummary = Partial<Record<"zh-CN" | "en", string>>;

export interface SkillMetadata {
  name: string;
  description: string;
  /** For people choosing a skill; the model reads `description` only. */
  summary?: SkillSummary;
  path: string;
  directory: string;
}

/** Plain discovery over explicit roots, first name wins. */
export async function discoverSkills(roots: string[]): Promise<SkillMetadata[]> {
  const found: SkillMetadata[] = [];
  const seen = new Set<string>();
  for (const root of roots) await scanSkillRoot(resolve(root), found, seen);
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

const escapeXml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The skill catalog every process shows its model: names and descriptions only.
 *
 * A skill is loaded through load_skill, which returns its instructions, real
 * directory and bundled scripts, so the catalog carries no file path to read.
 */
export function skillCatalogPrompt(skills: SkillMetadata[]): string {
  if (skills.length === 0) return "";
  return [
    "Skills hold instructions for specific kinds of work. When a task matches a skill's description, load it with load_skill by name before starting.",
    "",
    "<available_skills>",
    ...skills.flatMap((skill) => [
      "  <skill>",
      `    <name>${escapeXml(skill.name)}</name>`,
      `    <description>${escapeXml(skill.description)}</description>`,
      "  </skill>"
    ]),
    "</available_skills>"
  ].join("\n");
}

export function createLoadSkillTool(skills: SkillMetadata[]) {
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  return {
    description:
      "Load the full instructions for one matching project skill. Use only when the skill description applies to the current task.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The exact skill name from the available skill catalog." }
      },
      required: ["name"],
      additionalProperties: false
    },
    async execute(input) {
      const name =
        input && typeof input === "object" && typeof (input as { name?: unknown }).name === "string"
          ? (input as { name: string }).name.trim()
          : "";
      if (!name) throw new Error("load_skill requires a skill name");
      const skill = byName.get(name);
      if (!skill) throw new Error(`unknown skill: ${name}`);
      const body = instructionsOf(await readFile(skill.path, "utf8"));
      // The scripts folder is optional; without it the skill works as usual.
      const scripts = await readdir(join(skill.directory, "scripts"), { withFileTypes: true }).catch(
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
      );
      return {
        name: skill.name,
        path: skill.path,
        directory: skill.directory,
        scripts: Object.fromEntries(
          scripts
            .filter((entry) => entry.isFile())
            .map((entry) => [entry.name, join(skill.directory, "scripts", entry.name)])
        ),
        content: body
      };
    }
  } satisfies RuntimeTool;
}

/**
 * What the model reads when it loads a skill: the frontmatter repeats the
 * catalog entry it chose from, and a whole-line HTML comment (an attribution
 * note) is for maintainers. Comments inside code fences are content and stay.
 */
function instructionsOf(file: string): string {
  const lines = parseSkillFrontmatter(file).body.split("\n");
  const kept: string[] = [];
  let fenced = false;
  let comment = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!comment && /^(```|~~~)/.test(trimmed)) fenced = !fenced;
    if (comment) {
      comment = !trimmed.includes("-->");
      continue;
    }
    if (!fenced && trimmed.startsWith("<!--")) {
      if (!trimmed.includes("-->")) comment = true;
      // Text after a comment on its own line is content: keep that line.
      else if (!trimmed.endsWith("-->")) kept.push(line);
      continue;
    }
    kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Add the skills under one folder, or one skill file, skipping names already seen. */
export async function scanSkillRoot(root: string, found: SkillMetadata[], seen: Set<string>): Promise<void> {
  const add = (skill: ParsedSkill | undefined, path: string, directory: string) => {
    if (!skill || seen.has(skill.name)) return;
    seen.add(skill.name);
    found.push({
      name: skill.name,
      description: skill.description,
      ...(skill.summary ? { summary: skill.summary } : {}),
      path,
      directory
    });
  };
  // Pi also accepts individual skill files. Keep those user-configured paths
  // in the same scoped catalog as the directory roots.
  if (root.endsWith(".md")) {
    add(await parseSkill(root), root, dirname(root));
    return;
  }
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
    // eslint-disable-next-line no-restricted-syntax -- 配置的 skill 根目录可能不存在或不可读，跳过它继续扫描其余根目录
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const skillPath = join(path, "SKILL.md");
      const skill = await parseSkill(skillPath);
      add(skill, skillPath, path);
      // Nested grouping directories are valid in the Agent Skills convention.
      await scanSkillRoot(path, found, seen);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      const skill = await parseSkill(path);
      add(skill, path, dirname(path));
    }
  }
}

interface ParsedSkill {
  name: string;
  description: string;
  summary?: SkillSummary;
}

function summaryOf(metadata: unknown): SkillSummary | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const text = (key: string) => {
    const value: unknown = Reflect.get(metadata, key);
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const zh = text("summary-zh");
  const en = text("summary-en");
  return zh || en ? { ...(zh ? { "zh-CN": zh } : {}), ...(en ? { en } : {}) } : undefined;
}

async function parseSkill(path: string): Promise<ParsedSkill | undefined> {
  try {
    // Skills written for Pi use a plain YAML mapping; the local reader covers
    // the scalar forms skills use, so discovery does not import a Pi package.
    const { frontmatter } = parseSkillFrontmatter(await readFile(path, "utf8"));
    if (frontmatter["disable-model-invocation"] === true) return undefined;
    const name =
      typeof frontmatter.name === "string" && frontmatter.name.trim()
        ? frontmatter.name.trim()
        : basename(dirname(path));
    const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
    if (!description) return undefined;
    const summary = summaryOf(frontmatter.metadata);
    return { name, description, ...(summary ? { summary } : {}) };
    // eslint-disable-next-line no-restricted-syntax -- 单个 SKILL.md 读不出或 frontmatter 损坏时跳过该技能，其余目录继续被发现
  } catch {
    return undefined;
  }
}
