const $ = (id) => document.getElementById(id);
const message = (key) => chrome.i18n.getMessage(key);
document.documentElement.lang = message("popup_language");
$("automatic-label").textContent = message("popup_automatic");
$("connections").setAttribute("aria-label", message("popup_sessions"));

let refreshId = 0;
async function send(operation, extra = {}) {
  const result = await chrome.runtime.sendMessage({ operation, ...extra });
  if (!result?.ok) throw Error(result?.error || message("popup_unavailable"));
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
    section.append(button(message("popup_reconnect"), connection.id, supportsPause ? "resume" : "reconnect"));
  else if (connection.connected) {
    if (supportsPause)
      section.append(
        button(
          message(connection.paused ? "popup_resume" : "popup_pause"),
          connection.id,
          connection.paused ? "resume" : "pause"
        )
      );
    section.append(button(message("popup_end"), connection.id, "end"));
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
    if (!state.live) $("notice").textContent = state.reason || message("popup_connecting");
    else if (!state.connections.length) $("notice").textContent = message("popup_waiting");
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
