import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { formicandHome } from "../../../scripts/data-home.cjs";
import { displayPath } from "../../../dist/src/runtime/display-path.js";
import type { SkillProposal, SkillRemovalProposal } from "../../../dist/src/runtime/human.js";
import { requestMainPromptRefresh } from "../../../dist/src/runtime/main-prompt-snapshot.js";
import { runBackendUrl } from "../../../dist/src/runtime/run-backend-endpoint.js";
import { installedSkillRoot } from "../../../dist/src/runtime/skill-registry.js";
import { projectForDirectory } from "../../../dist/src/workspace/project-catalog.js";
import type { FormicandToolContext } from "../extension.ts";
import { errorMessage, type RuntimeToolResult } from "../helpers.ts";
import { askHumanAndWait } from "./coordination.ts";

const CONFIRM = "确认安装";

type SkillTarget = { scope: "global" } | { scope: "project"; projectId: string };

/** A skill as the skill service lists it. */
interface ListedSkill {
  name: string;
  description: string;
  directory: string;
  displayPath: string;
  removed: boolean;
  shadowedBy?: string;
  deletable: boolean;
}

interface PreviewedSkill {
  name: string;
  description: string;
  scripts: string[];
  valid: boolean;
  exists: boolean;
}

function result(payload: Record<string, unknown>, isError = false): RuntimeToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    details: payload,
    ...(isError ? { isError: true } : {})
  };
}

/**
 * Main installing and removing skills the user asked for.
 *
 * The backend's skill service does the work, as it does for the settings page,
 * and only after the user confirms what they were shown: every skill with the
 * scripts it carries before an install, the skill and its folder before a
 * removal. The next turn reads the settings again, so the catalog follows
 * without the user reloading. Returns the tool group these tools belong to, or
 * nothing when no backend launched this Main.
 */
export function registerSkillTools(
  pi: ExtensionAPI,
  context: FormicandToolContext
): Record<string, { description: string; tools: readonly string[] }> {
  const configured = process.env.FORMICAND_DASHBOARD_URL;
  if (!configured) return {};
  const launchUrl: string = configured;

  /** A skill service call; a GET when there is no body. */
  async function backend(path: string, body: unknown, signal: AbortSignal | undefined) {
    const response = await fetch(new URL(path, await runBackendUrl(launchUrl)), {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      ...(signal ? { signal } : {}),
      headers: {
        "content-type": "application/json",
        ...(process.env.FORMICAND_API_TOKEN ? { "x-formicand-token": process.env.FORMICAND_API_TOKEN } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const payload = (await response.json()) as Record<string, unknown>;
    if (!response.ok)
      throw new Error(typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`);
    return payload;
  }

  /** The skill service's scope for this conversation; a project scope needs a project. */
  async function targetOf(scope: "global" | "project"): Promise<SkillTarget | undefined> {
    if (scope === "global") return { scope: "global" };
    const project = await projectForDirectory(context.workspaceRoot, context.projectDirectory);
    return project ? { scope: "project", projectId: project.projectId } : undefined;
  }

  pi.registerTool({
    name: "install_skill",
    label: "Install Skill",
    description:
      "Install skills for the user from a Git repository or a local folder (folders with SKILL.md). The user sees each skill and the scripts it carries; nothing is installed unless they confirm. Installed skills join the skill list from the next turn.",
    parameters: Type.Object(
      {
        source: Type.String({ description: "Git repository URL, or a local folder path." }),
        names: Type.Optional(
          Type.Array(Type.String(), { description: "Skills to install from the source. Omit for all." })
        ),
        scope: Type.Optional(
          Type.Union([Type.Literal("global"), Type.Literal("project")], {
            description: "global (every project, default) or project (this project only; it must be trusted)."
          })
        ),
        replace: Type.Optional(Type.Boolean({ description: "Replace installed skills of the same name." }))
      },
      { additionalProperties: false }
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<RuntimeToolResult> {
      const scope = params.scope ?? "global";
      const target = await targetOf(scope);
      if (!target) return result({ installed: false, error: "这个对话不属于任何项目，只能装到全局。" }, true);
      const source = params.source.trim();
      const folder = source.startsWith("~/")
        ? join(homedir(), source.slice(2))
        : resolve(context.projectDirectory, source);
      const local = isAbsolute(source) || source.startsWith("~/") || existsSync(folder);
      let preview: { stagingId: string; skills: PreviewedSkill[] };
      try {
        preview = (await backend(
          "/api/skills/preview",
          { target, kind: local ? "folder" : "git", location: local ? folder : source },
          signal
        )) as unknown as typeof preview;
      } catch (error) {
        return result({ installed: false, error: errorMessage(error) }, true);
      }
      const found = preview.skills.map((skill) => skill.name);
      const unknown = (params.names ?? []).filter((name) => !found.includes(name));
      if (unknown.length)
        return result({ installed: false, error: `来源里没有这些技能：${unknown.join("、")}`, found }, true);
      const chosen = params.names
        ? preview.skills.filter((skill) => params.names?.includes(skill.name))
        : preview.skills;
      const invalid = chosen.filter((skill) => !skill.valid).map((skill) => skill.name);
      if (invalid.length)
        return result(
          { installed: false, error: `这些技能名不能用作文件夹名：${invalid.join("、")}`, found },
          true
        );
      const clashes = chosen.filter((skill) => skill.exists).map((skill) => skill.name);
      if (clashes.length && !params.replace)
        return result(
          {
            installed: false,
            error: `已经装有同名技能：${clashes.join("、")}。要覆盖就带 replace: true 再调用。`,
            found
          },
          true
        );
      const destination =
        scope === "project"
          ? join(context.projectDirectory, ".formicand", "skills")
          : installedSkillRoot(formicandHome());
      const names = chosen.map((skill) => skill.name);
      const proposal: SkillProposal = {
        kind: "skill",
        source,
        scope,
        displayDestination: displayPath(destination, {
          userHome: homedir(),
          ...(scope === "project" ? { projectDirectory: context.projectDirectory } : {})
        }),
        skills: chosen.map((skill) => ({
          name: skill.name,
          description: skill.description,
          scripts: skill.scripts,
          replaces: skill.exists
        }))
      };
      const { settled } = await askHumanAndWait(
        context,
        {
          question: `安装技能：${names.join("、")}`,
          options: [CONFIRM, "拒绝"],
          // A timeout proceeds on the recommended option: not installing.
          recommended: [1],
          proposal
        },
        signal,
        ctx
      );
      const answer = settled.status === "answered" ? (settled.request.answer ?? "").trim() : "";
      if (!answer.startsWith(CONFIRM))
        return result({
          installed: false,
          status: settled.status,
          ...(answer ? { answer } : {}),
          instruction: "用户没有确认，什么也没装。"
        });
      let installed: { installed: string[]; directory: string };
      try {
        installed = (await backend(
          "/api/skills/install",
          { target, stagingId: preview.stagingId, names, replace: Boolean(params.replace) },
          signal
        )) as unknown as typeof installed;
      } catch (error) {
        return result({ installed: false, error: errorMessage(error) }, true);
      }
      // The next turn reads the settings again and tells Main what was added.
      await requestMainPromptRefresh(context.workspaceRoot, context.taskId);
      return result({
        installed: installed.installed,
        directory: installed.directory,
        note: "下一轮起出现在技能清单里；这一轮要用，直接读该技能文件夹里的 SKILL.md。"
      });
    }
  });
  pi.registerTool({
    name: "remove_skill",
    label: "Remove Skill",
    description:
      "Remove a skill for the user: take it off the skill list and keep its files, or with delete also delete its folder (only skills Formicand installed). Nothing changes unless the user confirms. The skill list follows from the next turn.",
    parameters: Type.Object(
      {
        name: Type.String({ description: "The skill's name." }),
        scope: Type.Optional(
          Type.Union([Type.Literal("global"), Type.Literal("project")], {
            description: "Where the skill is. Omit to look in both."
          })
        ),
        delete: Type.Optional(Type.Boolean({ description: "Also delete its folder. Cannot be undone." }))
      },
      { additionalProperties: false }
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<RuntimeToolResult> {
      const action = params.delete ? "delete" : "remove";
      const matches: { scope: "global" | "project"; target: SkillTarget; skill: ListedSkill }[] = [];
      try {
        for (const scope of params.scope ? [params.scope] : (["global", "project"] as const)) {
          const target = await targetOf(scope);
          if (!target) continue;
          const query =
            target.scope === "global"
              ? "scope=global"
              : `scope=project&projectId=${encodeURIComponent(target.projectId)}`;
          const listed = (await backend(`/api/skills?${query}`, undefined, signal)) as unknown as {
            skills: ListedSkill[];
          };
          for (const skill of listed.skills)
            if (
              skill.name === params.name &&
              (action === "delete" ? skill.deletable : !skill.removed && !skill.shadowedBy)
            )
              matches.push({ scope, target, skill });
        }
      } catch (error) {
        return result({ changed: false, error: errorMessage(error) }, true);
      }
      if (matches.length !== 1)
        return result(
          {
            changed: false,
            error: matches.length
              ? "全局和项目里都有这个技能，请用 scope 指定。"
              : action === "delete"
                ? `没有找到可删除的技能 ${params.name}；只能删除 Formicand 安装的技能，其他技能可以从索引移除。`
                : `技能清单里没有 ${params.name}。`
          },
          true
        );
      const [{ scope, target, skill }] = matches;
      const confirm = action === "delete" ? "确认删除" : "确认移除";
      const proposal: SkillRemovalProposal = {
        kind: "skill_removal",
        action,
        scope,
        name: skill.name,
        description: skill.description,
        displayPath: skill.displayPath
      };
      const { settled } = await askHumanAndWait(
        context,
        {
          question: `${action === "delete" ? "删除技能" : "从索引移除技能"}：${skill.name}`,
          options: [confirm, "拒绝"],
          // A timeout proceeds on the recommended option: changing nothing.
          recommended: [1],
          proposal
        },
        signal,
        ctx
      );
      const answer = settled.status === "answered" ? (settled.request.answer ?? "").trim() : "";
      if (!answer.startsWith(confirm))
        return result({
          changed: false,
          status: settled.status,
          ...(answer ? { answer } : {}),
          instruction: "用户没有确认，什么也没改。"
        });
      try {
        await backend(`/api/skills/${action}`, { target, directory: skill.directory }, signal);
      } catch (error) {
        return result({ changed: false, error: errorMessage(error) }, true);
      }
      await requestMainPromptRefresh(context.workspaceRoot, context.taskId);
      return result({
        changed: true,
        action,
        name: skill.name,
        note:
          action === "delete"
            ? "文件夹已删除，下一轮起不在技能清单里。"
            : "下一轮起不在技能清单里；文件还在，用户可以在设置里恢复。"
      });
    }
  });
  return {
    setup: {
      description: "Install or remove skills the user asks for, after they confirm.",
      tools: ["install_skill", "remove_skill"]
    }
  };
}
