import { DEFAULT_AX_ELEMENTS } from "./accessibility.js";
import { access } from "node:fs/promises";
import {
  ComputerUseError,
  type ComputerDriver,
  type ComputerFrame,
  type ComputerStatus,
  type ComputerWindow
} from "./computer-use.js";
import type { GuiAction } from "./contracts.js";
import { WindowsComputerTransport } from "./windows-transport.js";

export function unavailable(reason: string): ComputerStatus {
  return {
    available: false,
    screenRecording: false,
    accessibility: false,
    controlAvailable: false,
    requestablePermissions: [],
    windows: [],
    reason
  };
}
function windowRecord(input: unknown): input is ComputerWindow {
  if (!input || typeof input !== "object") return false;
  const item = input as Record<string, unknown>;
  return (
    typeof item.pid === "number" &&
    item.pid > 0 &&
    Number.isSafeInteger(item.pid) &&
    typeof item.windowId === "number" &&
    item.windowId > 0 &&
    Number.isSafeInteger(item.windowId) &&
    ["bundleId", "application", "title"].every(
      (key) => typeof item[key] === "string" && item[key].length <= 1024
    )
  );
}
export class WindowsComputerDriver implements ComputerDriver {
  readonly reselectAfterPause = true;
  readonly exclusiveDesktop = true;
  readonly automaticWindowAccess = true;
  readonly actionTypes = ["click", "press", "set_value", "key", "type", "restore", "activate"] as const;
  private readonly transport: WindowsComputerTransport;
  private sessionId?: string;
  private onPause?: (reason: string) => void;
  constructor(private readonly executable: string) {
    this.transport = new WindowsComputerTransport(executable);
  }
  onInterruption(listener: (reason: string) => void) {
    this.onPause = listener;
    this.transport.onInterruption = (reason) => {
      this.reset();
      listener(reason);
    };
  }
  onTargetClosed(listener: (sessionId: string) => void) {
    this.transport.onTargetClosed = listener;
  }
  onUserStop(listener: (sessionId: string) => void) {
    this.transport.onUserStop = listener;
  }
  reset() {
    this.sessionId = undefined;
    this.transport.reset();
  }
  async prepare(target: ComputerWindow, sessionId: string, mode: "observe" | "control", signal: AbortSignal) {
    if (this.sessionId !== sessionId) {
      await this.transport.request({ operation: "bind", sessionId, target, mode }, signal);
      signal.throwIfAborted();
      this.sessionId = sessionId;
    }
  }
  unbind() {
    this.sessionId = undefined;
    const generation = this.transport.generation;
    if (this.transport.connected)
      void this.transport.request({ operation: "unbind" }).catch((error: unknown) => {
        if (this.transport.generation === generation) {
          this.reset();
          this.onPause?.(error instanceof ComputerUseError ? error.errorCode : "unbind_failed");
        }
      });
  }
  async status(signal?: AbortSignal, list = false): Promise<ComputerStatus> {
    signal?.throwIfAborted();
    try {
      await access(this.executable);
      const raw = await this.transport.request({ operation: "status", list, pid: process.pid }, signal);
      if (!raw || typeof raw !== "object") throw new Error("Invalid Windows status");
      const result = raw as Record<string, unknown>;
      if (result.desktop !== true) {
        return unavailable("无法确认执行主机处于已解锁的交互桌面");
      }
      if (result.capture !== true) return unavailable("执行主机未安装完整的 Cua Driver");
      if (result.trusted !== true) return unavailable("窗口访问需要执行主机的 Windows 桌面安装包");
      if (
        !Array.isArray(result.windows) ||
        result.windows.length > 256 ||
        !result.windows.every(windowRecord)
      )
        throw new Error("Invalid Windows targets");
      return {
        available: true,
        screenRecording: true,
        accessibility: true,
        controlAvailable: true,
        requestablePermissions: [],
        windows: result.windows
      };
    } catch (error) {
      signal?.throwIfAborted();
      return unavailable(
        error instanceof Error && "code" in error && error.code === "ENOENT"
          ? "执行主机未安装 Windows 窗口驱动"
          : "Windows 窗口驱动检测失败"
      );
    }
  }
  async boundTarget(target: ComputerWindow, sessionId: string, signal?: AbortSignal) {
    const result = await this.transport.request({ operation: "target", sessionId, target }, signal);
    if (
      !windowRecord(result) ||
      result.pid !== target.pid ||
      result.windowId !== target.windowId ||
      result.bundleId !== target.bundleId
    )
      throw new ComputerUseError(502, "Windows 驱动返回了无效窗口", "invalid_driver_response");
    return result;
  }
  observe(target: ComputerWindow, signal: AbortSignal, maxElements = DEFAULT_AX_ELEMENTS) {
    return this.readFrame(target, signal, false, maxElements);
  }
  preview(target: ComputerWindow, signal: AbortSignal) {
    return this.readFrame(target, signal, true, DEFAULT_AX_ELEMENTS);
  }
  private async readFrame(
    target: ComputerWindow,
    signal: AbortSignal,
    preview: boolean,
    maxElements: number
  ): Promise<ComputerFrame> {
    const result = await this.transport.request(
      { operation: "observe", preview, maxElements, sessionId: this.sessionId, target },
      signal
    );
    if (!result || typeof result !== "object" || !("frame" in result))
      throw new ComputerUseError(502, "Windows 驱动返回无效观察", "invalid_driver_response");
    return result as ComputerFrame;
  }
  async restore(target: ComputerWindow, signal: AbortSignal) {
    await this.transport.request(
      { operation: "act", sessionId: this.sessionId, target, action: { type: "restore" } },
      signal
    );
  }
  async act(target: ComputerWindow, action: GuiAction, frame: ComputerFrame, signal: AbortSignal) {
    const result = await this.transport.request(
      {
        operation: "act",
        sessionId: this.sessionId,
        target,
        action,
        frame: { width: frame.width, height: frame.height, frame: frame.frame }
      },
      signal
    );
    if (
      !result ||
      typeof result !== "object" ||
      !("effectVerified" in result) ||
      typeof result.effectVerified !== "boolean"
    )
      throw new ComputerUseError(502, "Windows 输入回执无效", "invalid_driver_response", "unknown", true);
    return { effectVerified: result.effectVerified };
  }
}
