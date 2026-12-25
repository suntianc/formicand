const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createComputerHost } = require("./computer-host.cjs");

/** Keep bootstrap credentials in the host and bind authorization to the backend of a local data root. */
function createBackendAuthorization({ appRoot, fetchImpl = fetch, sessionStore }) {
  let selected;
  let activeSession;
  let generation = 0;
  const publicIdentity = ({ backendId, url, pid, startedAt }) => ({ backendId, url, pid, startedAt });
  const matches = (left, right) =>
    left &&
    right &&
    left.backendId === right.backendId &&
    left.url === right.url &&
    left.pid === right.pid &&
    left.startedAt === right.startedAt;
  const processIdentity = () =>
    import(pathToFileURL(path.join(appRoot, "dist/src/runtime/process-identity.js")).href);
  const backendInstance = () =>
    import(pathToFileURL(path.join(appRoot, "dist/src/dashboard/backend-instance.js")).href);
  async function inspect(home) {
    if (typeof home !== "string" || !path.isAbsolute(home) || home.length > 4096 || home.includes("\0"))
      throw new Error("无效的后端数据目录");
    const { backendPaths, readBackendInstance, readBackendIdentity } = await backendInstance();
    const { processIsAlive } = await processIdentity();
    const paths = backendPaths(home);
    const instance = (await readBackendInstance(paths)).value;
    const identity = (await readBackendIdentity(paths)).value;
    if (!instance || !identity || identity.backendId !== instance.backendId)
      throw new Error("后端身份记录无效或不一致");
    let url;
    try {
      url = new URL(instance.url);
    } catch {
      throw new Error("后端地址无效");
    }
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      Number(url.port) !== instance.port ||
      url.origin !== instance.url ||
      !processIsAlive(instance.pid)
    )
      throw new Error("后端地址或进程无效");
    const response = await fetchImpl(`${instance.url}/api/backend`, {
      headers: { "x-formicand-token": instance.token },
      redirect: "error",
      signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) throw new Error("无法验证后端身份");
    const info = await response.json();
    if (
      info.backendId !== instance.backendId ||
      info.pid !== instance.pid ||
      info.startedAt !== instance.startedAt
    )
      throw new Error("后端身份与实例记录不一致");
    return { ...instance, protocol: info.protocol };
  }
  return {
    async select(home) {
      const before = selected;
      const instance = await inspect(home);
      if (selected !== before) throw new Error("后端已切换，请重试");
      selected = Object.freeze({ home, ...publicIdentity(instance) });
      activeSession = undefined;
      generation += 1;
      return publicIdentity(selected);
    },
    /** Whether the selected backend's process has ended: it was stopped or restarted outside this App. */
    async selectedStopped() {
      const { goneSince } = await processIdentity();
      return selected !== undefined && (await goneSince(selected.pid, selected.startedAt));
    },
    /**
     * Whether it ended by itself: a backend that is stopped removes its record as its last step.
     * Asked at every failed read, so a number another program has by now counts as still running.
     */
    async selectedCrashed() {
      const selection = selected;
      if (!selection) return false;
      const { backendPaths, readBackendInstance } = await backendInstance();
      const { processIsAlive } = await processIdentity();
      const { value } = await readBackendInstance(backendPaths(selection.home));
      return selection === selected && Boolean(matches(value, selection)) && !processIsAlive(selection.pid);
    },
    async reference(expected, path) {
      const selection = selected;
      if (!matches(selection, expected) || !activeSession || activeSession.selection !== selection)
        throw new Error("后端已切换，请重新添加附件");
      const instance = await inspect(selection.home);
      if (selection !== selected || !matches(instance, selection))
        throw new Error("后端身份已改变，请重新连接");
      const { backendId, pid, startedAt } = instance;
      const result = await fetchImpl(instance.url + "/api/host/attachment-reference", {
        method: "POST",
        headers: { "content-type": "application/json", "x-formicand-token": instance.token },
        body: JSON.stringify({ backendId, pid, startedAt, path }),
        redirect: "error",
        signal: AbortSignal.timeout(10000)
      });
      const value = await result.json();
      if (!result.ok) throw new Error(value.error || "无法引用文件，请检查后端版本");
      if (selection !== selected) throw new Error("后端已切换，请重新添加附件");
      return value;
    },
    computerBackend(expected) {
      const selection = selected;
      if (!matches(selection, expected)) throw new Error("后端身份已改变，请重新连接");
      const inspectSelection = () => inspect(selection.home);
      return {
        ...publicIdentity(selection),
        computer: createComputerHost({
          expected: selection,
          inspect: inspectSelection,
          isCurrent: () => selected === selection,
          fetchImpl
        })
      };
    },
    requestToken(expected) {
      return activeSession?.selection === selected && matches(selected, expected)
        ? activeSession.token
        : undefined;
    },
    async authorize(input) {
      const selection = selected;
      if (
        !selection ||
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        input.baseUrl !== selection.url ||
        input.backendId !== selection.backendId ||
        typeof input.clientName !== "string" ||
        !input.clientName.trim() ||
        input.clientName.length > 120 ||
        // eslint-disable-next-line no-control-regex -- 后端授权界面的客户端名称不能包含控制字符。
        /[\x00-\x1f\x7f]/u.test(input.clientName) ||
        typeof input.protocolVersion !== "string" ||
        !/^\d{1,4}\.\d{1,4}$/u.test(input.protocolVersion) ||
        (input.reuse !== undefined && typeof input.reuse !== "boolean")
      )
        throw new Error("后端授权参数或身份不一致");
      const attempt = ++generation;
      activeSession = undefined;
      const current = () => selected === selection && generation === attempt;
      const instance = await inspect(selection.home);
      if (!current() || !matches(instance, selection)) throw new Error("后端身份或地址已经改变，请重试");
      if (sessionStore && input.reuse) {
        let saved;
        try {
          saved = await sessionStore.read(selection.backendId);
        } catch (error) {
          // An unreadable credential is replaced below by a newly issued session.
          if (error.code !== "client_credential_unreadable") throw error;
        }
        if (!current()) throw new Error("后端已切换，请重新授权");
        if (saved) {
          const check = await fetchImpl(`${instance.url}/api/session`, {
            headers: { "x-formicand-token": saved.token },
            redirect: "error",
            signal: AbortSignal.timeout(10000)
          });
          const result = await check.json();
          if (!current()) throw new Error("后端已切换，请重新授权");
          if (!check.ok) {
            const error = new Error(
              result?.error?.message || result?.error || "客户端会话已失效，请重新授权"
            );
            error.status = check.status;
            error.code = result?.error?.code || result?.code;
            throw error;
          }
          if (result?.current?.sessionId !== saved.sessionId) throw new Error("客户端会话身份不一致");
          activeSession = { selection, token: saved.token };
          return {
            session: { sessionId: saved.sessionId },
            backend: publicIdentity(instance),
            protocol: instance.protocol
          };
        }
      }
      const response = await fetchImpl(`${instance.url}/api/session`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-formicand-token": instance.token },
        body: JSON.stringify({ clientName: input.clientName, protocolVersion: input.protocolVersion }),
        redirect: "error",
        signal: AbortSignal.timeout(10000)
      });
      const result = await response.json();
      if (!current()) throw new Error("后端已切换，请重新授权");
      if (!response.ok) {
        const error = new Error(
          result?.error?.message || result?.error || `授权失败（HTTP ${response.status}）`
        );
        error.status = response.status;
        error.code = result?.error?.code || result?.code;
        throw error;
      }
      if (
        result?.backend?.backendId !== instance.backendId ||
        result?.backend?.pid !== instance.pid ||
        result?.backend?.startedAt !== instance.startedAt
      )
        throw new Error("授权返回的后端身份不一致");
      if (sessionStore) {
        if (typeof result.session?.token !== "string" || typeof result.session?.sessionId !== "string")
          throw new Error("后端未返回有效的客户端会话");
        const saved = await sessionStore.write(selection.backendId, result.session);
        if (!current()) throw new Error("后端已切换，请重新授权");
        activeSession = { selection, token: result.session.token };
        const { sessionId, clientName, protocolVersion, createdAt, revokedAt } = result.session;
        return {
          session: { sessionId, clientName, protocolVersion, createdAt, revokedAt },
          ...(saved?.temporary ? { temporaryCredential: true } : {}),
          backend: publicIdentity(instance),
          protocol: result.protocol
        };
      }
      return result;
    }
  };
}
module.exports = { createBackendAuthorization };
