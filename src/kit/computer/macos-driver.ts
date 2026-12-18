import { createInterface } from "node:readline";
import { MacCursorProcess } from "./macos-cursor-process.js";
import type { AXPageAnchor } from "./accessibility.js";
import { MacCaptureHost } from "./macos-share-process.js";
import { release } from "node:os";
import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MacCuaClient } from "./macos-cua.js";
import type { GuiAction } from "./contracts.js";
import {
  ComputerUseError,
  type OpenedApplication,
  type RenderSampling,
  type ComputerDriver,
  type ComputerFrame,
  type ComputerStatus,
  type ComputerWindow
} from "./computer-use.js";

export class MacComputerDriver implements ComputerDriver {
  readonly actionTypes: readonly GuiAction["type"][] = [
    "activate",
    "click",
    "double_click",
    "scroll",
    "drag",
    "menu",
    "type",
    "key",
    "press",
    "confirm",
    "set_value"
  ];
  get supportsProjections() {
    // Filter membership is public starting with macOS 15.2 (Darwin 24.2).
    const [major, minor] = release().split(".").map(Number);
    return process.platform === "darwin" && (major > 24 || (major === 24 && minor >= 2));
  }
  private readonly capture: MacCaptureHost;
  private readonly cua: MacCuaClient;
  private cursor?: { target: ComputerWindow; display: MacCursorProcess };
  /** A window the Agent activated after it refused background input; its input then goes through the foreground. */
  private foreground?: ComputerWindow;
  startCursor(target: ComputerWindow, lifetime: AbortSignal) {
    lifetime.throwIfAborted();
    this.foreground = undefined;
    this.cursor?.display.close();
    const display = new MacCursorProcess(this.executable);
    this.cursor = { target, display };
    lifetime.addEventListener(
      "abort",
      () => {
        display.close();
        if (this.cursor?.display === display) this.cursor = undefined;
      },
      { once: true }
    );
    // The cursor first appears where the first action lands, not at a default spot in the window.
  }
  constructor(
    private readonly executable = process.env.FORMICAND_COMPUTER_USE_EXECUTABLE ||
      resolve(process.env.FORMICAND_HARNESS_ROOT || process.cwd(), "dist/src/gui/formicand-computer-use"),
    /** Cua Driver keeps its settings and history here instead of the user's home. */
    cuaHome?: string
  ) {
    this.capture = new MacCaptureHost(executable);
    this.cua = new MacCuaClient(
      join(dirname(executable), "formicand-computer-use-cua", "cua-driver"),
      cuaHome
    );
  }
  private async request<T>(
    body: unknown,
    signal?: AbortSignal,
    timeoutMs = 15_000,
    display?: MacCursorProcess
  ): Promise<T> {
    const operation = (body as { operation?: string }).operation;
    const acting = operation === "act" || operation === "open-app";
    signal?.throwIfAborted();
    if (process.platform !== "darwin")
      throw new ComputerUseError(503, "Computer Use 当前支持 macOS", "driver_unavailable");
    await access(this.executable, constants.X_OK).catch(() => {
      throw new ComputerUseError(
        503,
        "未找到 Computer Use 原生驱动，请运行 npm run build:computer-use",
        "driver_unavailable"
      );
    });
    signal?.throwIfAborted();
    return new Promise<T>((done, reject) => {
      const child = spawn(this.executable, [], { stdio: ["pipe", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      let size = 0,
        failure: Error | undefined;
      const abort = () => {
        failure = Object.assign(new DOMException("Computer Use 操作已取消", "AbortError"), {
          errorCode: "cancelled",
          dispatchStatus: acting ? "unknown" : "not_sent",
          requiresObservation: acting
        });
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => {
        failure = new ComputerUseError(
          408,
          "Computer Use 操作超时",
          "driver_timeout",
          acting ? "unknown" : "not_sent",
          acting
        );
        child.kill("SIGKILL");
      }, timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 12 * 1024 * 1024) {
          failure = new ComputerUseError(
            502,
            "原生驱动响应超限",
            "invalid_driver_response",
            acting ? "unknown" : "not_sent",
            acting
          );
          child.kill("SIGKILL");
        } else chunks.push(chunk);
      });
      if (display) {
        createInterface({ input: child.stderr }).on("line", (line) => {
          if (
            this.cursor?.display !== display ||
            signal?.aborted ||
            !line.startsWith("cursor ") ||
            line.length > 4096
          )
            return;
          try {
            const point = JSON.parse(line.slice(7));
            if (Number.isFinite(point.x) && Number.isFinite(point.y) && typeof point.label === "string")
              display.show({ x: point.x, y: point.y, label: point.label });
          } catch (error) {
            process.stderr.write(
              "Formicand cursor feedback: " + (error instanceof Error ? error.name : "invalid data") + "\n"
            );
            // A malformed cue must not leave the cursor pointing at an earlier control.
            display.show({ target: this.cursor.target });
          }
        });
      } else child.stderr.resume();
      child.stdin.on("error", () => {});
      child.once("error", (error) => {
        failure = new ComputerUseError(503, error.message, "driver_unavailable");
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (failure) {
          reject(failure);
          return;
        }
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            error?: string;
            errorCode?: string;
            dispatchStatus?: string;
          };
          if (code !== 0 || result.error)
            throw new ComputerUseError(
              409,
              result.error || "原生驱动未完成操作",
              typeof result.errorCode === "string" && /^[a-z_]{1,64}$/.test(result.errorCode)
                ? result.errorCode
                : "native_rejected",
              acting
                ? result.dispatchStatus === "not_sent"
                  ? "not_sent"
                  : result.dispatchStatus === "sent"
                    ? "sent"
                    : "unknown"
                : "not_sent",
              operation === "act" ||
                result.errorCode === "stale_cursor" ||
                (operation === "open-app" && result.dispatchStatus !== "not_sent")
            );
          done(result as T);
        } catch (error) {
          reject(
            error instanceof ComputerUseError
              ? error
              : new ComputerUseError(
                  502,
                  "原生驱动返回无效 JSON",
                  "invalid_driver_response",
                  acting ? "unknown" : "not_sent",
                  acting
                )
          );
        }
      });
      child.stdin.end(JSON.stringify(body));
      if (signal?.aborted) abort();
    });
  }
  openApp(app: string, activate: boolean, signal: AbortSignal) {
    return this.request<OpenedApplication>({ operation: "open-app", app, activate }, signal);
  }
  async status(signal?: AbortSignal): Promise<ComputerStatus> {
    if (process.platform !== "darwin")
      return {
        available: false,
        screenRecording: false,
        accessibility: false,
        windows: [],
        reason: "Computer Use 当前支持 macOS 桌面版"
      };
    return this.request<ComputerStatus>({ operation: "status" }, signal).catch((error) => ({
      available: false,
      screenRecording: false,
      accessibility: false,
      windows: [],
      reason: error instanceof Error ? error.message : "原生驱动不可用"
    }));
  }
  projectWindow(
    signal: AbortSignal,
    slot: number,
    ended: (userStopped: boolean) => void,
    target?: ComputerWindow
  ) {
    return this.capture.project(signal, slot, ended, target);
  }
  stopProjections() {
    this.capture.stop();
  }
  requestPermissions(permission: "screenRecording" | "accessibility") {
    // A person may spend longer than an ordinary operation confirming macOS UI.
    return this.request({ operation: "permissions", permission }, undefined, 5 * 60_000);
  }
  observe(
    target: ComputerWindow,
    signal: AbortSignal,
    maxElements?: number,
    start?: AXPageAnchor,
    sampling?: RenderSampling
  ) {
    return this.supportsProjections
      ? this.capture.observe(target, signal, maxElements, start, sampling)
      : this.request<ComputerFrame>({ operation: "observe", target, maxElements, start, sampling }, signal);
  }
  async act(target: ComputerWindow, action: GuiAction, frame: ComputerFrame, signal: AbortSignal) {
    const owner = this.cursor;
    const display =
      owner && owner.target.pid === target.pid && owner.target.windowId === target.windowId
        ? owner.display
        : undefined;
    if (action.type === "restore")
      throw new ComputerUseError(409, "此驱动不支持显式还原", "unsupported_action");
    if (action.type === "activate" || "elementId" in action) {
      const element =
        "elementId" in action
          ? frame.accessibility?.elements.find((node) => node.elementId === action.elementId)
          : undefined;
      if ("elementId" in action && !element)
        throw new ComputerUseError(409, "控件不属于本次观察", "stale_element", "not_sent", true);
      // Never pass the previous screenshot back across the native boundary.
      const result = await this.request<{ fieldMatches?: unknown }>(
        {
          operation: "act",
          sessionCursor: Boolean(display),
          target,
          action,
          ...(element ? { element } : {}),
          frame: { width: frame.width, height: frame.height, frame: frame.frame }
        },
        signal,
        15_000,
        display
      );
      if (action.type === "activate") this.foreground = target;
      if (action.type === "set_value")
        return { fieldMatches: typeof result.fieldMatches === "boolean" ? result.fieldMatches : null };
      return;
    }
    return this.actWithCua(target, action, frame, signal, display);
  }

  /** Pointer, keyboard and menu input go through Cua Driver, which delivers them without fronting the window. */
  private async actWithCua(
    target: ComputerWindow,
    action: Exclude<GuiAction, { type: "activate" | "restore" | "press" | "confirm" | "set_value" }>,
    frame: ComputerFrame,
    signal: AbortSignal,
    display?: MacCursorProcess
  ) {
    if (process.platform !== "darwin")
      throw new ComputerUseError(503, "Computer Use 当前支持 macOS", "driver_unavailable");
    const window = {
      pid: target.pid,
      window_id: target.windowId,
      ...(this.foreground?.pid === target.pid &&
        this.foreground.windowId === target.windowId && { delivery_mode: "foreground" })
    };
    const area = frame.frame;
    // Observation pixels to window points, then to the pixels of Cua's own capture.
    const toPoints = (x: number, y: number) => ({
      x: (x * area.width) / frame.width,
      y: (y * area.height) / frame.height
    });
    const show = (at: { x: number; y: number }, label: string) => {
      if (display && !signal.aborted) display.show({ x: area.x + at.x, y: area.y + at.y, label });
    };
    const cue = (x: number, y: number, label: string) => show(toPoints(x, y), label);
    const cueWindow = (label: string) =>
      show({ x: Math.min(36, area.width / 2), y: Math.min(62, area.height / 2) }, label);
    let ratio = 1;
    if ("x" in action) {
      // Cua accepts window pixels only after it captured the window itself; a small image is enough.
      const shot = await this.cua.call(
        "get_window_state",
        {
          pid: target.pid,
          window_id: target.windowId,
          include_accessibility_tree: false,
          screenshot_format: "jpeg",
          screenshot_quality: 30,
          max_dimension: 480
        },
        signal,
        false
      );
      const state = shot.structuredContent ?? {};
      const bounds = state.window_bounds as
        Partial<Record<"x" | "y" | "width" | "height", unknown>> | undefined;
      const width = state.screenshot_width;
      if (
        !bounds ||
        typeof width !== "number" ||
        !(width > 0) ||
        typeof bounds.width !== "number" ||
        !(bounds.width > 0)
      )
        throw new ComputerUseError(502, "Cua Driver 返回无效窗口截图", "invalid_driver_response");
      if (
        (["x", "y", "width", "height"] as const).some(
          (key) => typeof bounds[key] !== "number" || Math.abs(bounds[key] - area[key]) >= 1
        )
      )
        throw new ComputerUseError(
          409,
          "窗口位置和尺寸与最近观察不一致，请重新观察",
          "target_changed",
          "not_sent",
          true
        );
      ratio = width / bounds.width;
    }
    const pixels = (x: number, y: number) => {
      const at = toPoints(x, y);
      return { x: at.x * ratio, y: at.y * ratio };
    };
    let reply;
    switch (action.type) {
      case "click":
      case "double_click": {
        cue(action.x, action.y, "");
        const at = pixels(action.x, action.y);
        reply = await this.cua.call(
          action.type,
          { ...window, ...at, ...(action.type === "click" && { button: action.button }) },
          signal,
          true
        );
        break;
      }
      case "scroll":
        cue(action.x, action.y, "");
        reply = await this.cua.call(
          "scroll",
          { ...window, ...pixels(action.x, action.y), direction: action.direction, amount: action.amount },
          signal,
          true
        );
        break;
      case "drag": {
        const from = pixels(action.x, action.y);
        const to = pixels(action.toX, action.toY);
        cue(action.toX, action.toY, "");
        reply = await this.cua.call(
          "drag",
          { ...window, from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y },
          signal,
          true
        );
        break;
      }
      case "menu":
        reply = await this.cua.call("invoke_menu", { ...window, path: action.path }, signal, true);
        break;
      case "type":
        cueWindow("输入中");
        reply = await this.cua.call("type_text", { ...window, text: action.text }, signal, true, 60_000);
        break;
      case "key": {
        // Cua takes the modifiers first and the one main key last.
        const keys = [
          ...action.keys.filter((key) => key in KEY_SYMBOLS),
          ...action.keys.filter((key) => !(key in KEY_SYMBOLS))
        ];
        const named = keys.map((key) => CUA_KEYS[key] ?? key.toLowerCase());
        cueWindow(keys.map((key) => KEY_SYMBOLS[key] ?? key).join(" "));
        reply =
          named.length === 1
            ? await this.cua.call("press_key", { ...window, key: named[0] }, signal, true)
            : await this.cua.call("hotkey", { ...window, keys: named }, signal, true);
        break;
      }
    }
    return { effectVerified: reply.structuredContent?.effect === "confirmed" };
  }
}

/** Our key names to Cua Driver's; letters and digits pass through in lower case. */
const CUA_KEYS: Record<string, string> = {
  Meta: "cmd",
  Control: "ctrl",
  Alt: "option",
  Shift: "shift",
  Enter: "return",
  Tab: "tab",
  Escape: "escape",
  Backspace: "backspace",
  Delete: "forward_delete",
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown"
};
const KEY_SYMBOLS: Record<string, string> = { Meta: "⌘", Control: "⌃", Alt: "⌥", Shift: "⇧" };
