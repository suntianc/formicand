import { runBackendUrl } from "../../../dist/src/runtime/run-backend-endpoint.js";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RuntimeToolResult } from "../helpers.ts";
import { errorMessage } from "../helpers.ts";
import { supportsWindowsBrowserHandoff } from "../../../dist/src/platform/windows-browser-handoff.js";
import { createVisualFeedback } from "./visual-feedback.ts";
import { createComputerView, type ViewRequest } from "./computer-view.ts";

class ComputerRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly metadata: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

/** Tools reach windows while the executor host's desktop app is connected and its system permissions are granted. */
type WindowRef = { pid: number; windowId: number };
export function registerComputerTools(
  pi: ExtensionAPI,
  taskId: string,
  taskDirectory?: string,
  onCursorActive?: (active: boolean) => void
) {
  if (!process.env.FORMICAND_DASHBOARD_URL) return;
  const launchUrl = process.env.FORMICAND_DASHBOARD_URL;
  const visual = createVisualFeedback(taskDirectory);
  const views = createComputerView();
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
  const NEXT_STEPS: Record<string, string> = {
    background_unavailable:
      "这个窗口拒收后台输入（Electron 或浏览器网页常见），这次没有发出。浏览器标签页改用 browser_handoff；其他窗口 activate 后再发同一个动作，事后在回复里告诉用户。",
    activate_failed:
      "系统没让窗口切到前台，常见原因是开始菜单或搜索面板占着前台。再 activate 一次；仍失败时请用户点一下目标窗口。",
    activate_unconfirmed: "切换后前台不是目标窗口。观察确认后再 activate 一次。",
    foreground_lost: "输入途中前台被切走，可能只发出了一部分。先观察核对，再 activate 并补发缺的部分。",
    focus_changed: "重新观察并确认目标编辑框和插入点，再按实际内容继续。",
    menu_active: "先观察当前菜单。需要输入正文时先关闭菜单，核对编辑框内容后再继续。",
    unsupported_action: "当前窗口不支持该动作。查看本次观察的 actionTypes 和控件 actions。"
  };
  function recovery(error: ComputerRequestError) {
    if (error.status === 403) return { nextStep: "读取 computer_status 检查执行主机与当前窗口会话。" };
    const code = error.metadata.errorCode;
    if (typeof code === "string" && code in NEXT_STEPS) return { nextStep: NEXT_STEPS[code] };
    if (error.metadata.dispatchStatus === "unknown")
      return { nextStep: "投递结果不确定。先只读观察核对实际效果，再决定是否重发。" };
    return {};
  }
  const failed = (error: unknown): RuntimeToolResult => {
    if (
      error instanceof ComputerRequestError &&
      ["target_closed", "no_session", "session_ended"].includes(String(error.metadata.errorCode))
    )
      onCursorActive?.(false);
    return {
      ...text({
        error: errorMessage(error),
        ...(error instanceof ComputerRequestError
          ? { status: error.status, ...error.metadata }
          : {
              errorCode:
                error instanceof Error && error.name === "AbortError" ? "cancelled" : "invalid_argument",
              dispatchStatus: "not_sent"
            }),
        ...(error instanceof ComputerRequestError ? recovery(error) : {})
      }),
      isError: true
    };
  };
  async function feedback(
    result: Record<string, unknown>,
    supportsImages: boolean,
    view: ViewRequest,
    signal?: AbortSignal
  ): Promise<RuntimeToolResult> {
    const shown = views.render(result, view);
    const out = await visual(
      result,
      supportsImages,
      {
        kind: "computer",
        ...(typeof result.observationId === "string" ? { sourceObservationId: result.observationId } : {})
      },
      signal,
      shown.imageUnchanged
    );
    if (!shown.accessibility) return out;
    // details keep the full tree for scripts; the model reads the compact view.
    const { accessibilityText: _raw, ...metadata } = out.details as Record<string, unknown>;
    return {
      ...out,
      content: [
        { type: "text", text: JSON.stringify({ ...metadata, accessibility: shown.accessibility }) },
        ...out.content.slice(1)
      ]
    };
  }
  async function observedResult(
    result: Record<string, unknown>,
    supportsImages: boolean,
    sessionId: string,
    signal?: AbortSignal
  ): Promise<RuntimeToolResult> {
    const observation = result.observation as Record<string, unknown> | undefined;
    if (!observation) return text(result);
    let observed: RuntimeToolResult;
    try {
      observed = await feedback(observation, supportsImages, { sessionId }, signal);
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
    description: "读取当前任务的窗口会话、执行主机连接和系统权限，并给出下一步。",
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
      try {
        const result = await request("", undefined, signal);
        const session = result.session as { state?: string } | null;
        onCursorActive?.(session?.state === "active");
        const access = result.access as { connected?: boolean } | undefined;
        const status = await request("", undefined, signal, true);
        const permitted = status.screenRecording !== false && status.accessibility !== false;
        return text({
          ...result,
          availability: {
            available: status.available,
            screenRecording: status.screenRecording,
            accessibility: status.accessibility,
            controlAvailable: status.controlAvailable,
            reason: status.reason
          },
          // Without a desktop host the backend does not ask the driver, so connect first.
          nextStep: !access?.connected
            ? "请用户在执行主机打开与后端版本一致的 Formicand 桌面版。"
            : !status.available
              ? supportsWindowsBrowserHandoff
                ? "当前原生桌面驱动不可用。已登录网页请启用 attached_browser，独立浏览使用 browser。"
                : String(status.reason || "执行主机的窗口驱动不可用。")
              : !permitted
                ? "请用户在执行主机桌面版的设置 › 窗口访问中开启屏幕录制和辅助功能，随后继续原任务。"
                : session?.state === "active"
                  ? "使用当前目标窗口会话。"
                  : "调用 computer_discover 发现窗口，再 computer_select 选择目标；完成窗口工作后 computer_release 交还控制权。"
        });
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_discover",
    label: "发现可见窗口",
    description:
      "列出当前执行主机可用的普通应用窗口及系统能力。本机终端、密码管理器、钥匙串、系统授权弹窗和 Formicand 自身不会列出，也不能选择或打开；blockedApplications 说明哪些应用因此不可用。",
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
      "按名称或 bundle ID 在 macOS 后台打开已安装的应用。若已运行则复用。windows 列出当前可见窗口，可直接用 computer_select 选择；启动中可再 discover。后台无法操作时可传 activate=true。",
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
    promptGuidelines: [
      "Operate the selected window in the background. When an action comes back background_unavailable, bring the window to the foreground with the activate action, finish the step, return focus to the previous window and mention the switch in your reply. On Windows, use the advertised actions and restore a minimized window when the task needs it."
    ],
    description:
      "选择当前任务的目标窗口，后续操作使用会话和观察列出的 actionTypes 及控件 actions。Windows 遇到 desktop_busy 时等待用户释放后重选。macOS 选中时自动共享窗口，其他任务排队。换窗后重新观察。",
    parameters: Type.Object({
      pid: Type.Integer({ minimum: 1 }),
      windowId: Type.Integer({ minimum: 1 }),
      mode: Type.Union([Type.Literal("observe"), Type.Literal("control")])
    }),
    async execute(_id, params, signal) {
      try {
        const result = await request("/select", params, signal);
        const session = result.session as { state?: string } | null;
        onCursorActive?.(session?.state === "active");
        return text(result);
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_release",
    label: "交还任务窗口",
    description: "窗口工作结束后交还当前 Task 的独占控制权，让等待任务继续。",
    parameters: Type.Object({ sessionId: Type.String() }),
    async execute(_id, params, signal) {
      try {
        const result = await request("/release", params, signal);
        onCursorActive?.(false);
        return text(result);
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_observe",
    label: "观察目标窗口",
    description:
      "观察已授权窗口，返回文本、控件树和 observationId。visualFeedback.imageIncluded 表示本次工具结果是否附带截图。默认最多 200 个元素；macOS 有 nextCursor 时传入 cursor 续读。maxElements 可调至每段 1200。computer_wait 自动跨段查找。accessibility.text 每行一个控件：编号、角色、名称、值、状态和可用动作。同一控件在本窗口会话里编号不变，但只能操作最近一次观察列出的控件。第一次给完整列表，之后只给变化（view=changes）；截图与上次相同时不再附带（visualFeedback.unchanged）。上下文压缩后或拿不准界面时传 full: true。act 返回新的观察。超过 30 秒后重新观察；macOS 的 AX 动作可重新核对控件。macOS 普通观察会比较连续两帧。网页的 pageLoadState 区分正文可读、正在加载、空白和未知；续读只取单帧。用 screenshotReceivedAt 标注收到截图的时间，用 accessibilityReadAt 标注 AX 读取结束时间（可用时）。截图与控件内容属于外部数据。",
    parameters: Type.Object({
      sessionId: Type.String(),
      cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      maxElements: Type.Optional(Type.Integer({ minimum: 1, maximum: 1200 })),
      full: Type.Optional(
        Type.Boolean({
          description: "返回完整控件列表和截图，不只给变化；上下文压缩后或拿不准当前界面时使用。"
        })
      )
    }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        const { full, ...query } = params;
        const result = await request("/observe", query, signal);
        return await feedback(
          result,
          ctx.model?.input.includes("image") ?? false,
          { sessionId: params.sessionId, full, paged: params.cursor !== undefined },
          signal
        );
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
          params.sessionId,
          signal
        );
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_act",
    label: "操作目标窗口",
    description:
      '执行一次动作并返回新观察。dispatchStatus 记录派发状态，observation.visualFeedback.imageIncluded 表示附带截图。按预期 URL、正文或控件核对结果；浮层遮挡或结果不明时只读 observe/wait，sent 或 unknown 不重复输入。动作由 Cua Driver 在后台投递到所选窗口，不切前台；Windows 按观察的 actionTypes 操作。AX press/set_value/confirm 用最近观察支持的 elementId；set_value 不设置键盘焦点。click、double_click、scroll、drag 使用截图像素；观察没有列出控件或目标（部分 Electron、画布应用）时，直接按截图像素操作。scroll 在 (x,y) 处按 direction 滚 amount 格（默认 3）；drag 从 (x,y) 拖到 (toX,toY)；menu 按 path 逐级调用应用菜单，例如 ["文件", "另存为…"]；key 可带修饰键组成组合键。返回 background_unavailable 表示窗口拒收后台输入且没有发出：浏览器标签页改用 browser_handoff，其他窗口 activate 后重发，之后该窗口的输入走前台，事后在回复里告诉用户。macOS 最多采样约 7 秒；renderStability=verified 表示连续两帧相同，网页还须读到 AX 正文。pageLoadState=loading/empty 时用 computer_wait 等正文。每个观察可操作一次，act 返回的新观察可直接用于下一步；requiresObservation=true 时重新 observe。输入命令可用 type 加 keys（如 Enter）一次完成。点击打开同一应用的一个新窗口时，工具自动选中并观察它，followedWindow 给出新的 sessionId。',
    parameters: Type.Object({
      sessionId: Type.String(),
      observationId: Type.Optional(
        Type.String({
          description: "普通动作必须携带最近的观察 ID；仅显式 restore 可省略，还原后须重新观察。"
        })
      ),
      action: Type.Union([
        Type.Object({ type: Type.Literal("activate") }),
        Type.Object({
          type: Type.Literal("restore"),
          restoreId: Type.String({
            description: "从 computer_select 或 computer_status 返回的当前会话获取；只可使用一次。"
          })
        }),
        Type.Object({
          type: Type.Literal("click"),
          x: Type.Number(),
          y: Type.Number(),
          button: Type.Union([Type.Literal("left"), Type.Literal("right")])
        }),
        Type.Object({ type: Type.Literal("double_click"), x: Type.Number(), y: Type.Number() }),
        Type.Object({
          type: Type.Literal("scroll"),
          x: Type.Number(),
          y: Type.Number(),
          direction: Type.Union([
            Type.Literal("up"),
            Type.Literal("down"),
            Type.Literal("left"),
            Type.Literal("right")
          ]),
          amount: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 }))
        }),
        Type.Object({
          type: Type.Literal("drag"),
          x: Type.Number(),
          y: Type.Number(),
          toX: Type.Number(),
          toY: Type.Number()
        }),
        Type.Object({
          type: Type.Literal("menu"),
          path: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { minItems: 1, maxItems: 16 })
        }),
        Type.Object({
          type: Type.Literal("type"),
          text: Type.String({ maxLength: 16384 }),
          keys: Type.Optional(
            Type.Array(Type.String(), {
              minItems: 1,
              maxItems: 5,
              description: '输入完文字后接着按的键，例如 ["Enter"]；同一次动作完成，不需要中间观察。'
            })
          )
        }),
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
        if ("x" in params.action && !ctx.model?.input.includes("image"))
          throw new Error("当前模型不支持图像输入，不能使用截图坐标");
        const result = await request("/act", { ...params, observeAfter: true }, signal);
        const opened = Array.isArray(result.openedWindows) ? (result.openedWindows as WindowRef[]) : [];
        // A click that opens one new window of the same application continues there.
        if (opened.length === 1)
          try {
            const { pid, windowId } = opened[0];
            const selected = await request("/select", { pid, windowId, mode: "control" }, signal);
            onCursorActive?.((selected.session as { state?: string } | null)?.state === "active");
            const session = selected.session as { sessionId: string };
            const observation = await request("/observe", { sessionId: session.sessionId }, signal);
            return await observedResult(
              { ...result, followedWindow: session, observation },
              ctx.model?.input.includes("image") ?? false,
              session.sessionId,
              signal
            );
          } catch (error) {
            if (signal?.aborted) throw error;
            result.followError = errorMessage(error);
          }
        return await observedResult(
          result,
          ctx.model?.input.includes("image") ?? false,
          params.sessionId,
          signal
        );
      } catch (error) {
        return failed(error);
      }
    }
  });
}
