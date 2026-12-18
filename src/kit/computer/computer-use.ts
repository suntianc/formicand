import type { ComputerWindow, ComputerDriver, ComputerStatus } from "./computer-driver.js";
import { ComputerObservations, type ComputerSession as Session } from "./computer-observation.js";
import { checkBudget, InputReceipts, type ActionOptions } from "./computer-after.js";
import { waitForObservation } from "./computer-wait.js";
import { dispatchComputerAction, abortAfterDispatch } from "./computer-dispatch.js";
import { ComputerSharing, includesWindow } from "./computer-sharing.js";
import { randomUUID } from "node:crypto";
import { blockedApplicationReason, blockedWindowReason } from "./window-blocklist.js";
import { computerAction, ComputerUseError } from "./computer-action.js";
import {
  accessibilityObservation,
  computerWaitCondition,
  DEFAULT_AX_ELEMENTS,
  MAX_AX_ELEMENTS
} from "./accessibility.js";

export { computerAction, ComputerUseError, COMPUTER_KEYS } from "./computer-action.js";

export type {
  ComputerWindow,
  ComputerStatus,
  RenderSampling,
  ComputerFrame,
  OpenedApplication,
  ComputerDriver
} from "./computer-driver.js";
export interface ComputerRequestEpoch {
  host: number;
  task: number;
}
interface SelectionRequest {
  taskId: string;
  pid?: number;
  windowId?: number;
  mode: "observe" | "control";
  abort: AbortController;
  signal: AbortSignal;
  authorized: boolean;
  checkingTarget: boolean;
  superseded: boolean;
  enumeration?: AbortController;
  snapshot?: ComputerStatus;
}

const disconnectedReason = "请连接执行主机的 Formicand 桌面版";

function blockedError(application: string, reason: string, dispatchStatus: "sent" | "not_sent" = "not_sent") {
  return new ComputerUseError(
    403,
    `${application} 是${reason}，Agent 不能观察或操作它。` +
      (reason === "本机终端" ? "运行命令请用 Agent 自己的命令工具；" : "") +
      "需要在这里操作时请交给用户。",
    "window_blocked",
    dispatchStatus,
    false
  );
}
/** One desktop owner. A connected desktop host enables access; Tasks select windows within it. */
export class ComputerUse {
  private session?: Session;
  private tail: Promise<unknown> = Promise.resolve();
  private intentVersion = 0;
  private connected = false;
  private taskVersions = new Map<string, number>();
  private pendingSelections = new Set<SelectionRequest>();
  private selecting?: SelectionRequest;
  private changed = new Set<() => void>();
  private readonly sharing: ComputerSharing;
  private readonly observations: ComputerObservations;
  private readonly inputs = new InputReceipts();
  constructor(
    private readonly driver: ComputerDriver,
    private readonly clock = Date.now,
    private readonly authorizeTask: (taskId: string) => Promise<unknown> = async () => {}
  ) {
    this.observations = new ComputerObservations(driver, clock);
    this.sharing = new ComputerSharing((target) => {
      const session = this.session;
      if (session?.state === "active" && includesWindow(target, session.target))
        this.finishTask(session.taskId);
    });
    driver.onTargetClosed?.((id) => {
      if (this.session?.sessionId === id && this.session.state === "active")
        this.endSession(this.session, new ComputerUseError(409, "目标窗口已关闭", "target_closed"));
    });
    driver.onInterruption?.(() => this.releaseSessions());
  }
  /** Every status leaving this class omits off-limits windows; only target checks see them. */
  async status(signal?: AbortSignal, includeWindows = false): Promise<ComputerStatus> {
    const status = await this.desktopStatus(signal, includeWindows);
    // Off-limits windows are left out, with a short note so the Agent can tell the user why.
    const blocked = new Map<string, string>();
    const windows = status.windows.filter((window) => {
      const reason = blockedWindowReason(window);
      if (reason) blocked.set(window.application, reason);
      return !reason;
    });
    return blocked.size
      ? {
          ...status,
          windows,
          blockedApplications: [...blocked].map(([application, reason]) => ({ application, reason }))
        }
      : status;
  }
  /** Without a desktop host a driver whose status starts a helper is left alone, so no idle helper starts. */
  private async desktopStatus(signal?: AbortSignal, includeWindows = false): Promise<ComputerStatus> {
    if (!this.connected && this.driver.statusStartsHelper)
      return {
        available: false,
        screenRecording: false,
        accessibility: false,
        windows: [],
        reason: disconnectedReason
      };
    const status = await this.driver.status(signal, includeWindows);
    return this.driver.supportsProjections
      ? {
          ...status,
          sharedTargetCount: this.sharing.count,
          windows: this.connected ? status.windows : []
        }
      : status;
  }
  pickShare() {
    this.assertConnected();
    if (!this.driver.supportsProjections || !this.driver.projectWindow)
      throw new ComputerUseError(503, "执行主机不支持系统共享选择器");
    return this.sharing.open(this.driver.projectWindow.bind(this.driver));
  }
  private async project(session: Session, signal: AbortSignal) {
    if (!this.driver.supportsProjections || !this.driver.projectWindow) return;
    signal.throwIfAborted();
    // Selection and an in-flight observation of the same session share one window stream.
    const opening = (session.projecting ??= this.sharing
      .open(this.driver.projectWindow.bind(this.driver), session.target, session.abort.signal)
      .finally(() => {
        session.projecting = undefined;
      }));
    const result = await new Promise<{ shared: boolean }>((resolve, reject) => {
      const aborted = () => reject(signal.reason);
      signal.addEventListener("abort", aborted, { once: true });
      opening.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
    });
    signal.throwIfAborted();
    session.abort.signal.throwIfAborted();
    if (!result.shared) throw new ComputerUseError(409, "目标投影已关闭，请重新选择窗口");
  }
  requestEpoch(taskId: string): ComputerRequestEpoch {
    return { host: this.intentVersion, task: this.taskVersions.get(taskId) ?? 0 };
  }
  assertRequestEpoch(taskId: string, epoch: ComputerRequestEpoch) {
    const current = this.requestEpoch(taskId);
    if (epoch.host !== current.host || epoch.task !== current.task)
      throw new ComputerUseError(403, "窗口请求已取消，请重新读取当前状态");
  }
  /** Read-only state never grants access or exposes another Task's image. */
  access(taskId?: string) {
    return {
      connected: this.connected,
      ...(taskId !== undefined && { actionProtocol: 1, inputReceipts: this.inputs.recent(taskId) }),
      supportsOpenApp: Boolean(this.driver.openApp),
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
  /** Windows are reachable while a desktop host keeps its connection open. Called only by that route. */
  connect(connected: boolean) {
    if (!connected) this.releaseSessions();
    this.connected = connected;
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
  private endSession(session: Session, reason?: ComputerUseError) {
    session.state = "ended";
    session.restoreId = undefined;
    this.driver.unbind?.();
    session.abort.abort(reason);
    session.observation = undefined;
    session.preview = undefined;
    this.notify();
  }
  private assertConnected() {
    if (!this.connected) throw new ComputerUseError(403, disconnectedReason);
  }
  async discover(taskId: string, signal?: AbortSignal) {
    this.assertConnected();
    const version = this.intentVersion;
    const status = await this.status(signal, true);
    signal?.throwIfAborted();
    this.assertConnected();
    if (version !== this.intentVersion) throw new ComputerUseError(403, "窗口发现已取消");
    return status;
  }
  /** Only overlapping Windows selections share a list, up to the first request that could bind. */
  private async selectionStatus(request: SelectionRequest) {
    if (request.snapshot) return request.snapshot;
    const enumeration = new AbortController();
    request.enumeration = enumeration;
    const signal = AbortSignal.any([request.signal, enumeration.signal]);
    let status: ComputerStatus;
    try {
      status = await this.desktopStatus(signal, true);
      signal.throwIfAborted();
    } catch (error) {
      request.signal.throwIfAborted();
      if (!enumeration.signal.aborted) throw error;
      // A newer target abandoned this RPC. One fresh enumeration serves the waiting selections.
      status = await this.desktopStatus(request.signal, true);
    } finally {
      request.enumeration = undefined;
    }
    request.signal.throwIfAborted();
    if (request.superseded) {
      for (const next of this.pendingSelections) {
        if (next === request || next.taskId !== request.taskId || next.signal.aborted) continue;
        if (!next.checkingTarget) break;
        if (next.authorized) next.snapshot = status;
        if (!next.superseded) break;
      }
    }
    return status;
  }
  private async validateTarget(
    pid: number,
    windowId: number,
    mode: "observe" | "control",
    signal?: AbortSignal,
    owner?: Session,
    selection?: SelectionRequest
  ) {
    const status =
      selection && this.driver.exclusiveDesktop
        ? await this.selectionStatus(selection)
        : await this.desktopStatus(signal, true);
    signal?.throwIfAborted();
    if (!status.available || !status.screenRecording || (mode === "control" && !status.accessibility))
      throw new ComputerUseError(403, status.reason || "请先在系统设置中开启屏幕录制及辅助功能权限");
    if (
      mode === "control" &&
      (status.controlAvailable === false || status.secureInput === true || status.postEventAccess === false)
    )
      throw new ComputerUseError(403, status.reason || "当前没有可操作的前台桌面，请解锁屏幕后重试");
    const target = status.windows.find((window) => window.pid === pid && window.windowId === windowId);
    if (target) {
      const blocked = blockedWindowReason(target);
      if (blocked) throw blockedError(target.application, blocked);
    }
    if (selection) {
      selection.checkingTarget = false;
      if (selection.superseded) throw new ComputerUseError(403, "窗口请求已暂停或取消");
    }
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
        this.endSession(owner, error);
      }
      throw error;
    }
    return target;
  }
  /** FIFO acquisition holds the desktop across the complete observe/action workflow. */
  select(
    taskId: string,
    pid: number,
    windowId: number,
    mode: "observe" | "control",
    signal?: AbortSignal,
    expectedSessionId?: string
  ) {
    const expected = () =>
      expectedSessionId === undefined ||
      (this.session?.taskId === taskId &&
        this.session.sessionId === expectedSessionId &&
        this.session.state === "active");
    const changed = () => new ComputerUseError(409, "当前会话已改变，请重新发现窗口", "session_changed");
    if (
      !expected() ||
      (expectedSessionId && [...this.pendingSelections].some((item) => item.taskId === taskId))
    )
      return Promise.reject(changed());
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- mode 由 HTTP/IPC 请求传入，声明为联合类型但运行期可能是任意字符串
    if (mode !== "observe" && mode !== "control")
      return Promise.reject(new ComputerUseError(400, "授权模式不合法"));
    return this.withDesktopOwner(
      taskId,
      mode,
      signal,
      async (request, check) => {
        if (!expected()) throw changed();
        const combined = request.signal;
        const owned =
          this.session?.taskId === taskId && this.session.state === "active" ? this.session : undefined;
        const target = await this.validateTarget(pid, windowId, mode, combined, owned, request);
        check();
        if (!expected()) throw changed();
        if (owned && this.session !== owned)
          throw new ComputerUseError(409, "控制会话已改变，请重新选择窗口");
        const current = this.session;
        if (
          current?.taskId === taskId &&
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
          await this.project(current, combined);
          check();
          return this.current(taskId);
        }
        if (current) this.endSession(current);
        this.session = {
          restoreId: mode === "control" && target.minimized ? randomUUID() : undefined,
          sessionId: randomUUID(),
          taskId,
          target,
          mode,
          state: "active",
          abort: new AbortController(),
          activity: []
        };
        const session = this.session;
        try {
          const lifetime = AbortSignal.any([combined, session.abort.signal]);
          await this.driver.prepare?.(target, session.sessionId, mode, lifetime);
          lifetime.throwIfAborted();
          await this.project(session, lifetime);
          check();
          this.driver.startCursor?.(target, session.abort.signal);
        } catch (error) {
          if (this.session === session && session.state === "active") this.endSession(session);
          throw error;
        }
        return this.current(taskId);
      },
      { pid, windowId }
    );
  }
  openApp(taskId: string, app: unknown, activate: unknown = false, signal?: AbortSignal) {
    if (
      typeof app !== "string" ||
      !app.trim() ||
      app.length > 256 ||
      /^[.]{1,2}$/.test(app.trim()) ||
      /[/\\:\p{Cc}]/u.test(app) ||
      typeof activate !== "boolean"
    )
      throw new ComputerUseError(400, "需要已安装应用的名称或 bundle ID，以及布尔值 activate");
    const named = blockedApplicationReason(app);
    if (named) throw blockedError(app.trim(), named);
    return this.withDesktopOwner(taskId, "control", signal, async ({ signal: combined }) => {
      if (!this.driver.openApp) throw new ComputerUseError(503, "此主机不支持打开应用", "driver_unavailable");
      const opened = await this.driver.openApp(app.trim(), activate, combined);
      const blocked = blockedWindowReason(opened);
      if (blocked) throw blockedError(opened.application, blocked, opened.dispatchStatus);
      return opened;
    });
  }
  private withDesktopOwner<T>(
    taskId: string,
    mode: "observe" | "control",
    signal: AbortSignal | undefined,
    perform: (request: SelectionRequest, check: () => void) => Promise<T>,
    target?: Pick<ComputerWindow, "pid" | "windowId">
  ): Promise<T> {
    try {
      this.assertConnected();
      this.assertDesktopFree(taskId);
      if (this.driver.exclusiveDesktop)
        for (const older of this.pendingSelections)
          if (
            older.taskId === taskId &&
            (older.pid !== target?.pid || older.windowId !== target?.windowId || older.mode !== mode)
          ) {
            // Finish the read-only identity check so a forbidden window gets its specific refusal.
            if (older.checkingTarget) {
              older.superseded = true;
              older.enumeration?.abort();
            } else older.abort.abort();
          }
    } catch (error) {
      return Promise.reject(error);
    }
    const abort = new AbortController();
    const combined = AbortSignal.any([abort.signal, ...(signal ? [signal] : [])]);
    const request = {
      taskId,
      ...target,
      mode,
      abort,
      signal: combined,
      authorized: false,
      checkingTarget: !!target,
      superseded: false
    };
    this.pendingSelections.add(request);
    const execute = async () => {
      const check = () => {
        if (combined.aborted) throw new ComputerUseError(403, "窗口请求已暂停或取消");
        this.assertConnected();
      };
      check();
      await this.authorizeTask(taskId);
      check();
      request.authorized = true;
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
          const wake = () => {
            combined.removeEventListener("abort", wake);
            this.changed.delete(wake);
            resolve();
          };
          this.changed.add(wake);
          combined.addEventListener("abort", wake, { once: true });
          if (combined.aborted) wake();
        });
        check();
      }
      this.selecting = request;
      return perform(request, check);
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
    this.endSession(this.session);
    return this.current(taskId);
  }
  private assertDesktopFree(taskId: string) {
    if (!this.driver.exclusiveDesktop) return;
    const owner = this.session;
    if (
      (owner && owner.taskId !== taskId && this.current(owner.taskId)?.state === "active") ||
      [...this.pendingSelections].some((item) => !item.signal.aborted && item.taskId !== taskId)
    )
      throw new ComputerUseError(409, "另一任务正在使用桌面，请在它释放窗口后重新选择", "desktop_busy");
  }
  /** A Task that finished or stopped gives its window back. */
  finishTask(taskId: string) {
    this.taskVersions.set(taskId, (this.taskVersions.get(taskId) ?? 0) + 1);
    this.invalidateSelections(taskId);
    if (this.session?.taskId === taskId && this.session.state === "active") this.endSession(this.session);
    return this.current(taskId);
  }
  current(taskId: string) {
    const session = this.session;
    if (!session || session.taskId !== taskId) return null;
    return {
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
      activity: [...session.activity],
      previewCapturedAt: session.state === "active" ? session.preview?.capturedAt : undefined
    };
  }
  /** Renderer lifecycle cleanup ends every session; access itself follows the desktop connection. */
  releaseSessions() {
    this.sharing.stop();
    this.driver.stopProjections?.();
    this.driver.reset?.();
    this.intentVersion++;
    this.invalidateSelections();
    if (this.session) this.endSession(this.session);
  }
  private enqueue<T>(
    taskId: string,
    sessionId: string,
    operation: string,
    work: (session: Session, signal: AbortSignal, deadline: number) => Promise<T>,
    signal?: AbortSignal,
    timeoutMs = 15_000
  ): Promise<T> {
    const result = this.tail
      // eslint-disable-next-line no-restricted-syntax -- 上一个操作已把自身的失败返回给它的调用方，这里只需让队列继续执行下一次操作
      .catch(() => {})
      .then(async () => {
        const session = this.session;
        if (
          !session ||
          session.taskId !== taskId ||
          session.sessionId !== sessionId ||
          session.state !== "active"
        )
          throw new ComputerUseError(
            403,
            "窗口会话已释放或被替换，请重新发现并选择目标窗口",
            "session_unavailable"
          );
        const deadline = performance.now() + timeoutMs;
        const combined = AbortSignal.any([
          session.abort.signal,
          AbortSignal.timeout(timeoutMs),
          ...(signal ? [signal] : [])
        ]);
        combined.throwIfAborted();
        try {
          this.assertConnected();
          const target = await this.validateTarget(
            session.target.pid,
            session.target.windowId,
            session.mode,
            combined,
            session
          );
          if (target.bundleId !== session.target.bundleId) {
            this.endSession(session);
            throw new ComputerUseError(409, "目标窗口身份已改变，请重新选择");
          }
          combined.throwIfAborted();
          session.target = target;
          await this.project(session, combined);
          await this.driver.prepare?.(session.target, session.sessionId, session.mode, combined);
          combined.throwIfAborted();
          const value = await work(session, combined, deadline);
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
    const {
      frame: _frame,
      pixelDigest: _pixelDigest,
      previousImageHash: _previousImageHash,
      accessibility,
      ...preview
    } = this.session.preview;
    return {
      ...preview,
      accessibility: accessibilityObservation(accessibility),
      target: current.target,
      sessionId: current.sessionId,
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
        const {
          frame: _frame,
          pixelDigest: _pixelDigest,
          previousImageHash: _previousImageHash,
          accessibility,
          ...preview
        } = await this.observations.captureFrame(
          session,
          combined,
          DEFAULT_AX_ELEMENTS,
          undefined,
          undefined,
          true
        );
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
  observe(
    taskId: string,
    sessionId: string,
    signal?: AbortSignal,
    maxElements: unknown = DEFAULT_AX_ELEMENTS,
    cursor?: unknown
  ) {
    if (
      typeof maxElements !== "number" ||
      !Number.isInteger(maxElements) ||
      maxElements < 1 ||
      maxElements > MAX_AX_ELEMENTS
    )
      throw new ComputerUseError(400, `maxElements 必须是 1 到 ${MAX_AX_ELEMENTS} 的整数`);
    return this.enqueue(
      taskId,
      sessionId,
      "observe",
      async (session, combined) => {
        const prior = session.observation;
        if (
          cursor !== undefined &&
          (typeof cursor !== "string" || prior?.observationId !== cursor || !prior.accessibility?.next)
        )
          throw new ComputerUseError(
            409,
            "续读位置已失效，请从窗口重新观察",
            "stale_cursor",
            "not_sent",
            true
          );
        try {
          return await this.observations.capture(
            session,
            combined,
            maxElements,
            cursor === undefined ? undefined : prior?.accessibility?.next,
            cursor === undefined ? {} : undefined
          );
        } catch (error) {
          if (error instanceof ComputerUseError && error.errorCode === "scan_stalled" && !combined.aborted)
            session.observation = prior;
          throw error;
        }
      },
      signal
    );
  }
  wait(taskId: string, sessionId: string, input: unknown, timeoutMs = 5_000, signal?: AbortSignal) {
    let condition: ReturnType<typeof computerWaitCondition>;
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
      (session, signal) =>
        waitForObservation(session, signal, condition, timeoutMs, this.observations, (outcome) =>
          this.record(session, "wait", outcome)
        ),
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
    observeAfter = false,
    options?: ActionOptions
  ) {
    const action = computerAction(input);
    const after = options?.check;
    if (after?.kind === "field" && action.type !== "set_value")
      throw new ComputerUseError(400, "仅 set_value 支持字段核验");
    if (action.type === "restore" && after && after.kind !== "dispatch")
      throw new ComputerUseError(400, "还原窗口后需要另行观察");
    const receipt = options?.requestId
      ? this.inputs.begin(taskId, sessionId, action.type, options.requestId)
      : undefined;
    return this.enqueue(
      taskId,
      sessionId,
      action.type,
      (session, signal, operationDeadline) => {
        checkBudget(options?.deadline, after);
        return dispatchComputerAction(session, signal, {
          action,
          observationId,
          observeAfter: after ? after.kind !== "dispatch" : observeAfter,
          after,
          deadline: options?.deadline,
          operationDeadline,
          driver: this.driver,
          observations: this.observations,
          clock: this.clock,
          record: (operation, outcome) => {
            if (receipt && outcome === "dispatched") receipt.dispatchStatus = "sent";
            this.record(session, operation, outcome);
          }
        });
      },
      signal
    )
      .then((value) => (receipt ? { ...value, requestId: receipt.requestId } : value))
      .catch((error: unknown) => {
        if (receipt && receipt.dispatchStatus !== "sent" && error instanceof ComputerUseError)
          receipt.dispatchStatus = error.dispatchStatus;
        throw error;
      })
      .finally(() => {
        if (receipt) receipt.pending = false;
      });
  }
}
