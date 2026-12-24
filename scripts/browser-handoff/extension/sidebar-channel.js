import { t } from "./sidebar-ui.js";

export function connect(identity, clients, continueChat) {
  const requests = new Map();
  let port;
  function open() {
    port = chrome.runtime.connect({ name: "formicand-sidebar" });
    port.onMessage.addListener((msg) => {
      if (msg.type === "clients") clients(msg.clients, msg.warning);
      if (msg.type === "continue") continueChat(msg);
      if (msg.type !== "response") return;
      const entry = requests.get(msg.requestId);
      if (!entry) return;
      requests.delete(msg.requestId);
      if (msg.error) entry.reject(Error(msg.error));
      else entry.resolve(msg.data);
    });
    port.onDisconnect.addListener(() => {
      const reason = chrome.runtime.lastError?.message;
      for (const { reject } of requests.values()) reject(Error(reason || t("host_disconnected")));
      requests.clear();
      clients([]);
      if (chrome.runtime.id) setTimeout(open, 1000);
    });
    port.postMessage({ type: "register", ...identity });
  }
  open();
  return (id, payload) =>
    new Promise((resolve, reject) => {
      if (!id && payload.action !== "locate") throw Error(t("disconnected"));
      const requestId = crypto.randomUUID();
      port.postMessage(
        payload.action === "locate"
          ? { type: "locate", requestId, source: payload.source }
          : { type: "request", requestId, id, payload }
      );
      requests.set(requestId, { resolve, reject });
    });
}
