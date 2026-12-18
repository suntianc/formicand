import { randomUUID } from "node:crypto";
import { ComputerUseError, COMPUTER_KEYS } from "./computer-action.js";
import {
  accessibilityObservation,
  assignElementRefs,
  driverAccessibility,
  DEFAULT_AX_ELEMENTS,
  type AXPageAnchor
} from "./accessibility.js";
import type { ComputerDriver, ComputerFrame, ComputerWindow, RenderSampling } from "./computer-driver.js";
type CapturedFrame = ComputerFrame & {
  capturedAt: string;
  renderStability: "verified" | "unverified";
  renderEvidence?: "pixels_settled";
};
export interface ComputerSession {
  sessionId: string;
  taskId: string;
  target: ComputerWindow;
  mode: "observe" | "control";
  state: "active" | "ended";
  abort: AbortController;
  restoreId?: string;
  projecting?: Promise<{ shared: boolean }>;
  observation?: CapturedFrame & {
    observationId: string;
    at: number;
    limit: number;
    start?: AXPageAnchor;
  };
  preview?: CapturedFrame;
  /** Native identity -> public element ID, kept for the life of the window session. */
  refs?: Map<string, string>;
  activity: Array<{ at: string; operation: string; outcome: string }>;
}

export class ComputerObservations {
  constructor(
    private readonly driver: ComputerDriver,
    private readonly clock: () => number
  ) {}
  async captureFrame(
    session: ComputerSession,
    signal: AbortSignal,
    maxElements = DEFAULT_AX_ELEMENTS,
    start?: AXPageAnchor,
    sampling?: RenderSampling,
    preview = false
  ) {
    const frame =
      preview && this.driver.preview
        ? await this.driver.preview(session.target, signal)
        : await this.driver.observe(session.target, signal, maxElements, start, sampling);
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
        frame.accessibility = driverAccessibility(frame.accessibility, maxElements);
      } catch {
        throw new ComputerUseError(502, "屏幕驱动返回了无效辅助功能树");
      }
      assignElementRefs(frame.accessibility, (session.refs ??= new Map()));
    }
    const tree = frame.accessibility;
    if (
      start &&
      tree?.next &&
      !tree.elements.length &&
      tree.next.path.length === start.path.length &&
      tree.next.path.every((n, i) => n === start.path[i])
    )
      throw new ComputerUseError(
        409,
        "本段在扫描期限内未读到控件，可重试同一续读位置",
        "scan_stalled",
        "not_sent"
      );
    signal.throwIfAborted();
    const capturedAt = new Date(this.clock()).toISOString();
    const { windowTitle, documentId: _legacyDocumentId, ...content } = frame;
    if (typeof windowTitle === "string") session.target = { ...session.target, title: windowTitle };
    const verified =
      sampling &&
      frame.pixelDigest &&
      frame.previousImageHash === frame.pixelDigest &&
      (frame.pageLoadState === undefined || frame.pageLoadState === "content_present");
    const captured: CapturedFrame = {
      ...content,
      capturedAt,
      renderStability: verified ? "verified" : "unverified",
      ...(verified ? { renderEvidence: "pixels_settled" as const } : {})
    };
    session.preview = captured;
    return captured;
  }
  async capture(
    session: ComputerSession,
    signal: AbortSignal,
    maxElements = DEFAULT_AX_ELEMENTS,
    start?: AXPageAnchor,
    sampling?: RenderSampling
  ) {
    // A failed replacement observation must not leave an older action credential usable.
    session.observation = undefined;
    const captured = await this.captureFrame(session, signal, maxElements, start, sampling);
    session.restoreId = undefined;
    session.observation = {
      ...captured,
      start,
      limit: maxElements,
      observationId: randomUUID(),
      at: this.clock()
    };
    const {
      at: _at,
      start: _start,
      limit: _limit,
      frame: _frame,
      pixelDigest: _pixelDigest,
      previousImageHash: _previousImageHash,
      accessibility,
      ...observation
    } = session.observation;
    // Preserve the private frame used for identity checks. The public view
    // advertises only enabled actions usable with this session and driver.
    const tree = accessibilityObservation(accessibility);
    const types = session.mode === "observe" ? [] : this.driver.actionTypes;
    if (tree)
      for (const el of tree.elements) {
        el.actions = el.enabled ? el.actions.filter((type) => !types || types.includes(type)) : [];
      }
    const actionTypes = types?.filter((type) => {
      if (type === "restore") return false;
      if (type === "press" || type === "set_value" || type === "confirm")
        return tree?.elements.some((el) => el.actions.includes(type));
      if (["click", "double_click", "drag", "scroll"].includes(type))
        return captured.coordinateClick !== false;
      if (type === "type") return captured.textInput !== false;
      if (type === "key") return captured.supportedKeys === undefined || captured.supportedKeys.length > 0;
      return true;
    });
    return {
      ...observation,
      ...(accessibility?.next ? { nextCursor: observation.observationId } : {}),
      ...(actionTypes && { actionTypes }),
      accessibility: tree,
      target: session.target,
      mimeType: "image/png" as const
    };
  }
}
