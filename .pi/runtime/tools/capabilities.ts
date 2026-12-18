import {
  browserHandoffDirectory,
  supportsWindowsBrowserHandoff
} from "../../../dist/src/kit/browser/handoff-locations.js";
import { runBackendUrl } from "../../../dist/src/runtime/run-backend-endpoint.js";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { selectTaskToolGroups } from "../../../dist/src/runtime/task-tool-selection.js";
import { LocalWorkspaceStore, TaskNotFound } from "../../../dist/src/workspace/workspace-store.js";
import { resolveCapabilities } from "../../../dist/src/runtime/task-capabilities.js";
import { errorMessage } from "../helpers.ts";
import { SESSION_HISTORY_TOOLS } from "./session-history.ts";
import { whenMissing } from "../../../dist/src/platform/missing-file.js";

export const CORE_TOOLS = [
  "load_skill",
  "browse_workspace",
  "call_subagent",
  "send_subagent_message",
  "cancel_subagent",
  "get_subagent_status",
  "wait_for_subagents",
  "get_task_status",
  "finish_task",
  "askhuman",
  "clear_context",
  ...SESSION_HISTORY_TOOLS,
  "sleep_until",
  "grant_capabilities",
  "enable_tools"
];
const GROUPS = {
  agents: {
    description: "List or manage reusable Agent definitions. Delegate with call_subagent.",
    tools: ["manage_agent"]
  },
  images: {
    description: "Inspect, compare, crop or recall images and screenshots.",
    tools: ["read_image", "read_images", "crop_image", "list_images"]
  },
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
      "Run bounded JavaScript with persistent state. cua alone includes the registered Chrome or Edge extension. Choose browser for cua.browser. Browser and computer groups already include scripts. Scripts use active tools only.",
    tools: ["cua_script", "cua_reset"]
  },
  computer: {
    description:
      "Includes the signed-in browser extension; use it first for webpages and the same browser's native window when the extension cannot read or type. Available while the executor host's desktop app is connected. Host dependent.",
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
const temporary = new Set([
  "agents",
  "images",
  "project_read",
  "project_preview",
  "project_development",
  "project_create",
  "project_admin"
]);
const purpose = new Set(["project_read", "project_preview", "project_development"]);

/** Availability is shared policy; presence of a UI never grants resource or desktop access. */
export function registerCapabilityTools(
  pi: ExtensionAPI,
  input: {
    workspaceRoot: string;
    taskId: string;
    /** Only image tools require pixels at discovery. Semantic actions check the current model at dispatch. */
    supportsImages: boolean;
    phase?: () => string | undefined;
    workId?: () => string | undefined;
    additionalGroups?: Record<string, { description: string; tools: readonly string[] }>;
  }
) {
  const groups = { ...GROUPS, ...input.additionalGroups };
  const requested = new Set<string>();
  const optional = new Set<string>(Object.values(groups).flatMap((group) => [...group.tools]));
  optional.add("project_ledger");
  // Older requests always carried the ledger, delivery, Agent and image
  // tools. Replaying those defaults must not make them current selections.
  let legacyGroups: Set<string> | undefined;
  const taskDirectory = join(input.workspaceRoot, input.taskId);
  let loaded = false;
  let workId: string | undefined;
  let checkout: string | undefined;
  function clearProject() {
    for (const name of temporary) if (name.startsWith("project_")) requested.delete(name);
  }
  function select(names: readonly string[]) {
    // A bound work item accumulates tools. Unbound requests still switch by purpose.
    if (!workId && names.some((name) => purpose.has(name))) clearProject();
    for (const name of names) {
      if (!Object.hasOwn(groups, name)) throw new Error(`Unknown capability group: ${name}`);
      requested.add(name);
      if (name === "project_development") requested.add("project_read");
    }
  }
  function syncWork(boundary?: "turn" | "window") {
    const active = input.workId?.();
    if (boundary === "window" || active !== workId) {
      // Two different drafts can have the same phase. Rebuild even in that case.
      requested.clear();
      checkout = undefined;
      loaded = false;
      workId = active;
    } else if (boundary === "turn" && !active) {
      for (const group of temporary) requested.delete(group);
      checkout = undefined;
    }
    const phase = input.phase?.();
    if (phase !== checkout) {
      checkout = phase;
      if (phase) select([phase]);
      else clearProject();
    }
  }
  function begin(boundary: "turn" | "window", hasImages = false) {
    legacyGroups = undefined;
    syncWork(boundary);
    // A pending one-shot registration never carries into another instruction.
    requested.delete("project_create");
    if (hasImages) requested.add("images");
  }
  let available: Record<string, { enabled: boolean; tools: string[]; reason?: string }> = {};
  // Pi action methods are available only after session_start, never during extension loading.
  async function refresh(additions: string[] = []) {
    syncWork();
    const durable = additions.filter((name) => !temporary.has(name));
    if (!loaded || durable.length) {
      for (const name of await selectTaskToolGroups(taskDirectory, durable, workId)) {
        if (Object.hasOwn(groups, name) && !temporary.has(name)) requested.add(name);
      }
      loaded = true;
    }
    select(additions);
    if (!input.supportsImages) requested.delete("images");
    // Only a Task with no record falls back to the default grants; a record
    // that cannot be read must not widen what this Task was given.
    const task = await new LocalWorkspaceStore(input.workspaceRoot)
      .readTask(input.taskId)
      .catch((error: unknown) => {
        if (error instanceof TaskNotFound) return undefined;
        throw error;
      });
    const capabilities = resolveCapabilities(task?.capabilities);
    const uploads = await readdir(join(input.workspaceRoot, input.taskId, "inputs"), {
      withFileTypes: true
      // A Task's first run has no inputs folder yet.
    }).catch(whenMissing([]));
    let connected = false;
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
            access?: { connected?: boolean; supportsOpenApp?: boolean };
          };
          connected = result.access?.connected === true;
          supportsOpenApp = result.access?.supportsOpenApp === true;
        } else desktopStatusUnavailable = true;
        // eslint-disable-next-line no-restricted-syntax -- 通过工具组 reason 报告状态读取失败，其他工具组仍可发现
      } catch {
        desktopStatusUnavailable = true;
      }
    }
    let driverUnavailable = supportsWindowsBrowserHandoff && !base;
    let driverError = "";
    if (supportsWindowsBrowserHandoff && base && (requested.has("computer") || connected)) {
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
    const desired: string[] = [];
    available = {};
    const chromeWanted =
      requested.has("chrome") || connected || requested.has("computer") || requested.has("browser");
    for (const [name, group] of Object.entries(groups)) {
      const imageOnly = name === "images";
      const wanted =
        legacyGroups?.has(name) === true ||
        requested.has(name) ||
        (name === "attachments" &&
          uploads.some((entry) => entry.isDirectory() && entry.name.startsWith("upload-"))) ||
        (name === "jobs" && capabilities.longRunning) ||
        (name === "computer" && connected) ||
        (name === "chrome" && chromeWanted) ||
        // Scripts batch the steps of whichever browser or window tools are loaded.
        (name === "cua" && (chromeWanted || requested.has("attached_browser")));
      const permitted = (name !== "jobs" || capabilities.longRunning) && (!imageOnly || input.supportsImages);
      const hosted =
        (name !== "computer" || (Boolean(base) && !driverUnavailable)) &&
        (name !== "chrome" || Boolean(browserHandoffDirectory()));
      const names =
        name === "computer"
          ? [
              "computer_status",
              ...(connected && supportsOpenApp ? ["computer_open_app"] : []),
              ...(connected
                ? [
                    "computer_discover",
                    "computer_select",
                    "computer_release",
                    "computer_observe",
                    "computer_wait",
                    "computer_act"
                  ]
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
                    !base ? "没有可用的执行主机" : driverError || "窗口驱动不可用"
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
    if (legacyGroups) desired.push("project_ledger");
    // Pi keeps surviving declarations in place and appends newly activated tools.
    pi.setActiveTools([
      ...new Set([...pi.getActiveTools().filter((name) => !optional.has(name)), ...CORE_TOOLS, ...desired])
    ]);
    return available;
  }
  pi.registerTool({
    name: "enable_tools",
    executionMode: "sequential",
    label: "Load Task Tools",
    description:
      "Omit groups to discover tools. Use images for pictures, agents for reusable definitions. For project work load requirement-delivery with a mode, then switch groups here. project_create registers one new feature only after checking ownership. For signed-in tabs and favourites (cua.chrome) use chrome on macOS, attached_browser on Windows. For isolated Chromium (cua.browser) use browser. For native windows use computer. Each includes scripts. cua alone loads scripts with the registered browser extension. setup manages skills and MCP. Job and desktop grants still apply.",
    parameters: Type.Object({
      groups: Type.Optional(Type.Array(Type.Union(Object.keys(groups).map((name) => Type.Literal(name)))))
    }),
    async execute(_id, params) {
      for (const name of params.groups ?? [])
        if (!Object.hasOwn(groups, name)) throw new Error(`Unknown capability group: ${name}`);
      const selected = new Set<string>(params.groups);
      // Resolve the first script's browser dependency at explicit selection only.
      // Restoring a tool snapshot or dispatching a script must never add a tool.
      if (
        selected.has("cua") &&
        !["chrome", "attached_browser", "browser", "computer"].some((name) => selected.has(name))
      ) {
        if (input.additionalGroups?.attached_browser) selected.add("attached_browser");
        else if (browserHandoffDirectory()) selected.add("chrome");
      }
      const payload = {
        groups: await refresh([...selected]),
        descriptions: Object.fromEntries(
          Object.entries(groups).map(([name, group]) => [name, group.description])
        )
      };
      // Keep the state of related groups (e.g. browser vs native desktop)
      // without repeating the whole discovery catalogue on every activation.
      const visible = selected.size
        ? {
            groups: Object.fromEntries(
              Object.entries(payload.groups).map(([name, state]) => [
                name,
                selected.has(name) ? state : { enabled: state.enabled }
              ])
            )
          }
        : payload;
      return { content: [{ type: "text" as const, text: JSON.stringify(visible) }], details: payload };
    }
  });
  return {
    refresh,
    begin,
    async finishStep(created: boolean, images: boolean) {
      const changed = checkout !== input.phase?.() || workId !== input.workId?.();
      const addImages = images && input.supportsImages && (changed || !requested.has("images"));
      if (!created && !legacyGroups && !addImages && !changed) return;
      legacyGroups = undefined;
      if (created) requested.delete("project_create");
      // Pi snapshots tools before the context hook. Update on the boundary
      // so the very next request sees a completed registration or handoff.
      await refresh(addImages ? ["images"] : []);
    },
    async restoreSelection(names: string[]) {
      const selected = Object.entries(groups)
        .filter(([, group]) => group.tools.some((tool) => names.includes(tool)))
        .map(([name]) => name);
      legacyGroups =
        names.includes("project_ledger") && Object.hasOwn(groups, "project_development")
          ? new Set(selected.filter((name) => temporary.has(name)))
          : undefined;
      await refresh(selected.filter((name) => !legacyGroups?.has(name)));
      const active = new Set(pi.getActiveTools());
      const missing = names.filter((name) => !active.has(name));
      if (missing.length)
        throw new Error(`原请求的工具暂不可用：${missing.join(", ")}。已有内容仍保留，请恢复原能力后重试。`);
    }
  };
}
