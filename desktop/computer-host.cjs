/** Bound host capability: no business credential reaches the page. */
function createComputerHost({ expected, inspect, isCurrent = () => true, fetchImpl = fetch }) {
  let windowConnection;
  const identity = {
    backendId: expected.backendId,
    pid: expected.pid,
    startedAt: expected.startedAt
  };
  async function currentInstance() {
    if (!isCurrent()) throw new Error("后端已切换，请重新操作窗口访问");
    const instance = await inspect();
    if (
      !isCurrent() ||
      instance.backendId !== expected.backendId ||
      instance.pid !== expected.pid ||
      instance.url !== expected.url ||
      instance.startedAt !== expected.startedAt
    )
      throw new Error("后端身份已改变，请重新连接");
    const response = await fetchImpl(`${instance.url}/api/backend`, {
      headers: { "x-formicand-token": instance.token },
      redirect: "error",
      signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) throw new Error("无法验证窗口访问后端身份");
    const actual = await response.json();
    if (
      !isCurrent() ||
      actual.backendId !== expected.backendId ||
      actual.pid !== expected.pid ||
      actual.startedAt !== expected.startedAt
    )
      throw new Error("窗口访问后端身份不一致");
    return instance;
  }
  const computer = async (input) => {
    const instance = await currentInstance();
    const response = await fetchImpl(`${instance.url}/api/host/computer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-formicand-token": instance.token },
      body: JSON.stringify({ ...identity, input }),
      redirect: "error",
      signal: AbortSignal.timeout(["permissions", "share"].includes(input?.operation) ? 305000 : 20000)
    });
    const value = await response.json();
    if (!response.ok) throw new Error(typeof value.error === "string" ? value.error : "窗口访问请求失败");
    if (
      value.backendId !== expected.backendId ||
      value.pid !== expected.pid ||
      value.startedAt !== expected.startedAt
    )
      throw new Error("窗口访问响应的后端身份不一致");
    if (!isCurrent()) throw new Error("后端已切换，请重新操作窗口访问");
    return value.result;
  };
  // The open response ties window access to this desktop process,
  // including an unexpected exit. Reconnect only to the same verified backend.
  computer.connectWindows = async () => {
    if (windowConnection) return;
    const controller = new AbortController();
    windowConnection = controller;
    const open = async () => {
      const instance = await currentInstance();
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 5000);
      try {
        const response = await fetchImpl(instance.url + "/api/host/computer/connect", {
          method: "POST",
          headers: { "content-type": "application/json", "x-formicand-token": instance.token },
          body: JSON.stringify(identity),
          redirect: "error",
          signal: AbortSignal.any([controller.signal, deadline.signal])
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new Error("桌面窗口连接失败");
        }
        return response.body;
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      const body = await open();
      void (async () => {
        let stream = body;
        while (!controller.signal.aborted && isCurrent()) {
          try {
            if (stream) await stream.pipeTo(new WritableStream());
          } catch (error) {
            if (!controller.signal.aborted) console.warn("Desktop window connection interrupted", error.name);
          }
          if (controller.signal.aborted || !isCurrent()) return;
          await new Promise((resolve) => setTimeout(resolve, 1000).unref());
          if (controller.signal.aborted || !isCurrent()) return;
          try {
            stream = await open();
          } catch (error) {
            stream = undefined;
            if (!controller.signal.aborted) console.warn("Desktop window reconnect failed", error.name);
          }
        }
      })();
    } catch (error) {
      if (windowConnection === controller) windowConnection = undefined;
      controller.abort();
      throw error;
    }
  };
  computer.revoke = async () => {
    windowConnection?.abort();
    windowConnection = undefined;
  };
  return computer;
}
module.exports = { createComputerHost };
