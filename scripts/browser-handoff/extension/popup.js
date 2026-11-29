const $ = (id) => document.getElementById(id);
let tab;
let paused;
let refreshId = 0;
async function send(operation, extra = {}) {
  const result = await chrome.runtime.sendMessage({ operation, tabId: tab.id, ...extra });
  if (!result?.ok) throw new Error(result?.error || "无法连接扩展");
  return result;
}
async function refresh() {
  const id = ++refreshId;
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (id !== refreshId) return;
  tab = active;
  const { session, tasks } = await send("status");
  if (id !== refreshId) return;
  $("handoff").hidden = true;
  $("controls").hidden = !session;
  if (session) {
    paused = session.paused;
    $("state").textContent = session.label + (paused ? " · 已暂停" : " · 控制中");
    $("pause").textContent = paused ? "继续" : "暂停";
    return;
  }
  if (!tasks.length) {
    $("notice").textContent = "在 Formicand 会话中请求操作当前网页，再打开此扩展。";
    return;
  }
  $("task").replaceChildren(...tasks.map(({ id, label }) => new Option(label, id)));
  $("handoff").hidden = false;
}
function run(action) {
  $("notice").textContent = "";
  action().catch((error) => {
    $("notice").textContent = error.message;
  });
}
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id === chrome.runtime.id && message.event === "handoff-changed" && message.tabId === tab?.id)
    run(refresh);
});
$("handoff").onsubmit = (event) => {
  event.preventDefault();
  run(async () => {
    const task = $("task").selectedOptions[0];
    if ($("details").checked) {
      const u = new URL(tab.url);
      const granted = await chrome.permissions.request({ origins: [u.protocol + "//" + u.hostname + "/*"] });
      if (!granted) throw new Error("未授权详情页，可取消勾选后交接当前页");
    }
    await send("attach", { task: task.value, label: task.text, allowDetails: $("details").checked });
    await refresh();
  });
};
$("pause").onclick = () =>
  run(async () => {
    await send(paused ? "resume" : "pause");
    await refresh();
  });
$("end").onclick = () =>
  run(async () => {
    await send("end");
    await refresh();
  });
run(refresh);
