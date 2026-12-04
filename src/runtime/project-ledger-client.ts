import { fetchRunBackend } from "./run-backend-endpoint.js";

/**
 * The Main-side client for the project ledger.
 *
 * It addresses one Task, never a project id: the Dashboard resolves the Task's
 * project from its own catalog, so an Agent cannot name a project it is not
 * working in. The host credential stays in this process; only the scoped
 * request leaves it.
 */
export interface ProjectLedgerClientError extends Error {
  status?: number;
  code?: string;
  currentRevision?: number;
}

export interface ProjectLedgerClient {
  request(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  board(input?: Record<string, unknown>, method?: "GET" | "POST"): Promise<Record<string, unknown>>;
  memory(input?: Record<string, unknown>, method?: "GET" | "POST"): Promise<Record<string, unknown>>;
  /** Search or read the other sessions of this Task's project. */
  history(input: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const TASK_ID = /^[A-Za-z0-9._-]+$/;
const TIMEOUT_MS = 10_000;

function loopback(dashboardUrl: string, label: string): string {
  let url: URL;
  try {
    url = new URL(dashboardUrl);
  } catch {
    throw new Error(`${label}不可用：本地服务地址无效`);
  }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    throw new Error(`${label}不可用：本地服务地址不是回环 HTTP 地址`);
  return url.origin;
}

/**
 * Build the client, or explain why this run cannot use the ledger.
 *
 * Every check lives here rather than at registration: a delegated subprocess
 * keeps the Dashboard URL while the run credential is deliberately removed, and
 * a missing credential must cost that one tool call, not the extension.
 */
export function createProjectLedgerClient(options: {
  dashboardUrl: string;
  taskId: string;
  token?: string;
  /** Names the tool in errors; the same Task-scoped bridge serves the ledger, memory and history. */
  label?: string;
}): ProjectLedgerClient {
  const label = options.label ?? "项目台账工具";
  const launchUrl = loopback(options.dashboardUrl, label);
  if (!TASK_ID.test(options.taskId)) throw new Error(`${label}不可用：当前会话 ID 不合法`);
  const token = options.token ?? process.env.FORMICAND_API_TOKEN;
  if (!token) throw new Error(`${label}不可用：本次运行没有本地服务凭据`);
  const taskPath = `/api/tasks/${encodeURIComponent(options.taskId)}`;
  const send = async (
    path: string,
    input: Record<string, unknown> | undefined,
    method: "GET" | "POST"
  ): Promise<Record<string, unknown>> => {
    const response = await fetchRunBackend(
      launchUrl,
      path,
      {
        method,
        redirect: "error",
        headers: {
          ...(input === undefined ? {} : { "content-type": "application/json" }),
          "x-formicand-token": token
        },
        ...(input === undefined ? {} : { body: JSON.stringify(input) })
      },
      { timeoutMs: TIMEOUT_MS }
    );
    // eslint-disable-next-line no-restricted-syntax -- 失败响应可能不是 JSON（代理或网关返回 HTML），解析失败用空对象兜底，错误文案退回 HTTP 状态码
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const error = new Error(
        typeof body.error === "string" && body.error
          ? body.error
          : `项目数据请求失败（HTTP ${response.status}）`
      ) as ProjectLedgerClientError;
      error.status = response.status;
      if (typeof body.code === "string") error.code = body.code;
      if (typeof body.currentRevision === "number") error.currentRevision = body.currentRevision;
      throw error;
    }
    return body;
  };
  return {
    request: (input) => send(`${taskPath}/ledger`, input, "POST"),
    board: (input, method = "POST") => send(`${taskPath}/board`, input, method),
    memory: (input, method = "POST") => send(`${taskPath}/memory`, input, method),
    history: (input) => send(`${taskPath}/history`, input, "POST")
  };
}
