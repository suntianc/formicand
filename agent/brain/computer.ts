import { handoffCalls } from "../../src/kit/browser/handoff-calls.js";
import { handoffSchema } from "../../src/kit/browser/handoff-schema.js";
import { handoffText } from "../../src/kit/browser/observation-format.js";
import { handoffDescription, handoffFeedback } from "../../src/kit/browser/browser-observation.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join, resolve } from "node:path";
import {
  browserHandoffDirectory,
  windowsBrowserHandoffHome
} from "../../src/kit/browser/handoff-locations.js";
import { BrowserHandoff as MacHandoff, handoffInput } from "../../src/kit/browser/macos-browser-handoff.js";
import {
  BrowserHandoff as WindowsHandoff,
  handoffCommand
} from "../../src/kit/browser/windows-browser-handoff.js";
import { registerComputerTools, type ComputerSend } from "../../src/kit/computer/computer-tools.js";
import { createVisualFeedback, type ToolResult } from "../../src/kit/visual-feedback.js";
import { controlAddress, controlExchange } from "../../src/kit/link/local.js";

/** The name the browser extension shows for the brain among Formicand's Tasks. */
const RECEIVER_LABEL = "Formicand Agent";

/** The window tools; the service owns the desktop and answers them. */
export const COMPUTER_TOOLS = [
  "computer_status",
  "computer_discover",
  "computer_open_app",
  "computer_select",
  "computer_release",
  "computer_observe",
  "computer_wait",
  "computer_act"
];

const text = (value: unknown, isError = false): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  details: value,
  ...(isError ? { isError: true } : {})
});

/**
 * Gives the brain the desktop and the owner's browser: the computer_* tools
 * go to the service, which holds the windows and the system permissions;
 * browser_handoff opens a receiver in this process that the owner's browser
 * extension connects to, as a Formicand Task's does. Uploads read only the
 * working folder; downloads land in it.
 */
export function registerComputer(pi: ExtensionAPI, home: string, work: string) {
  const address = controlAddress(home);
  const send: ComputerSend = async (operation, body, signal) => {
    const path = operation === "session" ? "/computer" : `/computer/${operation}`;
    const reply = await controlExchange(address, path, body === undefined ? "GET" : "POST", body, signal);
    return { status: reply.status, body: JSON.parse(reply.text) as Record<string, unknown> };
  };
  const visual = createVisualFeedback();
  const files = { task: work, roots: [work] };
  const mac = browserHandoffDirectory();
  const macHandoff = mac ? new MacHandoff(mac, RECEIVER_LABEL, work, files) : undefined;
  registerComputerTools(pi, {
    send,
    visual,
    onCursorActive: (active) => macHandoff?.setCursorSuppressed(active),
    hints: {
      disconnected: "personal Agent 的窗口操作没有准备好。请告诉主人重启 personal Agent。",
      permissions:
        "请主人在系统设置 › 隐私与安全性里，给运行 personal Agent 的程序打开屏幕录制和辅助功能，再让你继续。"
    }
  });
  const shows = (operation: string) => ["screenshot", "click_at", "drag"].includes(operation);
  const imageRefused = () =>
    text(
      {
        transport: "extension",
        dispatchStatus: "not_sent",
        error: "当前模型不支持图像输入；请用 observe 返回的控件操作"
      },
      true
    );
  const call = handoffCalls();
  if (macHandoff) {
    pi.registerTool({
      name: "browser_handoff",
      label: "Browser extension",
      description: handoffDescription(),
      parameters: handoffSchema(handoffInput),
      async execute(_id, params, signal, _update, ctx) {
        try {
          const parsed = handoffInput.parse(params);
          const input =
            parsed.operation === "upload"
              ? { ...parsed, paths: parsed.paths.map((path) => resolve(ctx.cwd, path)) }
              : parsed;
          const images = ctx.model?.input.includes("image") ?? false;
          if (!images && shows(input.operation)) return imageRefused();
          const result = handoffFeedback(
            input,
            await call(input, (command) => macHandoff.run(command, signal), { script: false, signal })
          );
          if ("image" in result && result.image)
            return await visual(
              { transport: "extension", ...result },
              images,
              { kind: "browser", label: "pageId" in input ? (input.pageId ?? "") : "" },
              signal
            );
          return handoffText(input, { transport: "extension", ...result });
        } catch (error) {
          return text(
            {
              transport: "extension",
              dispatchStatus: "not_sent",
              error: error instanceof Error ? error.message : String(error)
            },
            true
          );
        }
      }
    });
    pi.on("session_shutdown", () => macHandoff.close());
    return;
  }
  const windows = windowsBrowserHandoffHome();
  if (!windows) return;
  const sessions = join(windows, "sessions");
  let receiver: Promise<WindowsHandoff> | undefined;
  const reset = async () => {
    const old = receiver;
    receiver = undefined;
    await (await old)?.close();
  };
  // The extension stops a receiver it released; the next use publishes a fresh one.
  async function current() {
    const previous = receiver;
    if (previous && (await previous).connectionLost && previous === receiver) await reset();
    return (receiver ??= (async () => {
      const service = new WindowsHandoff(sessions, RECEIVER_LABEL, work, files);
      await service.start();
      return service;
    })().catch((error: unknown) => {
      receiver = undefined;
      throw error;
    }));
  }
  pi.registerTool({
    name: "browser_handoff",
    label: "Browser extension",
    description: handoffDescription({ windows: true }),
    parameters: handoffSchema(handoffCommand),
    async execute(_id, params, signal, _update, ctx) {
      try {
        const parsed = handoffCommand.parse(params);
        const images = ctx.model?.input.includes("image") ?? false;
        if (!images && shows(parsed.operation)) return imageRefused();
        const command =
          parsed.operation === "upload"
            ? { ...parsed, paths: parsed.paths.map((path) => resolve(ctx.cwd, path)) }
            : parsed;
        const service = await current();
        const details = handoffFeedback(
          command,
          await call(command, (next) => service.execute(next, signal), { script: false, signal })
        );
        if ("image" in details && details.image && "pageId" in command)
          return await visual(details, images, { kind: "browser", label: command.pageId }, signal);
        return handoffText(command, details);
      } catch (error) {
        return text(
          { error: error instanceof Error ? error.message : String(error), dispatchStatus: "not_sent" },
          true
        );
      }
    }
  });
  pi.on("session_shutdown", reset);
}
