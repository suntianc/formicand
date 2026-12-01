import { createInterface } from "node:readline";
import { MacCursorProcess } from "./macos-cursor-process.js";
import type { AXPageAnchor } from "./accessibility.js";
import { MacCaptureHost } from "./macos-share-process.js";
import { release } from "node:os";
import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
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
  get supportsProjections() {
    // Filter membership is public starting with macOS 15.2 (Darwin 24.2).
    const [major, minor] = release().split(".").map(Number);
    return process.platform === "darwin" && (major > 24 || (major === 24 && minor >= 2));
  }
  private readonly capture: MacCaptureHost;
  private cursor?: { target: ComputerWindow; display: MacCursorProcess };
  private userStop?: (sessionId: string) => void;
  /** The helper draws its own island, so the app needs no in-page indicator while a session runs. */
  readonly desktopIndicator = true;
  onUserStop(listener: (sessionId: string) => void) {
    this.userStop = listener;
  }
  startCursor(
    target: ComputerWindow,
    lifetime: AbortSignal,
    session: { sessionId: string; mode: "observe" | "control" }
  ) {
    lifetime.throwIfAborted();
    this.cursor?.display.close();
    const display = new MacCursorProcess(this.executable);
    display.onUserStop = () => this.userStop?.(session.sessionId);
    this.cursor = { target, display };
    lifetime.addEventListener(
      "abort",
      () => {
        display.close();
        if (this.cursor?.display === display) this.cursor = undefined;
      },
      { once: true }
    );
    display.show({ island: { application: target.application, mode: session.mode } });
    display.show({ target });
  }
  constructor(
    private readonly executable = process.env.FORMICAND_COMPUTER_USE_EXECUTABLE ||
      resolve(process.env.FORMICAND_HARNESS_ROOT || process.cwd(), "dist/src/gui/formicand-computer-use")
  ) {
    this.capture = new MacCaptureHost(executable);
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
  async windowConsent(action: "check" | "commit" | "pause" | "forget", backendId: string, receipt: string) {
    const reply = await this.request<{ state: unknown }>({
      operation: "window-consent",
      action,
      backendId,
      receipt
    });
    if (reply.state !== "active" && reply.state !== "paused" && reply.state !== "absent")
      throw Error("无效的窗口授权状态");
    return reply.state;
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
    const element =
      "elementId" in action
        ? frame.accessibility?.elements.find((node) => node.elementId === action.elementId)
        : undefined;
    if ("elementId" in action && !element)
      throw new ComputerUseError(409, "控件不属于本次观察", "stale_element", "not_sent", true);
    const owner = this.cursor;
    const display =
      owner && owner.target.pid === target.pid && owner.target.windowId === target.windowId
        ? owner.display
        : undefined;
    // Never pass the previous screenshot back across the native boundary.
    await this.request(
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
  }
}
