const $ = (id) => document.getElementById(id);
let refreshId = 0;
async function send(operation, extra = {}) {
  const result = await chrome.runtime.sendMessage({ operation, ...extra });
  if (!result?.ok) throw Error(result?.error || "无法连接扩展");
  return result;
}
function run(fn) {
  fn().catch((error) => {
    $("notice").textContent = error.message;
  });
}
function button(label, task, operation) {
  const el = document.createElement("button");
  el.textContent = label;
  el.onclick = () =>
    run(async () => {
      await send(operation, { task });
      await refresh();
    });
  return el;
}
function row(connection, supportsPause) {
  const section = document.createElement("section");
  const title = document.createElement("p");
  title.textContent = connection.label;
  section.append(title);
  if (connection.stopped)
    section.append(button("重新连接", connection.id, supportsPause ? "resume" : "reconnect"));
  else if (connection.connected) {
    if (supportsPause)
      section.append(
        button(connection.paused ? "继续" : "暂停", connection.id, connection.paused ? "resume" : "pause")
      );
    section.append(button("结束控制", connection.id, "end"));
  }
  return section;
}
async function refresh() {
  const id = ++refreshId;
  const state = await send("status");
  if (id !== refreshId) return;
  $("automatic").disabled = false;
  $("automatic").checked = state.automatic;
  $("connections").replaceChildren(
    ...state.connections.map((connection) => row(connection, state.supportsPause))
  );
  $("notice").textContent = "";
  if (state.automatic) {
    if (!state.live) $("notice").textContent = state.reason || "正在连接本机";
    else if (!state.connections.length) $("notice").textContent = "等待会话使用浏览器";
  }
}
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id === chrome.runtime.id && message.event === "handoff-changed") run(refresh);
});
$("automatic").onchange = () =>
  run(async () => {
    await send("automatic", { enabled: $("automatic").checked });
    await refresh();
  });
run(refresh);
