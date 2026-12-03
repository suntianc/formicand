import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { formicandHome } from "../../../scripts/data-home.cjs";
import { displayPath } from "../../../dist/src/runtime/display-path.js";
import type { SkillProposal } from "../../../dist/src/runtime/human.js";
import { requestMainPromptRefresh } from "../../../dist/src/runtime/main-prompt-snapshot.js";
import { runBackendUrl } from "../../../dist/src/runtime/run-backend-endpoint.js";
import { installedSkillRoot } from "../../../dist/src/runtime/skill-registry.js";
import { projectForDirectory } from "../../../dist/src/workspace/project-catalog.js";
import type { FormicandToolContext } from "../extension.ts";
import { errorMessage, type RuntimeToolResult } from "../helpers.ts";
import { askHumanAndWait } from "./coordination.ts";

const CONFIRM = "确认安装";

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
 * Main installing skills the user asked for.
 *
 * The backend's skill service reads the source, the user sees every skill with
 * the scripts it carries, and the backend copies them only after the user
 * confirms. The next turn reads the settings again, so the new skills join the
 * catalog without the user reloading. Returns the tool group it belongs to, or
 * nothing when no backend launched this Main.
 */
export function registerSkillInstallTool(
  pi: ExtensionAPI,
  context: FormicandToolContext
): Record<string, { description: string; tools: readonly string[] }> {
  const configured = process.env.FORMICAND_DASHBOARD_URL;
  if (!configured) return {};
  const launchUrl: string = configured;

  async function backend(path: string, body: unknown, signal: AbortSignal | undefined) {
    const response = await fetch(new URL(path, await runBackendUrl(launchUrl)), {
      method: "POST",
      redirect: "error",
      ...(signal ? { signal } : {}),
      headers: {
        "content-type": "application/json",
        ...(process.env.FORMICAND_API_TOKEN ? { "x-formicand-token": process.env.FORMICAND_API_TOKEN } : {})
      },
      body: JSON.stringify(body)
    });
    const payload = (await response.json()) as Record<string, unknown>;
    if (!response.ok)
      throw new Error(typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`);
    return payload;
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
      let target: { scope: "global" } | { scope: "project"; projectId: string } = { scope: "global" };
      if (scope === "project") {
        const project = await projectForDirectory(context.workspaceRoot, context.projectDirectory);
        if (!project)
          return result({ installed: false, error: "这个对话不属于任何项目，只能装到全局。" }, true);
        target = { scope: "project", projectId: project.projectId };
      }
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
  return {
    setup: {
      description: "Install skills the user asks for, after they confirm.",
      tools: ["install_skill"]
    }
  };
}
