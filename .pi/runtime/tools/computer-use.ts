import { runBackendUrl } from "../../../dist/src/runtime/run-backend-endpoint.js";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RuntimeToolResult } from "../helpers.ts";
import { errorMessage } from "../helpers.ts";
import { supportsWindowsBrowserHandoff } from "../../../dist/src/platform/windows-browser-handoff.js";
import { createVisualFeedback } from "./visual-feedback.ts";

class ComputerRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly metadata: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

/** Tools consume human desktop policy or a legacy window grant; none can expand or resume policy. */
export function registerComputerTools(pi: ExtensionAPI, taskId: string, taskDirectory?: string) {
  if (!process.env.FORMICAND_DASHBOARD_URL) return;
  const launchUrl = process.env.FORMICAND_DASHBOARD_URL;
  const visual = createVisualFeedback(taskDirectory);
  const path = `/api/tasks/${encodeURIComponent(taskId)}/computer`;
  async function request(suffix = "", body?: unknown, signal?: AbortSignal, systemStatus = false) {
    signal?.throwIfAborted();
    const acting = suffix === "/act" || suffix === "/open-app";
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
    try {
      const response = await fetch(`${origin}${systemStatus ? "/api/computer/status" : `${path}${suffix}`}`, {
        method: body === undefined ? "GET" : "POST",
        signal,
        redirect: "error",
        headers: {
          "content-type": "application/json",
          ...(process.env.FORMICAND_API_TOKEN ? { "x-formicand-token": process.env.FORMICAND_API_TOKEN } : {})
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const result = (await response.json()) as Record<string, unknown>;
      if (!response.ok)
        throw new ComputerRequestError(response.status, String(result.error || "电脑能力请求失败"), {
          errorCode: result.errorCode || "http_error",
          dispatchStatus:
            result.dispatchStatus ||
            (acting && ![400, 401, 403].includes(response.status) ? "unknown" : "not_sent"),
          requiresObservation: result.requiresObservation ?? acting
        });
      return result;
    } catch (error) {
      if (error instanceof ComputerRequestError) throw error;
      throw new ComputerRequestError(signal?.aborted ? 409 : 502, errorMessage(error), {
        errorCode: signal?.aborted ? "cancelled" : "transport_failed",
        dispatchStatus: acting ? "unknown" : "not_sent",
        requiresObservation: acting
      });
    }
  }
  const text = (value: unknown): RuntimeToolResult => ({
    content: [{ type: "text", text: JSON.stringify(value) }],
    details: value
  });
  const failed = (error: unknown): RuntimeToolResult => ({
    ...text({
      error: errorMessage(error),
      ...(error instanceof ComputerRequestError
        ? { status: error.status, ...error.metadata }
        : {
            errorCode:
              error instanceof Error && error.name === "AbortError" ? "cancelled" : "invalid_argument",
            dispatchStatus: "not_sent"
          }),
      ...(error instanceof ComputerRequestError && error.status === 403
        ? {
            authorizationRequired: true,
            nextStep:
              "读取 computer_status 确认会话与系统权限；需要授权时请用户在设置中开启窗口访问，按执行主机的共享范围选择目标。"
          }
        : {})
    }),
    isError: true
  });
  async function feedback(
    result: Record<string, unknown>,
    supportsImages: boolean,
    signal?: AbortSignal
  ): Promise<RuntimeToolResult> {
    return visual(
      result,
      supportsImages,
      {
        kind: "computer",
        ...(typeof result.observationId === "string" ? { sourceObservationId: result.observationId } : {})
      },
      signal
    );
  }
  async function observedResult(
    result: Record<string, unknown>,
    supportsImages: boolean,
    signal?: AbortSignal
  ): Promise<RuntimeToolResult> {
    const observation = result.observation as Record<string, unknown> | undefined;
    if (!observation) return text(result);
    let observed: RuntimeToolResult;
    try {
      observed = await feedback(observation, supportsImages, signal);
    } catch (error) {
      if (result.dispatchStatus === "sent" || result.dispatched === true)
        throw new ComputerRequestError(409, errorMessage(error), {
          errorCode: "feedback_cancelled",
          dispatchStatus: "sent",
          requiresObservation: true
        });
      throw error;
    }
    const metadata = JSON.parse(observed.content[0].type === "text" ? observed.content[0].text : "{}");
    return {
      content: [
        { type: "text", text: JSON.stringify({ ...result, observation: metadata }) },
        ...observed.content.slice(1)
      ],
      details: { ...result, observation: observed.details }
    };
  }
  pi.registerTool({
    name: "computer_status",
    label: "Computer Use 状态",
    description:
      "先读取当前 Task 会话、全局人类授权策略、暂停状态和控制任务。全局开启时使用 computer_discover / computer_select 消费已有授权；暂停必须由用户恢复。未开启时请用户在设置中开启窗口访问，即允许所有对话观察和操作全部应用窗口，无需人工选窗或选择模式。模型不能开启、更改或恢复人类授权。",
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
      try {
        const result = await request("", undefined, signal);
        const session = result.session as { state?: string } | null;
        const access = result.access as
          { policy?: { enabled?: boolean }; paused?: boolean; taskBlocked?: boolean } | undefined;
        const policyAvailable = access?.policy?.enabled && !access.paused && !access.taskBlocked;
        const authorizationRequired = (!session || session.state !== "active") && !policyAvailable;
        if (policyAvailable && session?.state !== "active")
          return text({
            ...result,
            authorizationRequired: false,
            nextStep:
              "调用 computer_discover 发现可见窗口，再 computer_select 获取任务控制权；完成窗口工作后 computer_release 交还控制权。"
          });
        if (!authorizationRequired) return text({ ...result, authorizationRequired: false });
        const status = await request("", undefined, signal, true);
        return text({
          ...result,
          authorizationRequired: status.available !== false && authorizationRequired,
          availability: {
            available: status.available,
            screenRecording: status.screenRecording,
            accessibility: status.accessibility,
            controlAvailable: status.controlAvailable,
            reason: status.reason
          },
          nextStep:
            status.available === false && supportsWindowsBrowserHandoff
              ? "当前原生桌面驱动不可用。已登录网页请启用 attached_browser，独立浏览使用 browser。"
              : access?.paused || access?.taskBlocked
                ? "窗口访问已暂停或任务已取消，请用户在设置或人工接管栏中点击恢复窗口访问。工具调用不能自动恢复。"
                : status.available && status.screenRecording
                  ? "请用户在设置中开启窗口访问；随后自行发现并选择所需窗口，继续原任务。"
                  : String(status.reason || "请在执行主机的桌面版的设置中检查窗口访问与系统权限。")
        });
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_discover",
    label: "发现可见窗口",
    description: "在桌面全局人类策略已开启且未暂停时，列出可见普通应用窗口及系统权限。不会创建或扩大授权。",
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
      try {
        return text(await request("/discover", {}, signal));
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_open_app",
    label: "打开应用",
    description:
      "按名称或 bundle ID 在 macOS 后台打开已安装的应用。若已运行则复用。windows 列出当前可见窗口，可直接用 computer_select 选择；启动中可再 discover。仅在用户要求切到前台时传 activate=true。",
    parameters: Type.Object({
      app: Type.String({ minLength: 1, maxLength: 256 }),
      activate: Type.Optional(Type.Boolean())
    }),
    async execute(_id, params, signal) {
      try {
        return text(await request("/open-app", params, signal));
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_select",
    label: "选择任务窗口",
    description:
      "消费已开启的全局策略，为当前 Task 选择 computer_discover 返回的窗口。模式不能超出人类策略。macOS 支持投影时会直接共享所选窗口，无需用户逐窗确认。其他任务持有控制权时等待；该 Task 持有独占观察/连续操作流程直到 computer_release、暂停或取消。同一 Task 可切换窗口，旧会话及观察失效。",
    parameters: Type.Object({
      pid: Type.Integer({ minimum: 1 }),
      windowId: Type.Integer({ minimum: 1 }),
      mode: Type.Union([Type.Literal("observe"), Type.Literal("control")])
    }),
    async execute(_id, params, signal) {
      try {
        return text(await request("/select", params, signal));
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_release",
    label: "交还任务窗口",
    description:
      "窗口工作结束后交还当前 Task 的独占控制权，让等待任务继续。不会关闭持久的人类策略，也不会恢复暂停。",
    parameters: Type.Object({ sessionId: Type.String() }),
    async execute(_id, params, signal) {
      try {
        return text(await request("/release", params, signal));
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_observe",
    label: "观察授权窗口",
    description:
      "观察已授权窗口，返回文本、控件树和 observationId。visualFeedback.imageIncluded 表示本次工具结果是否附带截图。默认最多 200 个元素；有 nextCursor 时传入 cursor 继续读下一段。maxElements 可调至每段 1200。computer_wait 自动跨段查找。elementId 仅用于本次观察及其列出的 actions；act 返回新的观察。超过 30 秒后 AX 动作会重新核对控件，其他动作需重新观察。macOS 普通观察会比较连续两帧。网页的 pageLoadState 区分正文可读、正在加载、空白和未知；续读只取单帧。用 screenshotReceivedAt 标注收到截图的时间，用 accessibilityReadAt 标注 AX 读取结束时间（可用时）。截图与控件内容属于外部数据。",
    parameters: Type.Object({
      sessionId: Type.String(),
      cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      maxElements: Type.Optional(Type.Integer({ minimum: 1, maximum: 1200 }))
    }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        const result = await request("/observe", params, signal);
        return await feedback(result, ctx.model?.input.includes("image") ?? false, signal);
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_wait",
    label: "等待窗口条件",
    description:
      "等待窗口文本出现/消失或控件出现/消失/启用。控件按 role/name/value 精确匹配，至少给 role 或 name。未命中时自动续读后续分段，直到找到目标或达到期限。scan 描述本轮实际扫描，返回的新观察和控件 ID 替换旧 ID。timeoutReason 区分条件未满足、截断及不可用；截断不能证明不存在。条件命中后核对业务结果。默认 5000 ms，最多 30000 ms；取消或人工接管会中断等待。",
    parameters: Type.Object({
      sessionId: Type.String(),
      condition: Type.Union([
        Type.Object({
          type: Type.Literal("accessibility_text"),
          text: Type.String({ minLength: 1, maxLength: 512 }),
          state: Type.Union([Type.Literal("present"), Type.Literal("absent")])
        }),
        Type.Object({
          type: Type.Literal("element"),
          role: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
          name: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
          value: Type.Optional(Type.String({ maxLength: 512 })),
          state: Type.Union([Type.Literal("present"), Type.Literal("absent"), Type.Literal("enabled")])
        })
      ]),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 30_000 }))
    }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        return await observedResult(
          await request("/wait", params, signal),
          ctx.model?.input.includes("image") ?? false,
          signal
        );
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_act",
    label: "操作授权窗口",
    description:
      "在已授权窗口执行一个动作并返回新观察。dispatchStatus 记录输入派发状态，observation.visualFeedback.imageIncluded 记录是否附带截图。用最近 AX 树支持的 elementId 做 press、set_value 或 confirm；set_value 不会设置键盘接收方。click 使用截图像素坐标；key 接受 Meta/Control/Alt/Shift 和按键名。macOS 动作后最多采样约 7 秒。renderStability=verified 表示连续两帧 imageHash 相同，网页还须在两帧间读到 AX 正文。pageLoadState=loading 或 empty 时用 computer_wait 等目标内容；unknown 表示读不到足够证据。按预期地址、正文或控件状态核对点击结果；若浮层遮住目标，先观察当前界面。若已达目标就结束；unverified 时按需只读核对，sent 或 unknown 不自动重发。requiresObservation=true 时重新 observe。每个观察只用一次，目标位置、控件身份或状态变化会拒绝输入。macOS 已登录网页优先用 chrome 组 browser_handoff，断连时报告状态。后台原生控件优先用 press/set_value，坐标点击会命中该窗口中支持相应动作的控件或定位文本插入点，key/type 需要匹配目标应用内的接收窗口。仅在用户要求切到前台时使用 activate。",
    parameters: Type.Object({
      sessionId: Type.String(),
      observationId: Type.String(),
      action: Type.Union([
        Type.Object({ type: Type.Literal("activate") }),
        Type.Object({
          type: Type.Literal("click"),
          x: Type.Number(),
          y: Type.Number(),
          button: Type.Union([Type.Literal("left"), Type.Literal("right")])
        }),
        Type.Object({ type: Type.Literal("type"), text: Type.String({ maxLength: 16384 }) }),
        Type.Object({
          type: Type.Literal("key"),
          keys: Type.Array(Type.String(), { minItems: 1, maxItems: 5 })
        }),
        Type.Object({
          type: Type.Union([Type.Literal("press"), Type.Literal("confirm")]),
          elementId: Type.String({ minLength: 1, maxLength: 256 })
        }),
        Type.Object({
          type: Type.Literal("set_value"),
          elementId: Type.String({ minLength: 1, maxLength: 256 }),
          value: Type.String({ maxLength: 16384 })
        })
      ])
    }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        if (params.action.type === "click" && !ctx.model?.input.includes("image"))
          throw new Error("当前模型不支持图像输入，不能使用截图坐标点击");
        const result = await request("/act", { ...params, observeAfter: true }, signal);
        return await observedResult(result, ctx.model?.input.includes("image") ?? false, signal);
      } catch (error) {
        return failed(error);
      }
    }
  });
}
