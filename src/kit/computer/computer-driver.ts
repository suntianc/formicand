import { type ProjectWindow } from "./computer-sharing.js";
import type { GuiAction } from "./contracts.js";
import { type AXPageAnchor, type DriverAccessibility } from "./accessibility.js";
export interface ComputerWindow {
  minimized?: boolean;
  pid: number;
  windowId: number;
  bundleId: string;
  application: string;
  title: string;
}
export interface ComputerStatus {
  sharingPickerAvailable?: boolean;
  sharedTargetCount?: number;
  /** Running applications discovery leaves out because the Agent may never use them. */
  blockedApplications?: { application: string; reason: string }[];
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
export interface RenderSampling {
  beforeAction?: string;
  timeoutMs?: number;
}
export interface ComputerFrame {
  coordinateClick?: boolean;
  supportedKeys?: string[];
  textInput?: boolean;
  nativeMenu?: "target" | "other";
  width: number;
  height: number;
  image: string;
  /** Native wall-clock time when the screenshot API returned its image. */
  screenshotReceivedAt?: string;
  /** Native wall-clock time when the accessibility scan finished, if available. */
  accessibilityReadAt?: string;
  /** Internal comparison of displayed pixels; never used as an action credential. */
  pixelDigest?: string;
  /** Hash of the preceding sample when the native driver captured a pair. */
  previousImageHash?: string;
  /** Private field returned by earlier native helpers. */
  documentId?: string;
  pageLoadState?: "content_present" | "loading" | "empty" | "unknown";
  windowTitle?: string;
  frame: { x: number; y: number; width: number; height: number };
  accessibilityText?: string;
  accessibility?: DriverAccessibility;
}
export interface OpenedApplication {
  pid: number;
  application: string;
  bundleId: string;
  alreadyRunning: boolean;
  windows: ComputerWindow[];
  dispatchStatus: "sent" | "not_sent";
}
export interface ComputerDriver {
  openApp?(app: string, activate: boolean, signal: AbortSignal): Promise<OpenedApplication>;
  startCursor?(target: ComputerWindow, lifetime: AbortSignal): void;
  supportsProjections?: boolean;
  projectWindow?: ProjectWindow;
  stopProjections?(): void;
  exclusiveDesktop?: boolean;
  /** Answering status starts a helper process that keeps running until the driver is reset. */
  statusStartsHelper?: boolean;
  actionTypes?: readonly GuiAction["type"][];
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
  requestPermissions?(permission: "screenRecording" | "accessibility"): Promise<unknown>;
  observe(
    target: ComputerWindow,
    signal: AbortSignal,
    maxElements?: number,
    start?: AXPageAnchor,
    sampling?: RenderSampling
  ): Promise<ComputerFrame>;
  preview?(target: ComputerWindow, signal: AbortSignal): Promise<ComputerFrame>;
  act(
    target: ComputerWindow,
    action: GuiAction,
    frame: ComputerFrame,
    signal: AbortSignal
  ): Promise<void | { effectVerified?: boolean; fieldMatches?: boolean | null }>;
}
