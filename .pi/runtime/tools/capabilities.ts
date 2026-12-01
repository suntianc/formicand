import { browserHandoffDirectory } from "../../../dist/src/platform/browser-handoff.js";
import { runBackendUrl } from "../../../dist/src/runtime/run-backend-endpoint.js";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { selectTaskToolGroups } from "../../../dist/src/runtime/task-tool-selection.js";
import { LocalWorkspaceStore } from "../../../dist/src/workspace/workspace-store.js";
import { resolveCapabilities } from "../../../dist/src/runtime/task-capabilities.js";
import { supportsWindowsBrowserHandoff } from "../../../dist/src/platform/windows-browser-handoff.js";
import { errorMessage } from "../helpers.ts";
import { SESSION_HISTORY_TOOLS } from "./session-history.ts";

export const CORE_TOOLS = [
  "load_skill",
  "read_image",
  "read_images",
  "crop_image",
  "list_images",
  "browse_workspace",
  "call_subagent",
  "send_subagent_message",
  "cancel_subagent",
  "get_subagent_status",
  "wait_for_subagents",
  "get_task_status",
  "finish_task",
  "askhuman",
  "manage_agent",
  "clear_context",
  ...SESSION_HISTORY_TOOLS,
  "sleep_until",
  "grant_capabilities",
  "enable_tools"
];
const GROUPS = {
  attachments: {
    description: "Read Task uploads as text or actual page/image pixels.",
    tools: ["read_attachment"]
  },
  delivery: {
    description: "Publish an existing verified file as a downloadable Task artifact.",
    tools: ["publish_artifact"]
  },
  jobs: {
    description: "Supervised background jobs. Requires a recorded longRunning grant.",
    tools: ["start_job", "check_job", "kill_job"]
  },
  chrome: {
    description:
      "Use the installed Formicand browser extension for the user’s Chrome tabs and signed-in websites in the background. First choice for personal accounts, favourites and existing browser pages. Enable computer too when a page needs native input, such as a web terminal.",
    tools: ["browser_handoff"]
  },
  browser: {
    description:
      "Operate a Task's isolated Chromium browser using semantic locators, screenshots, condition waits and verified downloads. Requires an installed browser executable.",
    tools: ["browser_open", "browser_observe", "browser_act", "browser_wait", "browser_close"]
  },
  cua: {
    description:
      "Run bounded JavaScript with persistent state and a CUA SDK. Also enable browser or computer as needed; scripts can only call currently active tools and cannot grant desktop access.",
    tools: ["cua_script", "cua_reset"]
  },
  computer: {
    description:
      "Includes the signed-in browser extension; use it first for webpages and the same browser's native window when the extension cannot read or type. Consume an active human window grant or the enabled desktop global policy. Paused access requires human resume. Host dependent.",
    tools: [
      "computer_status",
      "computer_discover",
      "computer_open_app",
      "computer_select",
      "computer_release",
      "computer_observe",
      "computer_wait",
      "computer_act"
    ]
  }
} as const;
type Group = string;
type DesktopSession = { state?: string; mode?: string; expiresAt?: number };

/** Availability is shared policy; presence of a UI never grants resource or desktop access. */
export function registerCapabilityTools(
  pi: ExtensionAPI,
  input: {
    workspaceRoot: string;
    taskId: string;
    /** Desktop, browser and CUA tools deliver screenshots, so a text-only Main never sees them. */
    supportsImages: boolean;
    additionalGroups?: Record<string, { description: string; tools: readonly string[] }>;
  }
) {
  const groups = { ...GROUPS, ...input.additionalGroups };
  const requested = new Set<Group>();
  const optional = new Set<string>(Object.values(groups).flatMap((group) => [...group.tools]));
  const taskDirectory = join(input.workspaceRoot, input.taskId);
  let loaded = false;
  let available: Record<string, { enabled: boolean; tools: string[]; reason?: string }> = {};
  // Pi action methods are available only after session_start, never during extension loading.
  async function refresh(additions: string[] = []) {
    if (!loaded || additions.length) {
      for (const name of await selectTaskToolGroups(taskDirectory, additions)) {
        if (Object.hasOwn(groups, name)) requested.add(name);
      }
      loaded = true;
    }
    const task = await new LocalWorkspaceStore(input.workspaceRoot)
      .readTask(input.taskId)
      // eslint-disable-next-line no-restricted-syntax -- 任务记录缺失时按没有 capabilities 的默认配置启用工具
      .catch(() => undefined);
    const capabilities = resolveCapabilities(task?.capabilities);
    const uploads = await readdir(join(input.workspaceRoot, input.taskId, "inputs"), {
      withFileTypes: true
      // eslint-disable-next-line no-restricted-syntax -- 任务首次运行还没有 inputs 目录，读目录失败等价于没有上传
    }).catch(() => []);
    let desktop: DesktopSession | null = null;
    let policy: { enabled?: boolean; mode?: string } | undefined;
    let policyPaused = false;
    let supportsOpenApp = false;
    let desktopStatusUnavailable = false;
    const base = process.env.FORMICAND_DASHBOARD_URL;
    if (base) {
      try {
        const origin = await runBackendUrl(base);
        const response = await fetch(`${origin}/api/tasks/${encodeURIComponent(input.taskId)}/computer`, {
          redirect: "error",
          signal: AbortSignal.timeout(2000),
          headers: process.env.FORMICAND_API_TOKEN
            ? { "x-formicand-token": process.env.FORMICAND_API_TOKEN }
            : {}
        });
        if (response.ok) {
          const result = (await response.json()) as {
            session?: DesktopSession | null;
            access?: {
              policy?: typeof policy;
              paused?: boolean;
              taskBlocked?: boolean;
              supportsOpenApp?: boolean;
            };
          };
          desktop = result.session ?? null;
          policy = result.access?.policy;
          supportsOpenApp = result.access?.supportsOpenApp === true;
          policyPaused = Boolean(result.access?.paused || result.access?.taskBlocked);
        } else desktopStatusUnavailable = true;
        // eslint-disable-next-line no-restricted-syntax -- 通过工具组 reason 报告状态读取失败，其他工具组仍可发现
      } catch {
        desktopStatusUnavailable = true;
      }
    }
    let driverUnavailable = supportsWindowsBrowserHandoff && !base;
    let driverError = "";
    if (
      supportsWindowsBrowserHandoff &&
      base &&
      (requested.has("computer") || policy?.enabled || desktop?.state === "active")
    ) {
      try {
        const response = await fetch(new URL("/api/computer/status", await runBackendUrl(base)), {
          signal: AbortSignal.timeout(2000),
          headers: process.env.FORMICAND_API_TOKEN
            ? { "x-formicand-token": process.env.FORMICAND_API_TOKEN }
            : {}
        });
        if (response.ok) {
          const status = (await response.json()) as { available?: boolean; reason?: unknown };
          driverUnavailable = status.available === false;
          if (driverUnavailable && typeof status.reason === "string") driverError = status.reason;
        } else {
          driverUnavailable = true;
          driverError = `窗口状态请求失败（HTTP ${response.status}）`;
        }
      } catch (error) {
        driverError = errorMessage(error);
        driverUnavailable = true;
      }
    }
    const activeDesktop =
      desktop?.state === "active" && (!desktop.expiresAt || desktop.expiresAt > Date.now());
    const globalDesktop = Boolean(policy?.enabled && !policyPaused);
    const desired: string[] = [];
    available = {};
    for (const [name, group] of Object.entries(groups)) {
      const imageOnly = name === "computer" || name === "browser" || name === "cua";
      const wanted =
        requested.has(name) ||
        (name === "attachments" &&
          uploads.some((entry) => entry.isDirectory() && entry.name.startsWith("upload-"))) ||
        (name === "jobs" && capabilities.longRunning) ||
        (name === "computer" && (activeDesktop || globalDesktop)) ||
        (name === "chrome" &&
          (activeDesktop || globalDesktop || requested.has("computer") || requested.has("browser")));
      const permitted = (name !== "jobs" || capabilities.longRunning) && (!imageOnly || input.supportsImages);
      const hosted =
        (name !== "computer" || (Boolean(base) && !driverUnavailable)) &&
        (name !== "chrome" || Boolean(browserHandoffDirectory()));
      const names =
        name === "computer"
          ? [
              "computer_status",
              ...(globalDesktop && policy?.mode === "control" && supportsOpenApp
                ? ["computer_open_app"]
                : []),
              ...(globalDesktop ? ["computer_discover", "computer_select", "computer_release"] : []),
              ...(activeDesktop || globalDesktop ? ["computer_observe", "computer_wait"] : []),
              ...((activeDesktop && desktop?.mode === "control") ||
              (globalDesktop && policy?.mode === "control")
                ? ["computer_act"]
                : [])
            ]
          : [...group.tools];
      const windowsBrowser =
        name === "computer" && supportsWindowsBrowserHandoff
          ? input.additionalGroups?.attached_browser
          : undefined;
      const desktopEnabled = permitted && hosted;
      const usableTools = windowsBrowser
        ? [...(desktopEnabled ? names : []), ...windowsBrowser.tools]
        : name === "computer" && driverUnavailable
          ? []
          : names;
      const enabled = wanted && (desktopEnabled || Boolean(windowsBrowser));
      if (enabled) desired.push(...usableTools);
      available[name] = {
        enabled,
        tools: usableTools,
        ...(windowsBrowser
          ? {
              available: true,
              nativeDesktopAvailable: desktopEnabled,
              reason: desktopEnabled
                ? "浏览器可用 browser_handoff。"
                : `浏览器可用 browser_handoff；原生窗口操作不可用：${
                    !permitted
                      ? "当前模型不接收图片输入"
                      : !base
                        ? "没有可用的执行主机"
                        : driverError || "窗口驱动不可用"
                  }。`
            }
          : name === "computer" && driverUnavailable
            ? {
                available: false,
                reason:
                  "原生桌面驱动不可用" +
                  (driverError ? `（${driverError}）` : "") +
                  "。在 Windows 上操作已登录网页请启用 attached_browser；独立浏览使用 browser。"
              }
            : !permitted
              ? {
                  reason:
                    name === "jobs"
                      ? "Requires a recorded longRunning grant"
                      : "Requires a model connection that accepts image input"
                }
              : !hosted
                ? { reason: "No desktop host is available" }
                : name === "computer" && desktopStatusUnavailable
                  ? { reason: "暂时无法读取执行后端的窗口访问状态，连接恢复后会自动刷新工具。" }
                  : {})
      };
    }
    pi.setActiveTools([
      ...new Set([...pi.getActiveTools().filter((name) => !optional.has(name)), ...CORE_TOOLS, ...desired])
    ]);
    return available;
  }
  pi.registerTool({
    name: "enable_tools",
    label: "Load Task Tools",
    description:
      "Discover and enable optional tool groups for the current task. Omit groups to list availability. Use chrome first for a signed-in site, an existing tab or personal favourites on macOS. On Windows use attached_browser for signed-in Chrome or Edge. browser uses isolated Chromium; computer operates native windows. chrome returns text and works without image input. Enabling is not authorization: job grants and desktop grants remain enforced. Scripts need their underlying browser/computer tools enabled. CLI and App share all non-host-specific groups.",
    parameters: Type.Object({
      groups: Type.Optional(Type.Array(Type.Union(Object.keys(groups).map((name) => Type.Literal(name)))))
    }),
    async execute(_id, params) {
      for (const name of params.groups ?? [])
        if (!Object.hasOwn(groups, name)) throw new Error(`Unknown capability group: ${name}`);
      const payload = {
        groups: await refresh(params.groups),
        descriptions: Object.fromEntries(
          Object.entries(groups).map(([name, group]) => [name, group.description])
        )
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], details: payload };
    }
  });
  return {
    refresh,
    async restoreSelection(names: string[]) {
      const selected = Object.entries(groups)
        .filter(([, group]) => group.tools.some((tool) => names.includes(tool)))
        .map(([name]) => name);
      await refresh(selected);
      const active = new Set(pi.getActiveTools());
      const missing = names.filter((name) => !active.has(name));
      if (missing.length)
        throw new Error(`原请求的工具暂不可用：${missing.join(", ")}。已有内容仍保留，请恢复原能力后重试。`);
    }
  };
}
