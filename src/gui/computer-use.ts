import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { GuiAction } from "./contracts.js";
import { computerAction, ComputerUseError, COMPUTER_KEYS } from "./computer-action.js";
import {
  accessibilityObservation,
  computerWaitCondition,
  driverAccessibility,
  waitConditionMet,
  type DriverAccessibility
} from "./accessibility.js";

export { computerAction, ComputerUseError, COMPUTER_KEYS } from "./computer-action.js";

export interface ComputerWindow {
  minimized?: boolean;
  pid: number;
  windowId: number;
  bundleId: string;
  application: string;
  title: string;
}
export interface ComputerStatus {
  requestablePermissions?: ("screenRecording" | "accessibility")[];
  available: boolean;
  screenRecording: boolean;
  accessibility: boolean;
  controlAvailable?: boolean;
  secureInput?: boolean;
  postEventAccess?: boolean;
  reason?: string;
  windows: ComputerWindow[];
}
export interface ComputerFrame {
  coordinateClick?: boolean;
  supportedKeys?: string[];
  textInput?: boolean;
  nativeMenu?: "target" | "other";
  width: number;
  height: number;
  image: string;
  frame: { x: number; y: number; width: number; height: number };
  accessibilityText?: string;
  accessibility?: DriverAccessibility;
}
export interface ComputerDriver {
  exclusiveDesktop?: boolean;
  actionTypes?: readonly GuiAction["type"][];
  automaticWindowAccess?: boolean;
  status(signal?: AbortSignal, includeWindows?: boolean): Promise<ComputerStatus>;
  boundTarget?(target: ComputerWindow, sessionId: string, signal?: AbortSignal): Promise<ComputerWindow>;
  restore?(target: ComputerWindow, signal: AbortSignal): Promise<void>;
  onInterruption?(listener: (reason: string) => void): void;
  onTargetClosed?(listener: (sessionId: string) => void): void;
  reset?(): void;
  unbind?(): void;
  prepare?(
    target: ComputerWindow,
    sessionId: string,
    mode: "observe" | "control",
    signal: AbortSignal
  ): Promise<void>;
  reselectAfterPause?: boolean;
  requestPermissions?(permission: "screenRecording" | "accessibility"): Promise<unknown>;
  observe(target: ComputerWindow, signal: AbortSignal, preview?: boolean): Promise<ComputerFrame>;
  act(
    target: ComputerWindow,
    action: GuiAction,
    frame: ComputerFrame,
    signal: AbortSignal
  ): Promise<void | { effectVerified: boolean }>;
}
export interface ComputerPolicy {
  enabled: boolean;
  mode: "observe" | "control";
}
export interface ComputerRequestEpoch {
  host: number;
  task: number;
}
interface Session {
  source: "task" | "global";
  sessionId: string;
  taskId: string;
  target: ComputerWindow;
  mode: "observe" | "control";
  state: "active" | "paused" | "ended";
  expiresAt: number;
  abort: AbortController;
  observation?: ComputerFrame & { observationId: string; capturedAt: string; at: number };
  restoreId?: string;
  preview?: ComputerFrame & { capturedAt: string };
  activity: Array<{ at: string; operation: string; outcome: string }>;
}
interface SelectionRequest {
  taskId: string;
  pid: number;
  windowId: number;
  mode: "observe" | "control";
  abort: AbortController;
  signal: AbortSignal;
}

function abortAfterDispatch(signal: AbortSignal): never {
  const reason = signal.reason as Error;
  if (reason instanceof ComputerUseError)
    throw new ComputerUseError(reason.status, reason.message, reason.errorCode, "sent", true);
  throw Object.assign(reason, {
    errorCode: reason.name === "TimeoutError" ? "driver_timeout" : "cancelled",
    dispatchStatus: "sent",
    requiresObservation: true
  });
}

/** One desktop owner. Trusted IPC grants policy; consumers select only within that policy. */
export class ComputerUse {
  private session?: Session;
  private tail: Promise<unknown> = Promise.resolve();
  private intentVersion = 0;
  private pendingAuthorization?: { taskId: string };
  private policy: ComputerPolicy = { enabled: false, mode: "observe" };
  private paused = false;
  private pauseReason?: string;
  private cancelledTasks = new Set<string>();
  private taskVersions = new Map<string, number>();
  private pendingSelections = new Set<SelectionRequest>();
  private selecting?: SelectionRequest;
  private changed = new Set<() => void>();
  constructor(
    private readonly driver: ComputerDriver,
    private readonly clock = Date.now,
    private readonly authorizeTask: (taskId: string) => Promise<unknown> = async () => {}
  ) {
    driver.onTargetClosed?.((id) => {
      if (this.session?.sessionId === id && this.session.state === "active")
        this.endSession(this.session, "ended", new ComputerUseError(409, "目标窗口已关闭", "target_closed"));
    });
    driver.onInterruption?.((reason) => {
      if (this.automaticWindowAccess) return this.releaseSessions();
      if (this.policy.enabled || this.session?.state === "active" || this.pendingSelections.size)
        this.takeOver(reason);
      else this.driver.reset?.();
    });
  }
  get automaticWindowAccess() {
    return this.driver.automaticWindowAccess === true;
  }
  status(signal?: AbortSignal) {
    return this.driver.status(signal);
  }
  requestEpoch(taskId: string): ComputerRequestEpoch {
    return { host: this.intentVersion, task: this.taskVersions.get(taskId) ?? 0 };
  }
  assertRequestEpoch(taskId: string, epoch: ComputerRequestEpoch) {
    const current = this.requestEpoch(taskId);
    if (epoch.host !== current.host || epoch.task !== current.task)
      throw new ComputerUseError(403, "窗口请求已取消，请重新读取当前状态");
  }
  /** Read-only policy metadata never grants access or exposes another Task's image. */
  access(taskId?: string) {
    return {
      automaticWindowAccess: this.automaticWindowAccess,
      policy: { ...this.policy },
      paused: this.paused,
      ...(this.paused && this.pauseReason ? { pauseReason: this.pauseReason } : {}),
      taskBlocked: Boolean(taskId && this.cancelledTasks.has(taskId)),
      owner:
        this.session && this.session.state !== "ended"
          ? {
              taskId: this.session.taskId,
              target:
                this.driver.exclusiveDesktop && this.session.taskId !== taskId
                  ? { ...this.session.target, title: "" }
                  : this.session.target,
              state: this.session.state,
              mode: this.session.mode
            }
          : null,
      waitingTaskIds: [...new Set([...this.pendingSelections].map((request) => request.taskId))]
    };
  }
  /** This method is called only through the trusted host channel, never HTTP. */
  configurePolicy(value: ComputerPolicy) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 策略值来自受信宿主 IPC，旧渲染进程可能缺字段或传错类型
    if (!value || typeof value.enabled !== "boolean" || !["observe", "control"].includes(value.mode))
      throw new ComputerUseError(400, "全局策略不合法");
    if (!value.enabled || value.enabled !== this.policy.enabled || value.mode !== this.policy.mode) {
      this.invalidateSelections();
      this.intentVersion++;
      if (this.session) this.endSession(this.session, "ended");
      if (value.enabled && !this.policy.enabled) {
        this.paused = false;
        this.cancelledTasks.clear();
      }
    }
    this.policy = { enabled: value.enabled, mode: value.mode };
    return this.access();
  }
  private notify() {
    for (const wake of this.changed) wake();
    this.changed.clear();
  }
  private invalidateSelections(taskId?: string) {
    for (const request of this.pendingSelections)
      if (!taskId || request.taskId === taskId) request.abort.abort();
    this.notify();
  }
  private endSession(session: Session, state: "paused" | "ended", reason?: ComputerUseError) {
    session.state = state;
    session.restoreId = undefined;
    this.driver.unbind?.();
    session.abort.abort(reason);
    session.observation = undefined;
    session.preview = undefined;
    this.notify();
  }
  private assertPolicy(taskId: string, mode: "observe" | "control") {
    if (!this.policy.enabled)
      throw new ComputerUseError(
        403,
        this.automaticWindowAccess
          ? "请连接执行主机的 Formicand 桌面版"
          : "全局窗口访问尚未开启，请使用桌面设置"
      );
    if (this.paused) throw new ComputerUseError(403, "窗口访问已暂停，请用户显式恢复");
    if (this.cancelledTasks.has(taskId))
      throw new ComputerUseError(403, "任务窗口访问已取消，请用户显式恢复");
    if (mode === "control" && this.policy.mode !== "control")
      throw new ComputerUseError(403, "全局策略仅观察");
  }
  async discover(taskId: string, signal?: AbortSignal) {
    this.assertPolicy(taskId, "observe");
    const version = this.intentVersion;
    const status = await this.driver.status(signal, true);
    signal?.throwIfAborted();
    this.assertPolicy(taskId, "observe");
    if (version !== this.intentVersion) throw new ComputerUseError(403, "窗口发现已取消");
    return status;
  }
  private async validateTarget(
    pid: number,
    windowId: number,
    mode: "observe" | "control",
    signal?: AbortSignal,
    owner?: Session
  ) {
    const status = await this.driver.status(signal, true);
    signal?.throwIfAborted();
    if (!status.available || !status.screenRecording || (mode === "control" && !status.accessibility))
      throw new ComputerUseError(403, status.reason || "请先在系统设置中开启屏幕录制及辅助功能权限");
    if (
      mode === "control" &&
      (status.controlAvailable === false || status.secureInput === true || status.postEventAccess === false)
    )
      throw new ComputerUseError(403, status.reason || "当前没有可操作的前台桌面，请解锁屏幕后重试");
    const target = status.windows.find((window) => window.pid === pid && window.windowId === windowId);
    if (!target) {
      const error = new ComputerUseError(409, "目标窗口已关闭或不可见，请重新选择", "target_closed");
      if (
        this.driver.exclusiveDesktop &&
        owner &&
        this.session === owner &&
        owner.target.pid === pid &&
        owner.target.windowId === windowId
      ) {
        // Enumeration is a snapshot. A bound native handle can outlive a restore animation.
        if (this.driver.boundTarget) return this.driver.boundTarget(owner.target, owner.sessionId, signal);
        this.endSession(owner, "ended", error);
      }
      throw error;
    }
    return target;
  }
  /** FIFO acquisition holds the desktop across the complete observe/action workflow. */
  select(taskId: string, pid: number, windowId: number, mode: "observe" | "control", signal?: AbortSignal) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- mode 由 HTTP/IPC 请求传入，声明为联合类型但运行期可能是任意字符串
    if (mode !== "observe" && mode !== "control")
      return Promise.reject(new ComputerUseError(400, "授权模式不合法"));
    try {
      this.assertPolicy(taskId, mode);
      this.assertDesktopFree(taskId);
      if (this.driver.exclusiveDesktop)
        for (const older of this.pendingSelections)
          if (
            older.taskId === taskId &&
            (older.pid !== pid || older.windowId !== windowId || older.mode !== mode)
          )
            older.abort.abort();
    } catch (error) {
      return Promise.reject(error);
    }
    const abort = new AbortController();
    const combined = AbortSignal.any([abort.signal, ...(signal ? [signal] : [])]);
    const request = { taskId, pid, windowId, mode, abort, signal: combined };
    this.pendingSelections.add(request);
    const execute = async () => {
      const check = () => {
        if (combined.aborted) throw new ComputerUseError(403, "窗口选择已暂停或取消");
        this.assertPolicy(taskId, mode);
      };
      check();
      await this.authorizeTask(taskId);
      check();
      const eligible = () => {
        if (this.selecting) return false;
        const owner =
          this.session && this.current(this.session.taskId)?.state === "active" ? this.session : undefined;
        const next = [...this.pendingSelections].find(
          (candidate) => !candidate.signal.aborted && (!owner || candidate.taskId === owner.taskId)
        );
        return next === request;
      };
      while (!eligible()) {
        await new Promise<void>((resolve) => {
          let expiry: ReturnType<typeof setTimeout> | undefined;
          const wake = () => {
            clearTimeout(expiry);
            combined.removeEventListener("abort", wake);
            this.changed.delete(wake);
            resolve();
          };
          this.changed.add(wake);
          combined.addEventListener("abort", wake, { once: true });
          if (this.session?.source === "task" && this.session.state === "active")
            expiry = setTimeout(wake, Math.max(1, this.session.expiresAt - this.clock()));
          if (combined.aborted) wake();
        });
        check();
      }
      this.selecting = request;
      const owned =
        this.session?.taskId === taskId && this.session.state === "active" ? this.session : undefined;
      const target = await this.validateTarget(pid, windowId, mode, combined, owned);
      check();
      if (owned && this.session !== owned) throw new ComputerUseError(409, "控制会话已改变，请重新选择窗口");
      const current = this.session;
      if (
        current?.source === "global" &&
        current.taskId === taskId &&
        current.state === "active" &&
        current.mode === mode &&
        current.target.pid === pid &&
        current.target.windowId === windowId &&
        current.target.bundleId === target.bundleId
      ) {
        current.target = target;
        if (mode === "control" && target.minimized) {
          current.restoreId ??= randomUUID();
          current.observation = undefined;
        } else current.restoreId = undefined;
        return this.current(taskId);
      }
      if (current) this.endSession(current, "ended");
      this.session = {
        source: "global",
        restoreId: mode === "control" && target.minimized ? randomUUID() : undefined,
        sessionId: randomUUID(),
        taskId,
        target,
        mode,
        state: "active",
        expiresAt: this.automaticWindowAccess ? Infinity : this.clock() + 5 * 60_000,
        abort: new AbortController(),
        activity: []
      };
      return this.bindSelected(this.session, combined);
    };
    return execute().finally(() => {
      if (this.selecting === request) this.selecting = undefined;
      this.pendingSelections.delete(request);
      this.notify();
    });
  }
  release(taskId: string, sessionId: string) {
    if (!this.session || this.session.taskId !== taskId || this.session.sessionId !== sessionId)
      throw new ComputerUseError(403, "Computer Use 会话未授权");
    this.taskVersions.set(taskId, (this.taskVersions.get(taskId) ?? 0) + 1);
    this.invalidateSelections(taskId);
    this.endSession(this.session, "ended");
    return this.current(taskId);
  }
  private assertDesktopFree(taskId: string) {
    if (!this.driver.exclusiveDesktop) return;
    const owner = this.session;
    if (
      (owner && owner.taskId !== taskId && this.current(owner.taskId)?.state === "active") ||
      [...this.pendingSelections].some((item) => !item.signal.aborted && item.taskId !== taskId) ||
      (this.pendingAuthorization && this.pendingAuthorization.taskId !== taskId)
    )
      throw new ComputerUseError(409, "另一任务正在使用桌面，请在它释放窗口后重新选择", "desktop_busy");
  }
  private async bindSelected(session: Session, signal?: AbortSignal) {
    if (this.driver.prepare) {
      const combined = signal ? AbortSignal.any([signal, session.abort.signal]) : session.abort.signal;
      try {
        await this.driver.prepare(session.target, session.sessionId, session.mode, combined);
        combined.throwIfAborted();
      } catch (error) {
        if (this.session === session) this.endSession(session, "ended");
        throw error;
      }
    }
    return this.current(session.taskId);
  }
  finishTask(taskId: string) {
    this.taskVersions.set(taskId, (this.taskVersions.get(taskId) ?? 0) + 1);
    this.invalidateSelections(taskId);
    if (this.session?.taskId === taskId && this.session.source === "global")
      this.endSession(this.session, "ended");
  }
  /** Explicit human resume clears the takeover gate; old IDs are always discarded. */
  async resume() {
    this.pauseReason = undefined;
    this.intentVersion++;
    this.invalidateSelections();
    this.paused = false;
    this.cancelledTasks.clear();
    const session = this.session;
    if (!session || session.state !== "paused") return this.access();
    if (this.driver.reselectAfterPause) {
      this.endSession(session, "ended");
      return this.access();
    }
    if (session.source === "global") {
      this.endSession(session, "ended");
      await this.select(session.taskId, session.target.pid, session.target.windowId, session.mode);
    } else {
      await this.authorize(session.taskId, session.target.pid, session.target.windowId, session.mode);
    }
    return this.access();
  }
  current(taskId: string) {
    const session = this.session;
    if (!session || session.taskId !== taskId) return null;
    if (session.expiresAt <= this.clock() && session.state !== "ended") {
      if (
        session.source === "global" &&
        this.policy.enabled &&
        !this.paused &&
        !this.cancelledTasks.has(taskId)
      ) {
        session.expiresAt = this.clock() + 5 * 60_000;
        session.observation = undefined;
      } else this.endSession(session, "ended");
    }
    return {
      source: session.source,
      sessionId: session.sessionId,
      ...(session.restoreId && session.state === "active" ? { restoreId: session.restoreId } : {}),
      taskId: session.taskId,
      target: session.target,
      mode: session.mode,
      ...(this.driver.actionTypes
        ? {
            actionTypes:
              session.mode !== "control" || session.state !== "active"
                ? []
                : this.driver.actionTypes.filter((type) =>
                    session.restoreId ? type === "restore" : type !== "restore"
                  )
          }
        : {}),
      state: session.state,
      expiresAt: Number.isFinite(session.expiresAt) ? session.expiresAt : null,
      activity: [...session.activity],
      previewCapturedAt: session.state === "active" ? session.preview?.capturedAt : undefined
    };
  }
  async authorize(
    taskId: string,
    pid: number,
    windowId: number,
    mode: "observe" | "control",
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted();
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- mode 由 HTTP/IPC 请求传入，声明为联合类型但运行期可能是任意字符串
    if (mode !== "observe" && mode !== "control") throw new ComputerUseError(400, "授权模式不合法");
    if (this.driver.exclusiveDesktop) {
      this.assertDesktopFree(taskId);
      if (this.paused) throw new ComputerUseError(403, "窗口访问已暂停，请先恢复");
      // The Windows host uses the same application gate for both selection entry points.
      return this.select(taskId, pid, windowId, mode, signal);
    }
    this.invalidateSelections();
    const version = ++this.intentVersion;
    const pending = { taskId };
    this.pendingAuthorization = pending;
    let status: ComputerStatus;
    try {
      await this.authorizeTask(taskId);
      signal?.throwIfAborted();
      status = await this.driver.status(signal, true);
      signal?.throwIfAborted();
    } finally {
      if (this.pendingAuthorization === pending) this.pendingAuthorization = undefined;
    }
    if (version !== this.intentVersion) throw new ComputerUseError(403, "授权请求已取消，请重新开启会话");
    if (!status.available || !status.screenRecording || (mode === "control" && !status.accessibility))
      throw new ComputerUseError(403, status.reason || "请先在系统设置中开启屏幕录制及辅助功能权限");
    const target = status.windows.find((window) => window.pid === pid && window.windowId === windowId);
    if (mode === "control" && status.controlAvailable === false)
      throw new ComputerUseError(403, status.reason || "当前没有可操作的前台桌面，请解锁屏幕后重试");
    if (!target) throw new ComputerUseError(409, "目标窗口已关闭或不可见，请重新选择");
    this.paused = false;
    this.cancelledTasks.delete(taskId);
    if (this.session) this.endSession(this.session, "ended");
    this.session = {
      source: "task",
      restoreId: mode === "control" && target.minimized ? randomUUID() : undefined,
      sessionId: randomUUID(),
      taskId,
      target,
      mode,
      state: "active",
      expiresAt: this.clock() + 5 * 60_000,
      abort: new AbortController(),
      activity: []
    };
    return this.current(taskId);
  }
  stop(taskId: string, state: "paused" | "ended" = "paused") {
    this.taskVersions.set(taskId, (this.taskVersions.get(taskId) ?? 0) + 1);
    if (this.pendingAuthorization?.taskId === taskId || this.session?.taskId === taskId) this.intentVersion++;
    this.invalidateSelections(taskId);
    if (!this.automaticWindowAccess) this.cancelledTasks.add(taskId);
    const session = this.session;
    if (session?.taskId === taskId) this.endSession(session, this.automaticWindowAccess ? "ended" : state);
    return this.current(taskId);
  }
  takeOver(reason = "user_pause") {
    this.driver.reset?.();
    this.pauseReason = reason;
    this.intentVersion++;
    this.paused = true;
    this.invalidateSelections();
    return this.session ? this.stop(this.session.taskId, "paused") : null;
  }
  /** Renderer lifecycle cleanup invalidates credentials without changing human access intent. */
  releaseSessions() {
    this.driver.reset?.();
    this.intentVersion++;
    this.invalidateSelections();
    if (this.session) this.endSession(this.session, "ended");
  }
  close() {
    this.paused = true;
    this.releaseSessions();
  }
  private enqueue<T>(
    taskId: string,
    sessionId: string,
    operation: string,
    work: (session: Session, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    timeoutMs = 15_000
  ): Promise<T> {
    const result = this.tail
      // eslint-disable-next-line no-restricted-syntax -- 上一个操作已把自身的失败返回给它的调用方，这里只需让队列继续执行下一次操作
      .catch(() => {})
      .then(async () => {
        this.current(taskId);
        const session = this.session;
        const now = this.clock();
        if (
          !session ||
          session.taskId !== taskId ||
          session.sessionId !== sessionId ||
          session.state !== "active" ||
          session.expiresAt <= now
        )
          throw new ComputerUseError(
            403,
            this.automaticWindowAccess
              ? "窗口会话已释放或被替换，请重新发现并选择目标窗口"
              : "Computer Use 会话未授权、已暂停或已过期",
            "session_unavailable"
          );
        const combined = AbortSignal.any([
          session.abort.signal,
          AbortSignal.timeout(
            session.source === "global" ? timeoutMs : Math.min(timeoutMs, session.expiresAt - now)
          ),
          ...(signal ? [signal] : [])
        ]);
        combined.throwIfAborted();
        try {
          if (session.source === "global") {
            this.assertPolicy(taskId, session.mode);
            const target = await this.validateTarget(
              session.target.pid,
              session.target.windowId,
              session.mode,
              combined,
              session
            );
            if (target.bundleId !== session.target.bundleId) {
              this.endSession(session, "ended");
              throw new ComputerUseError(409, "目标窗口身份已改变，请重新选择");
            }
            combined.throwIfAborted();
          }
          await this.driver.prepare?.(session.target, session.sessionId, session.mode, combined);
          combined.throwIfAborted();
          const value = await work(session, combined);
          if (
            combined.aborted &&
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- work 的泛型返回值 T 没有约束，运行期可能为 null，而 typeof null === "object" 会让后面的 in 抛 TypeError
            value &&
            typeof value === "object" &&
            "dispatchStatus" in value &&
            value.dispatchStatus === "sent"
          ) {
            abortAfterDispatch(combined);
          }
          combined.throwIfAborted();
          if (operation === "observe" || operation === "preview")
            this.record(session, operation, "completed");
          return value;
        } catch (error) {
          if (
            error instanceof ComputerUseError &&
            error.errorCode === "window_minimized" &&
            session.mode === "control" &&
            !combined.aborted &&
            operation === "observe"
          )
            session.restoreId ??= randomUUID();
          this.record(session, operation, "failed");
          throw error;
        }
      });
    this.tail = result;
    return result;
  }
  private record(session: Session, operation: string, outcome: string) {
    session.activity.push({ at: new Date(this.clock()).toISOString(), operation, outcome });
    session.activity = session.activity.slice(-30);
  }
  /** Read the last captured image without consuming or replacing the agent's observation. */
  preview(taskId: string) {
    const current = this.current(taskId);
    if (current?.state !== "active" || !this.session?.preview) return null;
    const { frame: _frame, accessibility, ...preview } = this.session.preview;
    return {
      ...preview,
      accessibility: accessibilityObservation(accessibility),
      target: current.target,
      sessionId: current.sessionId,
      mimeType: "image/png" as const
    };
  }
  private async captureFrame(session: Session, signal: AbortSignal, preview = false) {
    const frame = await this.driver.observe(session.target, signal, preview);
    if (
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 原生屏幕驱动可能返回空帧，声明类型比运行期窄
      !frame ||
      !Number.isInteger(frame.width) ||
      !Number.isInteger(frame.height) ||
      frame.width < 1 ||
      frame.height < 1 ||
      frame.width > 2048 ||
      frame.height > 2048 ||
      typeof frame.image !== "string" ||
      frame.image.length > 12 * 1024 * 1024 ||
      !Buffer.from(frame.image, "base64")
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      throw new ComputerUseError(502, "屏幕驱动返回了无效图像");
    if (
      (frame.supportedKeys !== undefined &&
        (!Array.isArray(frame.supportedKeys) ||
          frame.supportedKeys.some((key) => !COMPUTER_KEYS.includes(key)))) ||
      (frame.textInput !== undefined && typeof frame.textInput !== "boolean")
    )
      throw new ComputerUseError(502, "窗口驱动返回了无效输入能力");
    if (frame.accessibility !== undefined) {
      try {
        frame.accessibility = driverAccessibility(frame.accessibility);
      } catch {
        throw new ComputerUseError(502, "屏幕驱动返回了无效辅助功能树");
      }
    }
    signal.throwIfAborted();
    const capturedAt = new Date(this.clock()).toISOString();
    const captured = { ...frame, capturedAt };
    session.preview = captured;
    return captured;
  }
  private async capture(session: Session, signal: AbortSignal) {
    // A failed replacement observation must not leave an older action credential usable.
    session.observation = undefined;
    const captured = await this.captureFrame(session, signal);
    session.restoreId = undefined;
    session.observation = { ...captured, observationId: randomUUID(), at: this.clock() };
    const { at: _at, frame: _frame, accessibility, ...observation } = session.observation;
    return {
      ...observation,
      ...(this.driver.actionTypes
        ? {
            actionTypes:
              session.mode === "observe"
                ? []
                : this.driver.actionTypes.filter((type) => {
                    if (type === "restore") return false;
                    if (type === "press" || type === "set_value")
                      return accessibility?.elements.some((el) => el.actions.includes(type));
                    if (type === "click") return captured.coordinateClick === true;
                    if (type === "type") return captured.textInput !== false;
                    if (type === "key")
                      return captured.supportedKeys === undefined || captured.supportedKeys.length > 0;
                    return true;
                  })
          }
        : {}),
      accessibility: accessibilityObservation(accessibility, observation.observationId),
      target: session.target,
      mimeType: "image/png" as const
    };
  }
  /** A human preview shares the desktop queue without changing the agent's action credential. */
  refreshPreview(taskId: string, sessionId: string, signal?: AbortSignal) {
    return this.enqueue(
      taskId,
      sessionId,
      "preview",
      async (session, combined) => {
        const { frame: _frame, accessibility, ...preview } = await this.captureFrame(session, combined, true);
        return {
          ...preview,
          accessibility: accessibilityObservation(accessibility),
          target: session.target,
          sessionId,
          mimeType: "image/png" as const
        };
      },
      signal
    );
  }
  observe(taskId: string, sessionId: string, signal?: AbortSignal) {
    return this.enqueue(
      taskId,
      sessionId,
      "observe",
      async (session, combined) => {
        return this.capture(session, combined);
      },
      signal
    );
  }
  wait(taskId: string, sessionId: string, input: unknown, timeoutMs = 5_000, signal?: AbortSignal) {
    let condition;
    try {
      condition = computerWaitCondition(input);
    } catch (error) {
      throw new ComputerUseError(400, error instanceof Error ? error.message : "等待条件不合法");
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
      throw new ComputerUseError(400, "timeoutMs 必须是 1 至 30000 的整数");
    return this.enqueue(
      taskId,
      sessionId,
      "wait",
      async (session, combined) => {
        const started = performance.now();
        const deadline = AbortSignal.timeout(timeoutMs);
        const polling = AbortSignal.any([combined, deadline]);
        // Replace old credentials before waiting, including on cancellation or capture failure.
        session.observation = undefined;
        let observation: Awaited<ReturnType<ComputerUse["capture"]>> | undefined;
        const timedOut = () => {
          if (!observation)
            throw new ComputerUseError(408, "等待期限内未取得窗口观察", "wait_capture_timeout");
          this.record(session, "wait", "timeout");
          return {
            status: "timeout" as const,
            waitedMs: Math.round(performance.now() - started),
            observation
          };
        };
        for (;;) {
          combined.throwIfAborted();
          const previous = session.observation;
          try {
            observation = await this.capture(session, polling);
          } catch (error) {
            combined.throwIfAborted();
            if (!deadline.aborted) throw error;
            session.observation = previous;
            return timedOut();
          }
          if (waitConditionMet(session.observation!, condition)) {
            this.record(session, "wait", "condition_met");
            return {
              status: "condition_met" as const,
              waitedMs: Math.round(performance.now() - started),
              observation
            };
          }
          const remaining = timeoutMs - (performance.now() - started);
          if (remaining <= 0) return timedOut();
          await delay(Math.min(250, remaining), undefined, { signal: combined });
          if (deadline.aborted) return timedOut();
        }
      },
      signal,
      timeoutMs + 15_000
    );
  }
  act(
    taskId: string,
    sessionId: string,
    observationId: string | undefined,
    input: unknown,
    signal?: AbortSignal,
    observeAfter = false
  ) {
    const action = computerAction(input);
    return this.enqueue(
      taskId,
      sessionId,
      action.type,
      async (session, combined) => {
        if (session.mode !== "control") throw new ComputerUseError(403, "当前会话只允许观察");
        if (this.driver.actionTypes && !this.driver.actionTypes.includes(action.type))
          throw new ComputerUseError(
            409,
            "此驱动不支持该动作，请选择可用动作或交给用户",
            "unsupported_action"
          );
        if (action.type === "restore") {
          if (!this.driver.restore)
            throw new ComputerUseError(409, "此驱动不支持显式还原", "unsupported_action");
          if (observationId !== undefined || !session.restoreId || action.restoreId !== session.restoreId)
            throw new ComputerUseError(
              409,
              "还原凭据已过期，请重新检查窗口状态",
              "stale_restore",
              "not_sent",
              true
            );
          session.restoreId = undefined;
          session.observation = undefined;
          session.preview = undefined;
          try {
            await this.driver.restore(session.target, combined);
          } catch (error) {
            if (error instanceof ComputerUseError) throw error;
            throw new ComputerUseError(502, "还原投递状态未知", "driver_failed", "unknown", true);
          }
          this.record(session, "restore", "dispatched");
          return {
            completed: true,
            dispatched: true,
            dispatchStatus: "sent" as const,
            effectVerified: false,
            requiresObservation: true
          };
        }
        const observed = session.observation;
        if (!observed || observed.observationId !== observationId || this.clock() - observed.at > 30_000)
          throw new ComputerUseError(
            409,
            "观察结果已过期，请重新观察窗口后再操作",
            "stale_observation",
            "not_sent",
            true
          );
        if (
          (action.type === "click" && observed.coordinateClick === false) ||
          (action.type === "type" && observed.textInput === false)
        )
          throw new ComputerUseError(
            409,
            "当前窗口观察不支持此动作，请检查 actionTypes",
            "unsupported_action"
          );
        if (
          action.type === "key" &&
          observed.supportedKeys !== undefined &&
          (action.keys.length !== 1 || !observed.supportedKeys.includes(action.keys[0]))
        )
          throw new ComputerUseError(409, "请使用当前观察 supportedKeys 中的单个按键", "unsupported_key");
        if (action.type === "click" && (action.x >= observed.width || action.y >= observed.height))
          throw new ComputerUseError(400, "点击坐标超出观察图像");
        let nativeAction = action;
        if (action.type === "press" || action.type === "set_value") {
          const prefix = `${observationId}:`;
          const element =
            action.elementId.startsWith(prefix) &&
            observed.accessibility?.elements.find(
              (value) => `${prefix}${value.elementId}` === action.elementId
            );
          if (!element)
            throw new ComputerUseError(
              409,
              "控件 ID 不属于最近观察，请重新观察",
              "stale_element",
              "not_sent",
              true
            );
          if (!element.enabled || !element.actions.includes(action.type))
            throw new ComputerUseError(
              409,
              "控件未启用或不支持此辅助功能动作",
              "element_unavailable",
              "not_sent",
              true
            );
          nativeAction = { ...action, elementId: element.elementId };
        }
        // Every input consumes its observation, even when delivery fails: retrying
        // an uncertain click or keystroke must never duplicate a physical effect.
        session.observation = undefined;
        let receipt;
        try {
          receipt = await this.driver.act(session.target, nativeAction, observed, combined);
        } catch (error) {
          if (error instanceof ComputerUseError) throw error;
          if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
            Object.assign(error, {
              errorCode: error.name === "AbortError" ? "cancelled" : "driver_timeout",
              dispatchStatus: "unknown",
              requiresObservation: true
            });
            throw error;
          }
          throw new ComputerUseError(
            502,
            error instanceof Error ? error.message : "输入投递状态未知",
            "driver_failed",
            "unknown",
            true
          );
        }
        this.record(session, action.type, "dispatched");
        if (combined.aborted) abortAfterDispatch(combined);
        // completed is retained for existing HTTP consumers; it only acknowledges dispatch.
        const result = {
          completed: true,
          dispatched: true,
          dispatchStatus: "sent" as const,
          effectVerified: receipt?.effectVerified === true
        };
        if (!observeAfter) return { ...result, requiresObservation: true };
        try {
          // Let the target's event loop and compositor present the dispatched input.
          // This is bounded settling time, not evidence of semantic completion.
          await delay(100, undefined, { signal: combined });
          const observation = await this.capture(session, combined);
          this.record(session, "observe", "completed");
          return { ...result, requiresObservation: false, observation };
        } catch (error) {
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 上面的 throw 分支让 TS 把 combined.aborted 收窄为 false，但 delay 等待期间中止时 catch 仍会带着已中止的 signal 到达这里
          if (combined.aborted) abortAfterDispatch(combined);
          this.record(session, "observe", "failed");
          // The action was already sent. A capture failure must not invite a retry of it.
          return {
            ...result,
            requiresObservation: true,
            observationErrorCode: error instanceof ComputerUseError ? error.errorCode : "observation_failed",
            observationError: error instanceof Error ? error.message : "操作后观察失败"
          };
        }
      },
      signal
    );
  }
}
