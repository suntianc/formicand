import { request, type IncomingMessage } from "node:http";
import { json } from "node:stream/consumers";
import { backendPaths, inspectBackend, type BackendInstance } from "../dashboard/backend-instance.js";
import type { QueenLink, QueenLinkPending, QueenLinkStatus } from "../dashboard/queen-link-routes.js";
import { NotAnsweringError } from "../kit/install/service-commands.js";
import { updateLines, type UpdateStatus } from "../kit/install/updater.js";
import { RequestInputError } from "../kit/request-input-error.js";
import { Prompter, readHiddenLine } from "../kit/terminal.js";

/** What the running backend says while a pairing goes on; see queen-link-routes.ts. */
type PairingLine =
  | ({ state: "pending" } & QueenLinkPending)
  | { state: "paired"; queen: string; version: string | null }
  | { state: "failed"; error: string };

/** What the backend answers when it is the desktop app's. */
const OF_DESKTOP = new Set(["queen_link_unavailable", "self_update_unavailable"]);

export interface ServerCommandContext {
  /** The data home the backend serves. */
  home: string;
  version: string;
  /** Someone sits at this terminal and can be asked. */
  interactive: boolean;
  print(text: string): void;
}

/** The backend serving the data home, or undefined. Throws NotAnsweringError when it cannot be asked. */
export async function runningBackend(home: string): Promise<BackendInstance | undefined> {
  const found = await inspectBackend(backendPaths(home));
  if (found.state === "conflict") throw new NotAnsweringError(found.reason);
  return found.state === "running" ? found.instance : undefined;
}

/** The same, where one that does not answer is left to the system that runs it. */
export async function answeringBackend(home: string): Promise<BackendInstance | undefined> {
  try {
    return await runningBackend(home);
  } catch (error) {
    if (error instanceof NotAnsweringError) return undefined;
    throw error;
  }
}

async function running({ home }: ServerCommandContext): Promise<BackendInstance> {
  const backend = await runningBackend(home);
  if (!backend) throw new RequestInputError("Formicand 没有运行，运行 formicand start 启动");
  return backend;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

/** Not with fetch, which gives up after five minutes: an update answers once its package is downloaded. */
function exchange(
  { url, token }: BackendInstance,
  path: string,
  method: Method,
  body?: Record<string, unknown>
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const headers = {
      "x-formicand-token": token,
      ...(body ? { "content-type": "application/json" } : {})
    };
    request(`${url}${path}`, { method, headers }, resolve)
      .once("error", reject)
      .end(body && JSON.stringify(body));
  });
}

async function ask(
  backend: BackendInstance,
  path: string,
  method: Method = "GET",
  body?: Record<string, unknown>
): Promise<IncomingMessage> {
  const response = await exchange(backend, path, method, body);
  if (response.statusCode === 200) return response;
  const { error, code } = (await json(response)) as { error?: unknown; code?: unknown };
  if (OF_DESKTOP.has(String(code)) || (response.statusCode === 404 && code === undefined))
    throw new RequestInputError("这台机器上运行的是桌面版 Formicand，请在它的窗口里操作");
  throw new RequestInputError(typeof error === "string" ? error : `后台返回 ${String(response.statusCode)}`);
}

export const linkStatus = async (backend: BackendInstance) =>
  (await json(await ask(backend, "/api/queen-link"))) as QueenLinkStatus;

function queenLines({ queen, problem, localQueen }: QueenLinkStatus): string[] {
  if (problem) return [`Queen：配对用不了了，${problem}`, "运行 formicand pair 重新配对。"];
  if (!queen)
    return [
      "Queen：还没有配对。",
      localQueen
        ? "这台机器上就有 Queen，运行 formicand pair 直接接入。"
        : "运行 formicand pair 接入，配对码在 Queen 那台机器上取。"
    ];
  const at = `${queen.host ?? "这台机器"}（指纹 ${queen.fingerprint}）`;
  if (queen.connected) return [`Queen${queen.version ? ` ${queen.version}` : ""}：已连接，${at}`];
  const why = queen.closed ?? queen.failure;
  return [`Queen：没有连上，${at}`, ...(why ? [`原因：${why}`] : []), "会自动重连。"];
}

export async function statusCommand(ctx: ServerCommandContext) {
  const backend = await running(ctx);
  const link = await linkStatus(backend);
  ctx.print(
    [
      `Formicand ${ctx.version} 正在运行（进程 ${String(backend.pid)}）：${ctx.home}`,
      ...(link.device ? [`这台机器的指纹：${link.device}`] : []),
      ...queenLines(link)
    ].join("\n")
  );
}

/** Each line of an answer as it arrives. */
async function* answerLines(response: IncomingMessage): AsyncGenerator<PairingLine> {
  let rest = "";
  for await (const chunk of response.setEncoding("utf8") as AsyncIterable<string>) {
    rest += chunk;
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) yield JSON.parse(line) as PairingLine;
  }
}

async function pairWith(ctx: ServerCommandContext, backend: BackendInstance, code: string | undefined) {
  const response = await ask(backend, "/api/queen-link/pair", "POST", code === undefined ? {} : { code });
  for await (const line of answerLines(response)) {
    if (line.state === "failed") throw new RequestInputError(line.error);
    if (line.state === "paired") {
      ctx.print(
        `已接入 Queen${line.version ? ` ${line.version}` : ""}。她可以往这台机器的项目派活，你也可以在自己电脑的 Formicand 左侧栏切过来。`
      );
      return;
    }
    ctx.print(
      [
        "请到 Queen 那台机器上核对指纹，再允许配对（2 分钟内有效）：",
        `  这台机器  ${line.device}`,
        `  Queen     ${line.queen}`,
        "正在等待…（Ctrl+C 取消）"
      ].join("\n")
    );
  }
  throw new RequestInputError("配对没有完成：后台停止了");
}

const CODE_QUESTION =
  "在 Queen 那台机器上运行 queen pair（带窗口的打开配对窗口），把配对码粘贴到这里（回车跳过）：";

/** Pair with a code given with the command, typed or piped in; or with the Queen on this machine. */
export async function pairCommand(ctx: ServerCommandContext, given: string | undefined) {
  const backend = await running(ctx);
  const link = await linkStatus(backend);
  if (given !== undefined || !ctx.interactive) {
    await pairWith(ctx, backend, given ?? (await readHiddenLine("")));
    return;
  }
  const prompt = new Prompter();
  try {
    if (
      link.queen &&
      !link.problem &&
      !(await prompt.yes(`已经和 ${link.queen.host ?? "这台机器"} 上的 Queen 配对，要重新配对吗？`))
    )
      return;
    if (link.localQueen && (await prompt.yes("这台机器上就有 Queen，直接接入吗？", true))) {
      await prompt.during(pairWith(ctx, backend, undefined));
      return;
    }
    const code = await prompt.line(CODE_QUESTION);
    if (!code) throw new RequestInputError("没有配对");
    await prompt.during(pairWith(ctx, backend, code));
  } finally {
    prompt.close();
  }
}

export async function unpairCommand(ctx: ServerCommandContext) {
  const backend = await running(ctx);
  const { queen, problem } = await linkStatus(backend);
  if (!queen && !problem) {
    ctx.print("还没有和 Queen 配对。");
    return;
  }
  const { told } = (await json(await ask(backend, "/api/queen-link", "DELETE"))) as Awaited<
    ReturnType<QueenLink["unpair"]>
  >;
  ctx.print(
    `已取消和 Queen 的配对。${
      {
        now: "",
        later: "现在联系不上她，等连得上时会自动告诉她移除这台机器。",
        never: "原来的配对用不了了，没法告诉她；请在 Queen 那台机器上运行 queen devices，把这台机器移除。"
      }[told]
    }`
  );
}

/** The backend that serves now, when it is the desktop app's, which keeps the same data. */
export async function desktopBackend(ctx: ServerCommandContext): Promise<BackendInstance | undefined> {
  const backend = await answeringBackend(ctx.home);
  if (!backend) return undefined;
  const { statusCode } = (await exchange(backend, "/api/self-update", "GET")).resume();
  return statusCode === 404 ? backend : undefined;
}

/** Whether a backend has work under way that stopping it would cut short. */
export async function busy(backend: BackendInstance): Promise<boolean> {
  const { tasks, turnActive } = (await json(await ask(backend, "/api/tasks"))) as {
    tasks: { status: string }[];
    turnActive?: boolean;
  };
  const { clones } = (await json(await ask(backend, "/api/project-clones"))) as {
    clones: { state: string }[];
  };
  return (
    turnActive === true ||
    tasks.some(({ status }) => status === "running") ||
    clones.some(({ state }) => state === "cloning" || state === "registering")
  );
}

export async function updateCommand(ctx: ServerCommandContext, words: string): Promise<boolean> {
  const requests: Record<string, Parameters<typeof ask> extends [unknown, ...infer Rest] ? Rest : never> = {
    "": ["/api/self-update/install", "POST"],
    check: ["/api/self-update/check", "POST"],
    "auto on": ["/api/self-update", "PUT", { auto: true }],
    "auto off": ["/api/self-update", "PUT", { auto: false }]
  };
  if (!Object.hasOwn(requests, words)) return false;
  const backend = await running(ctx);
  if (!words) ctx.print("正在检查并下载新版本…");
  ctx.print(updateLines((await json(await ask(backend, ...requests[words]))) as UpdateStatus).join("\n"));
  return true;
}
