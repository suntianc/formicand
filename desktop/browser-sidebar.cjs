const path = require("node:path");
const { pathToFileURL } = require("node:url");

// The extension knows only its own profile and the fixed sidebar operations.
// A request keeps the selected local backend it started with.
async function connectBrowserSidebar({ appRoot, directory, getBackend, open }) {
  const modulePath = path.join(appRoot, "dist", "src", "kit", "browser", "sidebar-bridge.js");
  const { startBrowserSidebar } = await import(pathToFileURL(modulePath).href);
  const backendId = getBackend()?.backendId;
  if (!backendId) throw Error("请先连接 Formicand 桌面端");
  return startBrowserSidebar({
    directory,
    backendId,
    async request(profile, payload, expected) {
      const target = getBackend();
      if (!target?.token) throw Error("请先连接 Formicand 桌面端");
      if (target.backendId !== expected) throw Error("已切换后端，请刷新会话");
      if (payload.action === "focus") {
        await open(target.backendId, {});
        return { ok: true };
      }
      const models = payload.action === "models";
      const url = new URL(models ? "/api/models" : "/api/browser-sidebar", target.url);
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw Error("本机后端地址无效");
      const response = await fetch(url, {
        method: models ? "GET" : "POST",
        headers: { "content-type": "application/json", "x-formicand-token": target.token },
        body: models ? undefined : JSON.stringify({ ...payload, profile }),
        redirect: "error",
        signal: AbortSignal.timeout(45000)
      });
      const data = await response.json();
      if (getBackend()?.backendId !== target.backendId) throw Error("已切换后端，请刷新会话");
      if (payload.action === "detail" && response.status === 404) return { missing: true };
      if (!response.ok) throw Error(typeof data?.error === "string" ? data.error : "浏览器会话请求失败");
      if (payload.action === "open" && data.taskId === payload.taskId)
        await open(target.backendId, { taskId: data.taskId });
      return data;
    }
  });
}
module.exports = { connectBrowserSidebar };
