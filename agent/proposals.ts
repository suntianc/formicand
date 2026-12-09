import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, isAbsolute, join, relative } from "node:path";
import { containsFilePath } from "../src/kit/file-path.js";
import {
  mcpFileText,
  parseMcpServer,
  readMcpFile,
  sameMcpServerName,
  type McpServerConfig
} from "../src/kit/mcp/mcp-config.js";
import { mcpSecretLabels, mcpSecretValues } from "../src/kit/mcp/mcp-secrets.js";
import { replaceFile } from "../src/kit/replace-file.js";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { discoverSkills } from "../src/kit/skills/skill-catalog.js";
import { MCP_SECRETS_KEY, mcpFile, parseMcpSecrets, skillsDirectory } from "./brain/installed.js";
import { brainPaths } from "./brain/launch.js";
import type { SecretStore } from "./secrets.js";

export interface ProposedSkill {
  name: string;
  description: string;
  /** Its files, relative to its folder; long lists are cut short and counted in `moreFiles`. */
  files: string[];
  moreFiles: number;
  /** Files in its `scripts/` folder, which the brain may run. */
  scripts: string[];
  /** A skill of this name is installed and would be replaced. */
  replaces: boolean;
}

export type ProposalBody =
  | { kind: "install_skill"; folder: string; skills: ProposedSkill[]; staged: string }
  | { kind: "remove_skill"; name: string; description: string }
  | { kind: "add_mcp_server"; name: string; config: McpServerConfig; secrets: string[]; replaces: boolean }
  | { kind: "remove_mcp_server"; name: string; config?: McpServerConfig };

/** Something the brain asked to change, waiting for the owner. */
export type Proposal = ProposalBody & { id: string; createdAt: string };

export interface ProposalAnswer {
  proposal: Proposal;
  approved: boolean;
  /** Something was installed or removed, so the brain must start again to see it. */
  changed: boolean;
  /** What the brain is told, as the owner's message. */
  message: string;
}

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const PENDING_LIMIT = 10;
const TTL_MS = 60 * 60_000;
const FOLDER_FILES = 2_000;
const FOLDER_BYTES = 50 * 1024 * 1024;
const LISTED_FILES = 40;

function field(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string" || !value.trim()) throw new RequestInputError(`缺少 ${name}`);
  return value.trim();
}

/**
 * Every file under a folder, relative to it, without `.git`; refused past the
 * size limits or at any symbolic link, whose target could change after the
 * owner looked, or lead an installed skill into the data home.
 */
async function folderFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  let bytes = 0;
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink())
        throw new RequestInputError(`技能文件夹里不能有符号链接：${relative(root, path)}`);
      if (entry.isDirectory()) await walk(path);
      else {
        files.push(relative(root, path));
        bytes += (await lstat(path)).size;
        if (files.length > FOLDER_FILES || bytes > FOLDER_BYTES)
          throw new RequestInputError(
            `文件夹太大（最多 ${String(FOLDER_FILES)} 个文件、${String(FOLDER_BYTES / 1024 / 1024)} MB）`
          );
      }
    }
  };
  await walk(root);
  return files.sort();
}

/**
 * What the brain proposes, and what the owner decides. A proposal changes
 * nothing until the owner approves it in the chat; the brain hears the answer
 * as a message. A skill folder is copied when it is proposed, so what is
 * installed is what the owner was shown, whatever happens to the folder
 * after. Proposals live in memory: a restarted service has none.
 */
export class Proposals extends EventEmitter<{
  proposal: [Proposal];
  closed: [{ id: string; approved: boolean }];
}> {
  private readonly pending = new Map<string, Proposal>();
  private next = 1;
  private readonly staging: string;

  constructor(
    private readonly home: string,
    private readonly store: SecretStore
  ) {
    super();
    this.staging = join(home, "staging");
  }

  /** Clear folders staged by an earlier run, and skill copies an interrupted install left beside their skill. */
  async open(): Promise<void> {
    await rm(this.staging, { recursive: true, force: true });
    const skills = skillsDirectory(this.home);
    const left = await readdir(skills).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const name of left)
      if (/\.\d+\.tmp$/.test(name)) await rm(join(skills, name), { recursive: true, force: true });
  }

  list(): Proposal[] {
    this.prune();
    return [...this.pending.values()];
  }

  private prune() {
    const now = Date.now();
    for (const proposal of this.pending.values())
      if (now - Date.parse(proposal.createdAt) > TTL_MS) this.close(proposal, false);
  }

  private close(proposal: Proposal, approved: boolean) {
    this.pending.delete(proposal.id);
    if (proposal.kind === "install_skill")
      void rm(proposal.staged, { recursive: true, force: true }).catch((error: unknown) => {
        console.error(`[proposals] 清理暂存失败：${error instanceof Error ? error.message : String(error)}`);
      });
    this.emit("closed", { id: proposal.id, approved });
  }

  async propose(body: Record<string, unknown>): Promise<Proposal> {
    this.prune();
    if (this.pending.size >= PENDING_LIMIT)
      throw new RequestInputError(`已有 ${String(PENDING_LIMIT)} 个申请在等主人答复，等他答复后再提`);
    const id = String(this.next++);
    const made = await this.body(id, body);
    const proposal: Proposal = { ...made, id, createdAt: new Date().toISOString() };
    this.pending.set(id, proposal);
    this.emit("proposal", proposal);
    return proposal;
  }

  private async body(id: string, body: Record<string, unknown>): Promise<ProposalBody> {
    const kind = body.kind;
    if (kind === "install_skill") return this.stageSkills(id, field(body, "folder"));
    if (kind === "remove_skill") {
      const name = field(body, "name");
      const skill = (await folderSkills(skillsDirectory(this.home))).find((found) => found.name === name);
      if (!skill) throw new RequestInputError(`没有装名为 ${name} 的技能`);
      return { kind, name, description: skill.description };
    }
    if (kind === "add_mcp_server") {
      const name = field(body, "name");
      // Whether it is switched on is the owner's to decide by removing it, not the entry's.
      const { enabled: _enabled, ...entry } = (body.config ?? {}) as Record<string, unknown>;
      const parsed = parseMcpServer(name, entry);
      if ("error" in parsed) throw new RequestInputError(`MCP 配置不对：${parsed.error}`);
      const servers = await readMcpFile(mcpFile(this.home));
      return {
        kind,
        name,
        config: parsed.config,
        secrets: mcpSecretLabels(parsed.config),
        replaces: servers.some((server) => sameMcpServerName(server.name, name))
      };
    }
    if (kind === "remove_mcp_server") {
      const name = field(body, "name");
      const server = (await readMcpFile(mcpFile(this.home))).find((found) =>
        sameMcpServerName(found.name, name)
      );
      if (!server) throw new RequestInputError(`没有名为 ${name} 的 MCP 服务`);
      return { kind, name: server.name, ...(server.config ? { config: server.config } : {}) };
    }
    throw new RequestInputError(
      "kind 只能是 install_skill、remove_skill、add_mcp_server 或 remove_mcp_server"
    );
  }

  private async stageSkills(id: string, folder: string): Promise<ProposalBody> {
    if (!isAbsolute(folder)) throw new RequestInputError("folder 须为绝对路径");
    const outsideHome = (path: string, home: string) =>
      !containsFilePath(home, path) || containsFilePath(brainPaths(home).work, path);
    const refused = () => new RequestInputError("只能从大脑的工作目录或主人自己的文件夹安装技能");
    if (!outsideHome(folder, this.home)) throw refused();
    // Where the folder really is, links in its path followed, decides as well.
    const real = await realpath(folder).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new RequestInputError(`文件夹不存在：${folder}`);
      throw error;
    });
    if (!outsideHome(real, await realpath(this.home))) throw refused();
    if (!(await lstat(real)).isDirectory()) throw new RequestInputError(`不是文件夹：${folder}`);
    await folderFiles(real);
    const staged = join(this.staging, id, basename(real) || "skills");
    await mkdir(join(this.staging, id), { recursive: true, mode: 0o700 });
    try {
      await cp(real, staged, { recursive: true, filter: (source) => basename(source) !== ".git" });
      // The copy is checked again: the folder may have changed while it was copied.
      await folderFiles(staged);
      const found = await folderSkills(staged);
      if (found.length === 0) throw new RequestInputError("这里没有找到技能（需要包含 SKILL.md 的文件夹）");
      const invalid = found.find((skill) => !SKILL_NAME.test(skill.name));
      if (invalid) throw new RequestInputError(`技能名称不能用作文件夹名：${invalid.name}`);
      const skills = await Promise.all(
        found.map(async (skill) => {
          const files = await folderFiles(skill.directory);
          return {
            name: skill.name,
            description: skill.description,
            files: files.slice(0, LISTED_FILES),
            moreFiles: Math.max(0, files.length - LISTED_FILES),
            scripts: files.filter((file) => file.split(/[\\/]/)[0] === "scripts"),
            replaces: existsSync(join(skillsDirectory(this.home), skill.name))
          };
        })
      );
      return { kind: "install_skill", folder, skills, staged };
    } catch (error) {
      await rm(join(this.staging, id), { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Apply the owner's answer. Approving an MCP server that needs secrets takes
   * them here, beside the answer: they go to the secret store and are never
   * part of what the brain is told. A missing or malformed secret leaves the
   * proposal waiting.
   */
  async answer(id: string, approved: boolean, secrets: unknown): Promise<ProposalAnswer> {
    this.prune();
    const proposal = this.pending.get(id);
    if (!proposal) throw new RequestInputError(`没有等待答复的申请 #${id}（可能已答复或已过期）`);
    if (!approved) {
      if (secrets !== undefined) throw new RequestInputError("拒绝时不用填密钥");
      this.close(proposal, false);
      return {
        proposal,
        approved,
        changed: false,
        message: `I declined proposal #${id} (${describe(proposal)}). Nothing was changed; do not propose it again unless I ask.`
      };
    }
    // Taken out while it is applied, so a second answer cannot apply it again.
    this.pending.delete(id);
    let message: string;
    try {
      message = await this.apply(proposal, secrets);
    } catch (error) {
      this.pending.set(id, proposal);
      throw error;
    }
    this.close(proposal, true);
    return { proposal, approved, changed: true, message };
  }

  private async apply(proposal: Proposal, secrets: unknown): Promise<string> {
    const head = `I approved proposal #${proposal.id} (${describe(proposal)}).`;
    if (proposal.kind === "install_skill") {
      if (secrets !== undefined) throw new RequestInputError("安装技能不用填密钥");
      const root = skillsDirectory(this.home);
      await mkdir(root, { recursive: true, mode: 0o700 });
      for (const skill of await folderSkills(proposal.staged)) {
        // Copied beside the old one first, so a failed copy leaves the installed skill as it was.
        const into = join(root, skill.name);
        const fresh = `${into}.${proposal.id}.tmp`;
        await rm(fresh, { recursive: true, force: true });
        await cp(skill.directory, fresh, { recursive: true });
        await rm(into, { recursive: true, force: true });
        await rename(fresh, into);
      }
      return `${head} It is installed and your skill list has been reloaded; load a skill with load_skill before following it.`;
    }
    if (proposal.kind === "remove_skill") {
      if (secrets !== undefined) throw new RequestInputError("移除技能不用填密钥");
      const skill = (await folderSkills(skillsDirectory(this.home))).find(
        (found) => found.name === proposal.name
      );
      if (skill) await rm(skill.directory, { recursive: true, force: true });
      return `${head} It is removed and your skill list has been reloaded.`;
    }
    if (proposal.kind === "add_mcp_server") {
      const typed = mcpSecretValues(proposal.secrets, secrets);
      if ("error" in typed) throw new RequestInputError(typed.error);
      await this.saveSecrets(proposal.name, typed.values);
      await this.saveServers(
        (servers) => [...servers, { name: proposal.name, config: proposal.config }],
        proposal.name
      );
      return `${head} It is saved and connects whenever you start, from now on. Its tools are found with tool_search; if it fails to connect, tell me what the error says.`;
    }
    if (secrets !== undefined) throw new RequestInputError("移除 MCP 服务不用填密钥");
    await this.saveServers((servers) => servers, proposal.name);
    await this.saveSecrets(proposal.name, {});
    return `${head} It is removed and no longer connects.`;
  }

  /** Rewrite the MCP file without the named server, then with whatever `change` adds; invalid entries stay as written. */
  private async saveServers(
    change: (servers: Array<{ name: string; config: unknown }>) => Array<{ name: string; config: unknown }>,
    name: string
  ) {
    const kept = (await readMcpFile(mcpFile(this.home)))
      .filter((server) => !sameMcpServerName(server.name, name))
      .map((server) => ({ name: server.name, config: server.config ?? server.raw }));
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    await replaceFile(mcpFile(this.home), mcpFileText(change(kept)), { mode: 0o600 });
  }

  /** Keep a server's secrets, replacing what it had; none removes its entry. */
  private async saveSecrets(name: string, values: Record<string, string>) {
    const all = parseMcpSecrets(await this.store.get(MCP_SECRETS_KEY));
    for (const server of Object.keys(all)) if (sameMcpServerName(server, name)) delete all[server];
    if (Object.keys(values).length > 0) all[name] = values;
    if (Object.keys(all).length > 0) await this.store.set(MCP_SECRETS_KEY, JSON.stringify(all));
    else await this.store.delete(MCP_SECRETS_KEY);
  }
}

/**
 * The skills under a folder that are folders of their own: discovery also
 * reads a loose `.md` file as a skill, whose folder is its parent's, which
 * would install or remove the wrong folder.
 */
async function folderSkills(root: string) {
  return (await discoverSkills([root])).filter((skill) => basename(skill.path) === "SKILL.md");
}

/** The proposal in a few words, for the brain. */
function describe(proposal: Proposal): string {
  if (proposal.kind === "install_skill")
    return `install the skill${proposal.skills.length > 1 ? "s" : ""} ${proposal.skills.map((skill) => skill.name).join(", ")}`;
  if (proposal.kind === "remove_skill") return `remove the skill ${proposal.name}`;
  if (proposal.kind === "add_mcp_server") return `add the MCP server ${proposal.name}`;
  return `remove the MCP server ${proposal.name}`;
}
