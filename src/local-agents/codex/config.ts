// Runtime options adapted from T3 Code 450315e7 CodexAdapter.ts (MIT) and
// Paseo 41b6cfdc codex-app-server-agent.ts (Apache-2.0, Mohamed Boudra).
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { containsFilePath } from "../../kit/file-path.js";
import { isRecord } from "../../kit/is-record.js";
import { isHttpServer } from "../../kit/mcp/mcp-config.js";
import { realPlace } from "../../kit/real-place.js";
import { LocalFailure, NEW_WORK } from "../launch.js";
import type { LocalRun } from "../runner.js";
import { visibleServers } from "../servers.js";
import { protocolError, unavailable } from "./errors.js";
import { commitEnvironment, gitDirectories } from "./git.js";

function mcpServers({ tools }: LocalRun, env: NodeJS.ProcessEnv) {
  const bearer = "LOCAL_MCP_BEARER";
  env[bearer] = tools.headers.Authorization.slice(7);
  const excluded = [bearer];
  const servers = new Map<string, unknown>();
  servers.set("formicand", {
    enabled: true,
    required: true,
    url: tools.url,
    bearer_token_env_var: bearer,
    tool_timeout_sec: Math.ceil(tools.timeout / 1000),
    default_tools_approval_mode: "approve",
    enabled_tools: tools.names
  });
  for (const { name, config } of visibleServers(tools)) {
    const exposure = Object.entries(config.toolExposure ?? {});
    const common = {
      enabled: true,
      tool_timeout_sec: config.timeout,
      ...(config.exposure === "hidden"
        ? { enabled_tools: exposure.filter(([, v]) => v !== "hidden").map(([key]) => key) }
        : { disabled_tools: exposure.filter(([, v]) => v === "hidden").map(([key]) => key) })
    };
    if (isHttpServer(config)) {
      const headers = Object.entries(config.headers ?? {}).map(([name, value]) => {
        const id = "LOCAL_MCP_HEADER_" + excluded.length;
        excluded.push(id);
        env[id] = value;
        return [name, id];
      });
      servers.set(name, { ...common, url: config.url, env_http_headers: Object.fromEntries(headers) });
    } else {
      // The stdio environment is delivered in the RPC frame, never on argv.
      servers.set(name, {
        ...common,
        command: config.command,
        args: config.args,
        env: config.env,
        cwd: config.cwd
      });
    }
  }
  return { servers: Object.fromEntries(servers), excluded };
}

export type CodexConfig = Awaited<ReturnType<typeof codexConfig>>;

export async function codexConfig(input: LocalRun, env: NodeJS.ProcessEnv) {
  const { launch, tools, controls } = input;
  const { model, inheritUserConfig: inherit } = launch;
  const effort = launch.effort === "off" ? "none" : (launch.effort ?? "medium");
  const edit = tools.allowed.includes("edit") || tools.allowed.includes("write");
  const full = launch.runPermission === "full" && edit;
  const approvalPolicy = launch.runPermission === "full" ? "never" : "on-request";
  const cwd = await realpath(input.cwd);
  const metadata = edit ? await gitDirectories(cwd) : [];
  const roots = edit ? [cwd, await realpath(input.deliverablesDirectory), ...metadata] : [];
  const { servers, excluded } = mcpServers(input, env);
  const gitEnv = !inherit && edit && env.CODEX_HOME ? await commitEnvironment(cwd, env.CODEX_HOME, env) : {};
  const profile = "delegated-" + randomUUID();
  const paths = new Map<string, string>([[":root", "read"]]);
  // A legacy workspace-write policy skips approvals for edits inside the
  // workspace. A named workspace profile can mark the guarded paths read-only.
  for (const root of roots) paths.set(root, "write");
  for (const path of controls.readOnlyPaths) {
    for (const target of new Set([path, await realPlace(path)])) {
      if (roots.some((root) => containsFilePath(root, target))) paths.set(target, "read");
    }
  }
  const policy = full ? { sandbox: "danger-full-access" } : { permissions: profile };
  const instructions = [
    tools.prompt,
    "Read applicable project AGENTS.md and CLAUDE.md files. Work directly. Use the formicand MCP server for ask_main and coordination. Never wait for local user input or spawn other agents.",
    !edit ? "Do not edit files or use apply_patch. Use read-only commands to inspect the work." : "",
    !inherit
      ? "Do not add automatic co-author trailers, Codex attribution or session links to commits or pull requests."
      : ""
  ]
    .filter(Boolean)
    .join("\n\n");
  const thread = {
    model,
    cwd,
    approvalPolicy,
    approvalsReviewer: "user",
    ...policy,
    config: {
      model_reasoning_effort: effort,
      notify: [],
      features: {
        hooks: false,
        multi_agent: false,
        multi_agent_v2: false,
        default_mode_request_user_input: false,
        ...(!inherit ? { plugins: false, apps: false, skip_host_skill_discovery: true, memories: false } : {})
      },
      agents: { enabled: false },
      ...(!inherit ? { developer_instructions: "", cloud: { skills: { enabled: false } } } : {}),
      mcp_servers: servers,
      shell_environment_policy: { exclude: excluded, set: gitEnv },
      ...(!full
        ? {
            permissions: { [profile]: { filesystem: Object.fromEntries(paths), network: { enabled: true } } }
          }
        : {}),
      ...(edit && !full
        ? {
            sandbox_workspace_write: {
              network_access: true,
              writable_roots: roots.slice(1),
              exclude_tmpdir_env_var: true,
              exclude_slash_tmp: true
            }
          }
        : {})
    }
  };
  // Keep inherited developer instructions intact. Application context is sent
  // independently, including on rework, as in T3 Code.
  const turn = {
    model,
    effort,
    summary: "auto",
    approvalPolicy,
    approvalsReviewer: "user",
    additionalContext: { formicand: { kind: "application", value: instructions } },
    ...(full ? { sandboxPolicy: { type: "dangerFullAccess" } } : { permissions: profile })
  };
  async function confirm(result: Record<string, unknown>) {
    const { sandbox, thread: started, activePermissionProfile } = result;
    if (
      !isRecord(started) ||
      typeof started.id !== "string" ||
      !started.id ||
      typeof result.model !== "string"
    )
      throw protocolError();
    if (input.original && input.original.sessionId !== started.id)
      throw new LocalFailure("Codex 返回的会话编号与原会话不一致。" + NEW_WORK);
    if (result.model !== model) throw unavailable(model);
    if (result.reasoningEffort !== effort)
      throw new LocalFailure("Codex 未采用指定的推理强度，请检查模型和程序版本后重新派活。");
    const expected = full ? "dangerFullAccess" : edit ? "workspaceWrite" : "readOnly";
    const invalid = () => new LocalFailure("Codex 未确认工作目录、沙箱或审批设置，请更新 Codex 并重新检测。");
    if (
      typeof result.cwd !== "string" ||
      !isAbsolute(result.cwd) ||
      (await realPlace(result.cwd)) !== cwd ||
      result.approvalPolicy !== approvalPolicy ||
      result.approvalsReviewer !== "user" ||
      !isRecord(sandbox) ||
      sandbox.type !== expected
    )
      throw invalid();
    if (!full) {
      if (
        !isRecord(activePermissionProfile) ||
        activePermissionProfile.id !== profile ||
        sandbox.networkAccess !== true
      )
        throw invalid();
      if (edit) {
        if (
          !Array.isArray(sandbox.writableRoots) ||
          sandbox.excludeTmpdirEnvVar !== true ||
          sandbox.excludeSlashTmp !== true
        )
          throw invalid();
        const allowed = new Set([cwd]);
        for (const path of sandbox.writableRoots) {
          if (typeof path !== "string" || !isAbsolute(path)) throw invalid();
          const real = await realPlace(path);
          if (!roots.includes(real)) throw invalid();
          allowed.add(real);
        }
        if (roots.some((path) => !allowed.has(path))) throw invalid();
      }
    }
    return started.id;
  }
  return { thread, turn, confirm, roots, full, edit };
}
