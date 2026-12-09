import { runBackendUrl } from "../../../dist/src/runtime/run-backend-endpoint.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "../helpers.ts";
import { supportsWindowsBrowserHandoff } from "../../../dist/src/kit/browser/handoff-locations.js";
import {
  ComputerRequestError,
  registerComputerTools as registerTools,
  type ComputerSend
} from "../../../dist/src/kit/computer/computer-tools.js";
import { createVisualFeedback } from "./visual-feedback.ts";

/** The Task's computer tools reach windows through the backend while the desktop app is connected. */
export function registerComputerTools(
  pi: ExtensionAPI,
  taskId: string,
  taskDirectory?: string,
  onCursorActive?: (active: boolean) => void
) {
  if (!process.env.FORMICAND_DASHBOARD_URL) return;
  const launchUrl = process.env.FORMICAND_DASHBOARD_URL;
  const path = `/api/tasks/${encodeURIComponent(taskId)}/computer`;
  const send: ComputerSend = async (operation, body, signal) => {
    let origin: string;
    try {
      origin = await runBackendUrl(launchUrl);
    } catch (error) {
      throw new ComputerRequestError(502, errorMessage(error), {
        errorCode: "transport_failed",
        dispatchStatus: "not_sent",
        requiresObservation: false
      });
    }
    const url =
      operation === "status"
        ? "/api/computer/status"
        : operation === "session"
          ? path
          : `${path}/${operation}`;
    const response = await fetch(`${origin}${url}`, {
      method: body === undefined ? "GET" : "POST",
      signal,
      redirect: "error",
      headers: {
        "content-type": "application/json",
        ...(process.env.FORMICAND_API_TOKEN ? { "x-formicand-token": process.env.FORMICAND_API_TOKEN } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  registerTools(pi, {
    send,
    visual: createVisualFeedback(taskDirectory),
    onCursorActive,
    hints: {
      // Without a desktop host the backend does not ask the driver, so connect first.
      disconnected: "请用户在执行主机打开与后端版本一致的 Formicand 桌面版。",
      permissions: "请用户在执行主机桌面版的设置 › 窗口访问中开启屏幕录制和辅助功能，随后继续原任务。",
      ...(supportsWindowsBrowserHandoff
        ? { unavailable: "当前原生桌面驱动不可用。已登录网页请启用 attached_browser，独立浏览使用 browser。" }
        : {})
    }
  });
}
