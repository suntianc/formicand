import { access } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { WindowsAppAccess, type AppDecision } from "./windows-app-access.js";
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
  readonly appAccess: WindowsAppAccess;
  readonly actionTypes = ["activate", "click", "press", "set_value", "restore"] as const;
  private targets: ComputerWindow[] = [];
  private readonly transport: WindowsComputerTransport;
  private expiresAt = 0;
  private sessionId?: string;
  private onPause?: (reason: string) => void;
  constructor(
    private readonly executable: string,
    grantsFile?: string
  ) {
    this.appAccess = new WindowsAppAccess(grantsFile);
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
  reset() {
    this.appAccess.reset();
    this.targets = [];
    this.expiresAt = 0;
    this.sessionId = undefined;
    this.transport.reset();
  }
  approvalValid() {
    return this.transport.connected && Date.now() < this.expiresAt;
  }
  revokeApproval() {
    this.reset();
    this.onPause?.("approval_revoked");
  }
  async authenticate(identity: { backendId: string; pid: number }, signal: AbortSignal) {
    signal.throwIfAborted();
    if (identity.pid !== process.pid || !/^[a-zA-Z0-9_-]{1,80}$/.test(identity.backendId))
      throw new Error("Invalid backend identity");
    if (this.expiresAt) this.onPause?.("approval_replaced");
    this.reset();
    const answer = await this.transport.request(
      { operation: "approve", backendId: identity.backendId, pid: identity.pid },
      signal
    );
    signal.throwIfAborted();
    this.sessionId = undefined;
    this.expiresAt = answer === "verified" ? Date.now() + 30 * 60000 : 0;
    switch (answer) {
      case "verified":
        return true;
      case "cancelled":
        return "cancelled" as const;
      case "denied":
        return false;
      case "not_configured":
        return "not_configured" as const;
      default:
        throw new Error("Local authentication unavailable");
    }
  }
  async prepare(target: ComputerWindow, sessionId: string, mode: "observe" | "control", signal: AbortSignal) {
    if (!this.approvalValid())
      throw new ComputerUseError(403, "需要重新确认本机窗口访问", "host_approval_required");
    if (this.sessionId !== sessionId) {
      await this.transport.request({ operation: "bind", sessionId, target, mode }, signal);
      signal.throwIfAborted();
      this.sessionId = sessionId;
    }
  }
  unbind() {
    this.sessionId = undefined;
    const generation = this.transport.generation;
    if (this.approvalValid())
      void this.transport.request({ operation: "unbind" }).catch((error: unknown) => {
        if (this.transport.generation === generation) {
          this.reset();
          this.onPause?.(error instanceof ComputerUseError ? error.errorCode : "unbind_failed");
        }
      });
  }
  async approveSelection(
    target: ComputerWindow,
    taskId: string,
    mode: "observe" | "control",
    signal: AbortSignal
  ) {
    const source = this.targets.find(
      (item) => item.windowId === target.windowId && item.bundleId === target.bundleId
    );
    if (!source || !this.approvalValid())
      throw new ComputerUseError(403, "窗口授权已失效", "host_approval_required");
    const key = await this.appKey(source, signal);
    signal.throwIfAborted();
    this.appAccess.select(key, source, taskId, mode);
    return source;
  }
  async decideApp(id: string, decision: AppDecision, signal: AbortSignal) {
    const item = this.appAccess.request(id);
    if (decision !== "deny" && (await this.appKey(item.target, signal)) !== item.key)
      throw new ComputerUseError(409, "目标应用已改变", "target_changed");
    this.appAccess.decide(id, decision);
  }
  private async appKey(source: ComputerWindow, signal: AbortSignal) {
    const generation = this.transport.generation;
    const path = await this.transport.request({ operation: "identify", target: source }, signal);
    if (typeof path !== "string" || !/^[a-z]:\\/i.test(path))
      throw new ComputerUseError(409, "无法确认应用身份", "target_changed");
    const hash = createHash("sha256").update(path.toLowerCase()).update("\0");
    for await (const bytes of createReadStream(path, { signal })) hash.update(bytes);
    signal.throwIfAborted();
    if (generation !== this.transport.generation || !this.approvalValid())
      throw new ComputerUseError(403, "应用授权已取消");
    return hash.digest("hex");
  }
  async status(signal?: AbortSignal, list = false): Promise<ComputerStatus> {
    signal?.throwIfAborted();
    const offline = (reason: string) => ({ ...unavailable(reason), applicationApproval: true });
    try {
      await access(this.executable);
      const raw = await this.transport.request({ operation: "status", list, pid: process.pid }, signal);
      if (!raw || typeof raw !== "object") throw new Error("Invalid Windows status");
      const result = raw as Record<string, unknown>;
      if (result.desktop !== true) {
        if (this.approvalValid()) this.revokeApproval();
        return offline("无法确认执行主机处于已解锁的交互桌面");
      }
      if (result.capture !== true) return offline("执行主机不支持 Windows 图形捕获");
      if (result.approval === "untrusted_host") return offline("窗口访问需要执行主机的 Windows 桌面安装包");
      if (result.approval !== "available")
        return offline(
          result.approval === "not_configured"
            ? "执行主机尚未配置 Windows Hello"
            : "执行主机的 Windows Hello 窗口验证不可用"
        );
      if (
        !Array.isArray(result.windows) ||
        result.windows.length > 256 ||
        !result.windows.every(windowRecord)
      )
        throw new Error("Invalid Windows targets");
      if (list) this.targets = result.windows;
      return {
        available: true,
        screenRecording: true,
        accessibility: true,
        controlAvailable: true,
        applicationApproval: true,
        requestablePermissions: [],
        windows: result.windows.map((item) => ({ ...item, title: "" }))
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ComputerUseError && error.errorCode === "approval_pending")
        return offline(error.message);
      return offline(
        error instanceof Error && "code" in error && error.code === "ENOENT"
          ? "执行主机未安装 Windows 窗口驱动"
          : "Windows 窗口驱动检测失败"
      );
    }
  }
  async observe(target: ComputerWindow, signal: AbortSignal): Promise<ComputerFrame> {
    const result = await this.transport.request(
      { operation: "observe", sessionId: this.sessionId, target },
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
    const element =
      action.type === "press" || action.type === "set_value"
        ? frame.accessibility?.elements.find((el) => el.elementId === action.elementId)
        : undefined;
    await this.transport.request(
      {
        operation: "act",
        sessionId: this.sessionId,
        target,
        action,
        frame: { width: frame.width, height: frame.height, frame: frame.frame },
        element
      },
      signal
    );
  }
}
