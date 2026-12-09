import { createHash } from "node:crypto";
import { DEFAULT_AX_ELEMENTS, type DriverAccessibilityElement } from "./accessibility.js";
import { ComputerUseError } from "./computer-action.js";
import type { ComputerDriver, ComputerFrame, ComputerStatus, ComputerWindow } from "./computer-driver.js";
import type { GuiAction } from "./contracts.js";
import { StdioToolClient, type ToolReply } from "./stdio-tool-client.js";
import { unavailable } from "./windows-driver.js";

/** A window as computer-use-linux lists it. */
interface LinuxWindow {
  window_id: number;
  title?: string | null;
  app_id?: string | null;
  wm_class?: string | null;
  pid?: number | null;
  bounds?: { x?: number | null; y?: number | null; width: number; height: number } | null;
  hidden?: boolean;
  /** Whether it holds the keyboard focus; input that goes through focus or the pointer needs it. */
  focused?: boolean;
  /** Present on terminal windows: the program behind them. */
  terminal?: unknown;
}

/** One node of its compact accessibility tree. */
interface LinuxNode {
  index: number;
  parent_index?: number;
  object_ref: string;
  role: string;
  name?: string;
  states?: string[];
  actions?: string[];
  value?: { current?: number } | null;
  text?: { content?: string | null } | null;
  supports_editable_text?: boolean;
}

/** AT-SPI actions that are the control's own press. */
const PRESS_ACTIONS = new Set(["click", "press", "activate", "toggle", "jump"]);
/** Upstream caps an inline tree near this; the rest spills to a file the driver does not read. */
const MAX_TREE_BYTES = 32_000;

const MAX_WINDOW_ID = Number.MAX_SAFE_INTEGER;

/** The identity a blocklist reads: app ID or class, and whether the window is a terminal. */
function windowIdentity(window: LinuxWindow) {
  const application = window.app_id || window.wm_class || "";
  return {
    bundleId: `${window.terminal ? "linux-terminal" : "linux"}:${application.toLowerCase()}`,
    application: application || "unknown"
  };
}

function listedWindow(window: LinuxWindow): ComputerWindow | undefined {
  // ComputerUse names a window by its process and ID; a backend that reports no pid cannot be targeted.
  if (
    !Number.isSafeInteger(window.window_id) ||
    window.window_id <= 0 ||
    window.window_id > MAX_WINDOW_ID ||
    typeof window.pid !== "number" ||
    !Number.isSafeInteger(window.pid) ||
    window.pid <= 0
  )
    return undefined;
  return {
    pid: window.pid,
    windowId: window.window_id,
    ...windowIdentity(window),
    title: (window.title ?? "").slice(0, 1024),
    ...(window.hidden ? { minimized: true } : {})
  };
}

function structured(reply: ToolReply): Record<string, unknown> {
  if (!reply.structuredContent)
    throw new ComputerUseError(502, "computer-use-linux 返回无效响应", "invalid_driver_response");
  return reply.structuredContent;
}

/** A control the model can act on or read, or nothing for a bare container; `kept` maps listed nodes to their IDs. */
function element(node: LinuxNode, kept: Map<number, string>): DriverAccessibilityElement | undefined {
  const actions: ("press" | "set_value")[] = [];
  if ((node.actions ?? []).some((action) => PRESS_ACTIONS.has(action.toLowerCase()))) actions.push("press");
  if (node.supports_editable_text) actions.push("set_value");
  const name = (node.name ?? "").slice(0, 512);
  const text = node.text?.content ?? undefined;
  const value = text ?? (typeof node.value?.current === "number" ? String(node.value.current) : undefined);
  if (!actions.length && !name && !value) return undefined;
  if (node.object_ref.length > 128 || !node.object_ref) return undefined;
  const states = node.states ?? [];
  const role = node.role.slice(0, 128) || "unknown";
  return {
    elementId: node.object_ref,
    ...(node.parent_index !== undefined && kept.has(node.parent_index)
      ? { parentId: kept.get(node.parent_index) }
      : {}),
    role,
    name,
    ...(value !== undefined ? { value: value.slice(0, 512) } : {}),
    enabled: states.includes("enabled") || states.includes("sensitive"),
    actions,
    path: [],
    identity: node.object_ref,
    fingerprint: createHash("sha256")
      .update(JSON.stringify([role, name, value ?? null, states]))
      .digest("hex")
      .slice(0, 64)
  };
}

/**
 * Linux desktops through computer-use-linux (agent-sh, MIT): one resident
 * `computer-use-linux mcp` lists windows, captures a window with its AT-SPI
 * tree, and sends input through the compositor's own routes. Input goes
 * through the user's focus and pointer, so one session at a time.
 */
export class LinuxComputerDriver implements ComputerDriver {
  readonly exclusiveDesktop = true;
  readonly statusStartsHelper = true;
  readonly actionTypes = [
    "click",
    "double_click",
    "scroll",
    "type",
    "key",
    "press",
    "set_value",
    "activate"
  ] as const;
  private readonly client: StdioToolClient;
  /** The window capture's scale, so screenshot pixels map back to what the server takes. */
  private scales = new Map<number, number>();
  constructor(command: string, args: string[] = ["mcp"]) {
    this.client = new StdioToolClient({
      name: "computer-use-linux",
      command,
      args,
      // A shell tool or script runner the server can turn on stays off.
      env: { COMPUTER_USE_LINUX_ENABLE_SHELL: "0", COMPUTER_USE_LINUX_ENABLE_REPL: "0" }
    });
  }
  reset() {
    this.scales.clear();
    this.client.close();
  }

  async status(signal?: AbortSignal): Promise<ComputerStatus> {
    signal?.throwIfAborted();
    let result: Record<string, unknown>;
    try {
      result = structured(
        await this.client.call("list_windows", {}, signal ?? new AbortController().signal, false)
      );
    } catch (error) {
      signal?.throwIfAborted();
      const missing = error instanceof ComputerUseError && error.errorCode === "driver_unavailable";
      return unavailable(
        missing
          ? "没有找到 computer-use-linux。请安装它（npm install -g @avifen/computer-use-linux）后再试。"
          : `computer-use-linux 检测失败：${error instanceof Error ? error.message : String(error)}`
      );
    }
    const listed = Array.isArray(result.windows) ? (result.windows as LinuxWindow[]) : [];
    const windows = listed.flatMap((window) => listedWindow(window) ?? []).slice(0, 256);
    if (!windows.length && typeof result.error === "string")
      return unavailable(
        `computer-use-linux 列不出窗口：${result.error}` +
          (typeof result.permissions_hint === "string" ? `（${result.permissions_hint}）` : "")
      );
    return {
      available: true,
      screenRecording: true,
      accessibility: true,
      controlAvailable: true,
      requestablePermissions: [],
      windows
    };
  }

  private target(target: ComputerWindow) {
    return { window_id: target.windowId, pid: target.pid };
  }

  async observe(
    target: ComputerWindow,
    signal: AbortSignal,
    maxElements = DEFAULT_AX_ELEMENTS
  ): Promise<ComputerFrame> {
    const reply = await this.client.call(
      "get_app_state",
      {
        ...this.target(target),
        include_screenshot: true,
        interactive_only: true,
        tree_detail: "compact",
        max_tree_bytes: MAX_TREE_BYTES,
        format: "png"
      },
      signal,
      false,
      30_000
    );
    const state = structured(reply);
    const image = reply.content?.find((part) => part.type === "image" && typeof part.data === "string");
    const shot = state.screenshot as
      { width?: number; height?: number; scale?: number; mime_type?: string } | null | undefined;
    if (!image?.data || !shot?.width || !shot.height)
      throw new ComputerUseError(
        502,
        `computer-use-linux 没有截到窗口${typeof state.screenshot_error === "string" ? `：${state.screenshot_error}` : ""}`,
        "capture_failed"
      );
    this.scales.set(target.windowId, typeof shot.scale === "number" && shot.scale > 0 ? shot.scale : 1);
    const context = state.window_context as LinuxWindow | null | undefined;
    const bounds = context?.bounds;
    const nodes = Array.isArray(state.accessibility_tree) ? (state.accessibility_tree as LinuxNode[]) : [];
    const kept = new Map<number, string>();
    const listed = new Set<string>();
    const elements: DriverAccessibilityElement[] = [];
    let cut = false;
    for (const node of nodes) {
      const item = element(node, kept);
      if (!item || kept.has(node.index) || listed.has(item.elementId)) continue;
      if (elements.length >= maxElements) {
        cut = true;
        break;
      }
      kept.set(node.index, item.elementId);
      listed.add(item.elementId);
      elements.push(item);
    }
    const truncated =
      cut || state.accessibility_tree_truncated === true || state.accessibility_tree_partial === true;
    return {
      width: shot.width,
      height: shot.height,
      image: image.data,
      screenshotReceivedAt: new Date().toISOString(),
      frame: {
        x: bounds?.x ?? 0,
        y: bounds?.y ?? 0,
        width: bounds?.width ?? shot.width,
        height: bounds?.height ?? shot.height
      },
      windowTitle: context?.title ?? target.title,
      coordinateClick: true,
      textInput: true,
      accessibilityText: elements
        .map((item) => [item.name, item.value].filter(Boolean).join(" "))
        .filter(Boolean)
        .join("\n")
        .slice(0, 100_000),
      accessibility: {
        available: state.accessibility_error == null,
        truncated,
        elements
      }
    };
  }

  /** Raises the window and confirms it holds the focus, or refuses before any input goes out. */
  private async focus(target: ComputerWindow, signal: AbortSignal) {
    const raised = structured(await this.client.call("activate_window", this.target(target), signal, false));
    const listed = structured(await this.client.call("list_windows", {}, signal, false));
    const windows = Array.isArray(listed.windows) ? (listed.windows as LinuxWindow[]) : [];
    const current = windows.find((window) => window.window_id === target.windowId);
    if (raised.ok === false || current?.focused !== true)
      throw new ComputerUseError(
        409,
        "目标窗口没有拿到键盘焦点，输入没有发出；请重新观察后再试",
        "window_not_focused",
        "not_sent",
        true
      );
  }

  async act(target: ComputerWindow, action: GuiAction, _frame: ComputerFrame, signal: AbortSignal) {
    const window = this.target(target);
    // Screenshot pixels of the window crop; the server takes them divided by the capture scale.
    const point = (x: number, y: number) => {
      const scale = this.scales.get(target.windowId) ?? 1;
      return { x: Math.round(x / scale), y: Math.round(y / scale), relative: true };
    };
    const call = (name: string, args: Record<string, unknown>, timeoutMs?: number) =>
      this.client.call(name, { ...window, ...args }, signal, true, timeoutMs);
    // Typing, keys, clicks and scrolls land wherever the focus and pointer are, so the target is raised
    // and must hold the focus first: otherwise they could reach a terminal the owner switched to.
    if (["click", "double_click", "scroll", "type", "key"].includes(action.type))
      await this.focus(target, signal);
    let reply: ToolReply;
    if (action.type === "click")
      reply = await call("click", { ...point(action.x, action.y), button: action.button });
    else if (action.type === "double_click")
      reply = await call("click", { ...point(action.x, action.y), button: "left", click_count: 2 });
    else if (action.type === "scroll")
      reply = await call("scroll", {
        ...point(action.x, action.y),
        direction: action.direction,
        // Five wheel notches make a page.
        pages: action.amount / 5
      });
    else if (action.type === "type") {
      reply = await call("type_text", { text: action.text }, 60_000);
      if (action.keys) for (const key of action.keys) reply = await call("press_key", { key });
    } else if (action.type === "key") reply = await call("press_key", { key: action.keys.join("+") });
    else if (action.type === "press")
      reply = await this.client.call(
        "perform_action",
        { element_identifier: action.elementId, ...window },
        signal,
        true
      );
    else if (action.type === "set_value")
      reply = await this.client.call(
        "set_value",
        { element_identifier: action.elementId, value: action.value, ...window },
        signal,
        true
      );
    else if (action.type === "activate") reply = await call("activate_window", {});
    else throw new ComputerUseError(400, "Linux 窗口不支持这个动作", "unsupported_action");
    const result = structured(reply);
    // The server answers some calls with ok: false and no error flag, such as a background notice.
    if (result.ok === false)
      throw new ComputerUseError(
        409,
        `computer-use-linux 未完成操作${typeof result.message === "string" ? `：${result.message.slice(0, 300)}` : ""}`,
        "native_rejected",
        "unknown",
        true
      );
  }
}
