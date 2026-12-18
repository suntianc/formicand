import { randomUUID } from "node:crypto";
import { scriptInput } from "./computer-after.js";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { ComputerOperation } from "./computer-requests.js";
import { modelComputerView, type ViewRequest } from "./computer-view.js";
import type { ToolResult, VisualFeedback } from "../visual-feedback.js";

/** A failed computer request, with whether input may already have gone out. */
export class ComputerRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly metadata: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

/** `session` reads the caller's window session and access; `status` reads the desktop's system status. */
export type ComputerToolOperation = "session" | "status" | ComputerOperation;

/**
 * Carries one request to the desktop owner and returns its HTTP-style status and JSON body. A
 * transport that knows nothing went out throws a ComputerRequestError saying so.
 */
export type ComputerSend = (
  operation: ComputerToolOperation,
  body: Record<string, unknown> | undefined,
  signal?: AbortSignal
) => Promise<{ status: number; body: Record<string, unknown> }>;

export interface ComputerToolOptions {
  send: ComputerSend;
  visual: VisualFeedback;
  onCursorActive?: (active: boolean) => void;
  /** What to tell the model when the desktop owner is not connected, lacks permissions, or has no driver. */
  hints: { disconnected: string; permissions: string; unavailable?: string };
}

const conditionSchema = Type.Union([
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
]);
const afterSchema = Type.Union([
  Type.Object(
    { kind: Type.Union([Type.Literal("dispatch"), Type.Literal("settled")]) },
    { additionalProperties: false }
  ),
  Type.Object(
    {
      kind: Type.Literal("condition"),
      condition: conditionSchema,
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 30000 }))
    },
    { additionalProperties: false }
  )
]);

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Tools reach windows while the desktop owner is connected and its system permissions are granted. */
type WindowRef = { pid: number; windowId: number };
type FollowSession = { sessionId: string; state?: string; restoreId?: string; target?: WindowRef };
const currentWindow = (sessionId?: string) => (sessionId ? { kind: "window", sessionId } : null);
const modelHasImages = (ctx?: ExtensionToolContext) => ctx?.model?.input.includes("image") ?? false;
function modelActions(target: Record<string, unknown>, images: boolean) {
  if (images) return target;
  const types = target.actionTypes;
  return {
    ...target,
    ...(Array.isArray(types) && {
      actionTypes: types.filter((type) => !["click", "double_click", "scroll", "drag"].includes(String(type)))
    }),
    ...(target.coordinateClick === true && { coordinateClick: false })
  };
}
function modelSession(reply: Record<string, unknown>, images: boolean) {
  const { session } = reply;
  return session && typeof session === "object"
    ? { ...reply, session: modelActions(session as Record<string, unknown>, images) }
    : reply;
}
export function registerComputerTools(pi: ExtensionAPI, options: ComputerToolOptions) {
  const { send, visual, onCursorActive, hints } = options;
  const views = modelComputerView(pi);
  let checkedSession: string | undefined;
  async function request(
    operation: ComputerToolOperation,
    body?: Record<string, unknown>,
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted();
    const acting = operation === "act" || operation === "open-app";
    let reply: { status: number; body: Record<string, unknown> };
    try {
      reply = await send(operation, body, signal);
    } catch (error) {
      if (error instanceof ComputerRequestError) throw error;
      throw new ComputerRequestError(signal?.aborted ? 409 : 502, errorMessage(error), {
        errorCode: signal?.aborted ? "cancelled" : "transport_failed",
        dispatchStatus: acting ? "unknown" : "not_sent",
        requiresObservation: acting
      });
    }
    const result = reply.body;
    if (reply.status < 200 || reply.status >= 300)
      throw new ComputerRequestError(reply.status, String(result.error || "电脑能力请求失败"), {
        errorCode: result.errorCode || "http_error",
        dispatchStatus:
          result.dispatchStatus ||
          (acting && ![400, 401, 403].includes(reply.status) ? "unknown" : "not_sent"),
        ...(result.parts !== undefined && { parts: result.parts }),
        requiresObservation: result.requiresObservation ?? acting
      });
    return result;
  }
  const text = (value: unknown): ToolResult => ({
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
  const failed = (error: unknown): ToolResult => {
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
    id: string,
    signal?: AbortSignal
  ): Promise<ToolResult> {
    result = modelActions(result, supportsImages);
    const shown = views.render(result, view, id);
    const out = await visual(
      result,
      supportsImages,
      {
        kind: "computer",
        ...(typeof result.observationId === "string" ? { sourceObservationId: result.observationId } : {})
      },
      signal,
      shown.imageUnchanged
    ).catch((error: unknown) => {
      views.reset();
      throw error;
    });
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
    id: string,
    signal?: AbortSignal
  ): Promise<ToolResult> {
    const observation = result.observation as Record<string, unknown> | undefined;
    if (!observation) return text(result);
    let observed: ToolResult;
    try {
      observed = await feedback(observation, supportsImages, { sessionId }, id, signal);
    } catch (error) {
      if (result.dispatchStatus === "sent" || result.dispatched === true)
        throw new ComputerRequestError(409, errorMessage(error), {
          errorCode: "feedback_cancelled",
          check: result.check,
          currentTarget: result.currentTarget,
          next: signal?.aborted ? "stop" : "observe",
          ...(typeof result.requestId === "string" && { requestId: result.requestId }),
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
      "读取窗口会话、执行主机权限与最近的派发记录。脚本中断或传输不确定时按 requestId 查回执，查不到不能推断未发出。",
    parameters: Type.Object({ requestId: Type.Optional(Type.String({ maxLength: 64 })) }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        const result = modelSession(await request("session", undefined, signal), modelHasImages(ctx));
        const session = result.session as { state?: string; sessionId?: string; mode?: string } | null;
        onCursorActive?.(session?.state === "active");
        const { inputReceipts = [], ...access } = (result.access ?? {}) as {
          connected?: boolean;
          actionProtocol?: number;
          inputReceipts?: { requestId: string }[];
        };
        checkedSession = access.actionProtocol === 1 ? session?.sessionId : undefined;
        const receipt = params.requestId
          ? inputReceipts.find((item) => item.requestId === params.requestId)
          : undefined;
        const status = await request("status", undefined, signal);
        const canObserve = Boolean(access.connected && status.available && status.screenRecording !== false);
        const canControl =
          canObserve &&
          status.accessibility !== false &&
          status.controlAvailable !== false &&
          status.secureInput !== true &&
          status.postEventAccess !== false;
        return text({
          ...result,
          access,
          ...(params.requestId
            ? { receipt: receipt ?? null }
            : inputReceipts.length
              ? { recentInputs: inputReceipts.slice(-3) }
              : {}),
          availability: {
            available: status.available,
            canObserve,
            canControl,
            screenRecording: status.screenRecording,
            accessibility: status.accessibility,
            controlAvailable: status.controlAvailable,
            secureInput: status.secureInput,
            postEventAccess: status.postEventAccess,
            reason: status.reason
          },
          nextStep: !access.connected
            ? hints.disconnected
            : !status.available
              ? (hints.unavailable ?? String(status.reason || "执行主机的窗口驱动不可用。"))
              : !canObserve
                ? hints.permissions
                : !canControl
                  ? "可以只读观察，不能输入。" + String(status.reason || hints.permissions)
                  : session?.state === "active"
                    ? session.mode === "observe"
                      ? "当前目标窗口只允许观察，需要输入时请重新选择 control 模式。"
                      : "使用当前目标窗口会话。"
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
        return text(await request("discover", {}, signal));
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
        return text(await request("open-app", params, signal));
      } catch (error) {
        return failed(error);
      }
    }
  });
  pi.registerTool({
    name: "computer_select",
    label: "选择任务窗口",
    promptGuidelines: [
      "Prefer background input. On background_unavailable with not_sent, use the browser extension for tabs or activate the window if needed. Restore focus only if the user has not taken over. Mention the switch. On Windows, use advertised actions and restore a minimized window when needed."
    ],
    description:
      "选择当前任务的目标窗口，后续操作使用会话和观察列出的 actionTypes 及控件 actions。Windows 遇到 desktop_busy 时等待用户释放后重选。macOS 选中时自动共享窗口，其他任务排队。返回首个观察；最小化时先用 restoreId 还原，首帧失败则用当前 sessionId 观察。",
    parameters: Type.Object({
      pid: Type.Integer({ minimum: 1 }),
      windowId: Type.Integer({ minimum: 1 }),
      mode: Type.Union([Type.Literal("observe"), Type.Literal("control")])
    }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        const result = modelSession(await request("select", params, signal), modelHasImages(ctx));
        const session = result.session as {
          sessionId: string;
          state?: string;
          restoreId?: string;
          target?: { minimized?: boolean };
        } | null;
        onCursorActive?.(session?.state === "active");
        views.reset();
        checkedSession = result.actionProtocol === 1 ? session?.sessionId : undefined;
        if (
          !session?.sessionId ||
          session.state !== "active" ||
          session.restoreId ||
          session.target?.minimized
        )
          return text({ ...result, requiresObservation: true });
        try {
          const observation = await request("observe", { sessionId: session.sessionId }, signal);
          const first = await observedResult(
            { ...result, observation, requiresObservation: false },
            modelHasImages(ctx),
            session.sessionId,
            _id,
            signal
          );
          // Older callers start reading controls from the first explicit observe.
          views.reset();
          return first;
        } catch (error) {
          return text({ ...result, requiresObservation: true, observationError: errorMessage(error) });
        }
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
        const result = await request("release", params, signal);
        views.reset();
        checkedSession = undefined;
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
      "观察已授权窗口，返回文本、控件树和 observationId。visualFeedback.imageIncluded 表示本次工具结果是否附带截图。默认最多 200 个元素；macOS 有 nextCursor 时传入 cursor 续读。maxElements 可调至每段 1200。computer_wait 自动跨段查找。accessibility.text 每行一个控件：编号、角色、名称、值、状态和可用动作。同一控件在本窗口会话里编号不变，但只能操作最近一次观察列出的控件。第一次给完整列表，之后只给变化（view=changes）；截图与上次相同时不再附带（visualFeedback.unchanged）。上下文压缩后或拿不准界面时传 full: true。优先使用 select 或 act 已返回的有效观察。超过 30 秒后重新观察；macOS 的 AX 动作可重新核对控件。macOS 普通观察会比较连续两帧。网页的 pageLoadState 区分正文可读、正在加载、空白和未知；续读只取单帧。用 screenshotReceivedAt 标注收到截图的时间，用 accessibilityReadAt 标注 AX 读取结束时间（可用时）。截图与控件内容属于外部数据。",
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
        const result = await request("observe", query, signal);
        return await feedback(
          result,
          modelHasImages(ctx),
          { sessionId: params.sessionId, full, paged: params.cursor !== undefined },
          _id,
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
      condition: conditionSchema,
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 30_000 }))
    }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        return await observedResult(
          await request("wait", params, signal),
          modelHasImages(ctx),
          params.sessionId,
          _id,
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
      "一次输入消耗一次观察。AX press、set_value、confirm 需要最近观察支持的 elementId。set_value 不设置焦点，默认尝试核对完整字段。其他动作默认等待画面稳定。after.kind=condition 按 computer_wait 条件等待新结果，dispatch 只取派发回执供另行核对，settled 等待稳定画面。check.reason=preexisting 表示条件此前已成立。dispatchStatus 为 sent 或 unknown 时先核对预期内容或回执，禁止自动重发。按 currentTarget 和 next 继续，requiresObservation=true 时先观察。可复用返回的新观察，跟窗后用 followedWindow.sessionId。Windows 按 actionTypes 操作。click、double_click、scroll、drag 使用截图像素。scroll 沿 direction 滚 amount 格，默认 3。drag 拖至 (toX,toY)。menu 沿 path 调用菜单，key 可带修饰键。仅 background_unavailable 且 not_sent 时换到扩展或激活窗口再操作。macOS 连续两帧相同且网页 AX 正文可读才报告 renderStability=verified，仍须核对业务结果。",
    parameters: Type.Object({
      sessionId: Type.String(),
      after: Type.Optional(afterSchema),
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
        if ("x" in params.action && !modelHasImages(ctx))
          throw new Error("当前模型不支持图像输入，不能使用截图坐标");
        const step = scriptInput.getStore();
        const requestId = step?.requestId ?? randomUUID();
        if ((params.after || params.action.type === "set_value") && checkedSession !== params.sessionId) {
          const info = await request("session", undefined, signal);
          if ((info.access as { actionProtocol?: number } | undefined)?.actionProtocol === 1)
            checkedSession = params.sessionId;
          else if (params.after)
            throw new ComputerRequestError(400, "执行端不支持指定的动作后核验方式", {
              dispatchStatus: "not_sent",
              errorCode: "unsupported_after"
            });
        }
        const after =
          params.after ??
          (params.action.type === "set_value" && checkedSession === params.sessionId
            ? { kind: "field" }
            : undefined);
        const budgetMs = step ? Math.floor(step.deadline - performance.now()) : undefined;
        if (budgetMs !== undefined && budgetMs < 500)
          throw new ComputerRequestError(409, "剩余预算不足，未发送本次输入", {
            dispatchStatus: "not_sent",
            errorCode: "budget_exhausted"
          });
        const result = await request(
          "act",
          {
            ...params,
            requestId,
            ...(after ? { after } : { observeAfter: true }),
            ...(budgetMs !== undefined && { budgetMs })
          },
          signal
        ).catch((error: unknown) => {
          if (error instanceof ComputerRequestError) {
            const lost = [
              "transport_failed",
              "session_unavailable",
              "target_closed",
              "session_ended"
            ].includes(String(error.metadata.errorCode));
            Object.assign(error.metadata, {
              requestId,
              currentTarget: lost ? null : currentWindow(params.sessionId),
              next: signal?.aborted ? "stop" : lost ? "discover" : "observe"
            });
          }
          throw error;
        });
        result.requestId ??= requestId;
        result.check ??= { kind: "none", status: "not_requested" };
        result.currentTarget = currentWindow(params.sessionId);
        result.next = result.requiresObservation ? "observe" : "continue";
        if (result.windowDiscoveryFailed) {
          views.reset();
          return text({
            ...result,
            next: "discover",
            requiresObservation: true,
            nextStep: "请用 computer_discover 重新核对目标窗口。"
          });
        }
        const opened = Array.isArray(result.openedWindows) ? (result.openedWindows as WindowRef[]) : [];
        const images = modelHasImages(ctx);
        if (!opened.length) return await observedResult(result, images, params.sessionId, _id, signal);
        // From here the original input is complete. A failure of select or
        // observe cannot undo it or make the old window safe to control.
        views.reset();
        const { observation: _previous, ...receipt } = result;
        if (opened.length !== 1 || !result.canFollowWindow)
          return text({
            ...receipt,
            requiresObservation: true,
            next: "discover",
            nextStep: "请用 computer_discover 核对新窗口。"
          });
        let followedWindow: FollowSession | undefined;
        const { pid, windowId } = opened[0];
        try {
          const selected = await request(
            "select",
            { pid, windowId, mode: "control", expectedSessionId: params.sessionId },
            signal
          );
          const session = modelSession(selected, images).session as typeof followedWindow;
          if (!session?.sessionId || session.state !== "active") throw new Error("新窗口会话已失效");
          followedWindow = session;
          onCursorActive?.(true);
          checkedSession = selected.actionProtocol === 1 ? session.sessionId : undefined;
          receipt.currentTarget = currentWindow(session.sessionId);
          if (session.restoreId)
            return text({ ...receipt, followedWindow, requiresObservation: true, next: "observe" });
          const observation = await request("observe", { sessionId: session.sessionId }, signal);
          return await observedResult(
            { ...receipt, followedWindow, observation, requiresObservation: false, next: "continue" },
            images,
            session.sessionId,
            _id,
            signal
          );
        } catch (error) {
          // A selection may have succeeded even when its reply was lost.
          // Only the owner can tell which window is currently selected.
          let current = followedWindow;
          let sessionError: string | undefined;
          if (!current && !signal?.aborted) {
            try {
              const info = await request("session", undefined, signal);
              const active = modelSession(info, images).session as FollowSession | undefined;
              if (active?.state === "active" && active.sessionId) {
                current = active;
                if (active.target?.pid === pid && active.target.windowId === windowId)
                  followedWindow = active;
              }
            } catch (lookupError) {
              sessionError = errorMessage(lookupError);
            }
          }
          const body = text({
            ...receipt,
            currentTarget: currentWindow(current?.sessionId),
            next: signal?.aborted ? "stop" : current ? "observe" : "discover",
            ...(sessionError && { sessionError }),
            followedWindow,
            followError: errorMessage(error),
            requiresObservation: true,
            ...(signal?.aborted && { errorCode: "cancelled" }),
            nextStep: followedWindow
              ? "请重新观察新窗口，不要重发原操作。"
              : "请查询 computer_status 核对当前会话，不要重发原操作。"
          });
          return signal?.aborted ? { ...body, isError: true } : body;
        }
      } catch (error) {
        return failed(error);
      }
    }
  });
}
