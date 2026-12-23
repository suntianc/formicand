import { connect } from "./sidebar-channel.js";
import { createPageContext } from "./sidebar-context.js";
import { dismiss, modelPicker, show } from "./sidebar-menu.js";
import { renderTranscript } from "./sidebar-messages.js";
import { $, button, icon, label, node, notify, report, savedIcon, setup, t, when } from "./sidebar-ui.js";

setup();
const { id: windowId } = await chrome.windows.getCurrent();
const sessionKey = "sidebarConversation:" + windowId;
const { appearance } = await chrome.storage.local.get("appearance");
document.documentElement.dataset.theme = appearance || "system";
const context = createPageContext(windowId);
const model = modelPicker();
const main = document.querySelector("main");
const prompt = $("prompt");
const checks = new Map();
const drafts = new Map();
const saved = (await chrome.storage.session.get(sessionKey))[sessionKey];
let taskId = saved?.taskId,
  endpointId = saved?.id;
let clients = [],
  client,
  history = [],
  files = [],
  messages = [],
  active = false,
  queued = false,
  busy = false,
  stamp,
  limit = 16,
  refreshTimer,
  epoch = 0;
let pendingTarget,
  currentRequest = 0;
const send = connect(windowId, onClients, continueChat);
const request = (payload) => send(client?.id, payload);
await context.follow().catch(report);

function paintControls() {
  const stop = active && Boolean(taskId);
  $("submit").replaceChildren(icon(stop ? "stop" : "send"));
  label($("submit"), t(stop ? "stop" : "send"));
  $("submit").disabled = busy || queued;
  $("add").disabled = busy;
  $("model").disabled = busy;
  $("new").disabled = busy;
  $("history").disabled = busy;
  $("desktop").disabled = busy;
  prompt.placeholder = t(taskId ? "followup" : "ask");
  $("device-name").textContent = client?.name || t("offline");
  $("dot").classList.toggle("online", Boolean(client));
  $("composer").setAttribute("aria-busy", String(busy));
}
function resize() {
  prompt.style.height = "auto";
  prompt.style.height = prompt.scrollHeight + "px";
}
function showMain(which) {
  for (const id of ["conversation", "history-view", "home"]) $(id).hidden = id !== which;
  $("composer").hidden = which === "history-view";
  if (!$("composer").hidden) resize();
  main.scrollTop = which === "conversation" ? main.scrollHeight : 0;
}
function historyRows(items) {
  return items.map((task) => {
    const row = button(task.title, () => switchChat(task.taskId));
    row.className = "chat-row";
    row.replaceChildren(node("span", "", task.title), node("time", "", when(task.updatedAt)));
    return row;
  });
}
function paintHistory() {
  $("recents").hidden = !history.length;
  $("recent-list").replaceChildren(...historyRows(history.slice(0, 3)));
  const query = $("search-history").value.toLowerCase().trim();
  const rows = historyRows(history.filter((item) => item.title.toLowerCase().includes(query)));
  $("history-list").replaceChildren(...(rows.length ? rows : [node("div", "empty", t("no_history"))]));
}
async function loadHistory() {
  if (!client) return;
  const id = client.id;
  const result = await request({ action: "list" });
  if (id !== client?.id) return;
  history = result.tasks;
  paintHistory();
  if (!taskId) model.use(result.model);
}
function schedule() {
  clearTimeout(refreshTimer);
  if (!client || document.hidden) return;
  refreshTimer = setTimeout(refresh, active || queued ? 900 : taskId ? 5200 : 15000);
}
function paintDetail(data, prepend) {
  if (data.missing) {
    const previous = draftKey(endpointId, taskId);
    switchChat(undefined);
    drafts.delete(previous);
    history = history.filter((item) => draftKey(endpointId, item.taskId) !== previous);
    paintHistory();
    notify(t("chat_removed"));
    return;
  }
  const bottom = main.scrollHeight - main.clientHeight - main.scrollTop < 55;
  const previousHeight = main.scrollHeight;
  active = data.active;
  queued = Boolean(data.queuePosition);
  model.use(data.model, data.profileId, data.thinkingLevel);
  if (!data.unchanged) {
    stamp = data.stamp;
    if (JSON.stringify(messages) !== JSON.stringify(data.messages)) {
      messages = data.messages;
      renderTranscript($("messages"), messages, (source) => request({ action: "locate", source }), checks);
    }
    $("earlier").hidden = !data.more || data.limited || limit >= 100;
  }
  const status = $("progress");
  status.classList.toggle("wait", !data.partial);
  status.textContent = queued
    ? t("queued", data.queuePosition)
    : data.queueFailed
      ? t("failed")
      : data.pendingQuestion
        ? t("pending")
        : data.partial ||
          (active ? t("working") : data.status === "failed" ? t("failed") : data.limited ? t("limited") : "");
  if (prepend) main.scrollTop += main.scrollHeight - previousHeight;
  else if (bottom) main.scrollTop = main.scrollHeight;
  paintControls();
}
async function refresh(prepend = false) {
  clearTimeout(refreshTimer);
  if (!client || busy || document.hidden) return;
  const seq = ++currentRequest;
  const generation = epoch;
  try {
    if (!taskId || !$("history-view").hidden) return await loadHistory();
    const detail = await request({ action: "detail", taskId, limit, stamp });
    if (seq === currentRequest && generation === epoch) paintDetail(detail, prepend);
  } catch (error) {
    if (generation === epoch && seq === currentRequest) report(error);
  } finally {
    if (seq === currentRequest) schedule();
  }
}
function getModels() {
  if (!client) return;
  const generation = epoch;
  request({ action: "models" })
    .then((data) => {
      if (generation === epoch) model.load(data);
    })
    .catch(report);
}
function remember() {
  return chrome.storage.session.set({ [sessionKey]: { id: endpointId, taskId } }).catch(report);
}
function draftKey(id, task) {
  return (id || "") + ":" + (task || "new");
}
function switchChat(next, endpoint = client, reset = false) {
  if (busy) return;
  const changing = endpoint && endpointId && endpoint.id !== endpointId;
  if (changing || taskId !== next || reset) {
    notify();
    const oldKey = draftKey(endpointId, taskId);
    if (!reset || taskId !== next || changing) {
      const page = context.snapshot();
      if (prompt.value || files.length || page) drafts.set(oldKey, { text: prompt.value, files, page });
      else drafts.delete(oldKey);
    } else drafts.delete(oldKey);
    if (changing) {
      history = [];
      paintHistory();
    }
    client = endpoint;
    if (endpoint) endpointId = endpoint.id;
    taskId = next;
    const draft = drafts.get(draftKey(endpointId, next));
    prompt.value = draft?.text ?? "";
    files = draft?.files ?? [];
    context.restore(draft?.page);
    paintFiles();
    resize();
    checks.clear();
    messages = [];
    $("messages").replaceChildren();
    $("progress").textContent = "";
    $("earlier").hidden = true;
    active = false;
    queued = false;
    limit = 16;
    stamp = undefined;
    epoch++;
    currentRequest++;
    void remember();
    model.reset();
    getModels();
  }
  showMain(next ? "conversation" : "home");
  paintControls();
  void refresh();
  prompt.focus();
}
function continueChat(target) {
  const found = clients.find((c) => c.id === target.id);
  if (!found || busy) {
    pendingTarget = target;
    return;
  }
  pendingTarget = undefined;
  switchChat(target.taskId, found, !target.taskId);
}
function selectClient(next) {
  if (busy || !next) return;
  pendingTarget = undefined;
  if (next.id !== endpointId) switchChat(undefined, next);
}
function onClients(next, warning) {
  if (warning) notify(warning);
  clients = next;
  // Only pick a default before the first connection. If the active backend
  // drops, keep this draft offline until it returns or a user switches.
  const available = endpointId ? clients.find((c) => c.id === endpointId) : clients[0];
  if (client?.id !== available?.id) {
    client = available;
    epoch++;
    currentRequest++;
    clearTimeout(refreshTimer);
    paintControls();
    if (client) {
      endpointId = client.id;
      void remember();
      getModels();
      void refresh();
    }
  } else if (available && client.name !== available.name) {
    client = available;
    paintControls();
  }
  if (pendingTarget) continueChat(pendingTarget);
}
function chooseDevice(anchor) {
  show(anchor, [
    t("device"),
    ...clients.map((item) => [item.name, () => selectClient(item), item.id === client?.id]),
    [t("connections"), () => chrome.runtime.openOptionsPage().catch(report)]
  ]);
}
function options() {
  const theme = document.documentElement.dataset.theme;
  show($("more"), [
    [t("choose_tabs"), () => context.open().catch(report)],
    [t("follow_tab"), () => context.follow().catch(report), context.following],
    [t("connections"), () => chrome.runtime.openOptionsPage().catch(report)],
    t("appearance"),
    ...["system", "light", "dark"].map((value) => [
      t(value),
      () => {
        document.documentElement.dataset.theme = value;
        chrome.storage.local.set({ appearance: value }).catch(report);
      },
      theme === value
    ])
  ]);
}

function paintFiles() {
  $("chips").hidden = !files.length;
  $("chips").replaceChildren(
    ...files.map((file) => {
      const chip = button(t("remove") + " " + file.name, () => {
        files = files.filter((f) => file !== f);
        paintFiles();
      });
      chip.replaceChildren(node("span", "truncate", file.name), icon("x"));
      return chip;
    })
  );
}
function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, data: reader.result.split(",")[1] });
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
async function submit() {
  if (busy || queued) return;
  if (!client) return notify(t("disconnected"));
  const question = prompt.value.trim();
  if (!active && !question) return prompt.focus();
  notify();
  busy = true;
  currentRequest++;
  paintControls();
  const endpoint = client.id;
  try {
    if (active) {
      await send(endpoint, { action: "stop", operationId: crypto.randomUUID(), taskId });
      return;
    }
    const submittedFiles = files;
    const [pages, uploads] = await Promise.all([
      context.capture(),
      Promise.all(submittedFiles.map(readFile))
    ]);
    if (!taskId) {
      const first = pages[0];
      const page = first && {
        tabId: first.tabId,
        title: first.title,
        url: first.url,
        icon: await savedIcon(first.url)
      };
      const created = await send(endpoint, {
        action: "create",
        operationId: crypto.randomUUID(),
        question,
        page
      });
      taskId = created.taskId;
      drafts.delete(draftKey(endpointId, undefined));
      await remember();
      showMain("conversation");
    }
    const result = await send(endpoint, {
      action: "send",
      taskId,
      question,
      pages,
      files: uploads,
      operationId: crypto.randomUUID(),
      ...model.values()
    });
    if (result.status === "failed") throw Error(t("launch_failed"));
    if (result.status === "duplicate") throw Error(t("duplicate"));
    if (result.status === "paused") throw Error(t("paused"));
    queued = result.status === "queued";
    active = !queued;
    model.accepted();
    stamp = undefined;
    if (prompt.value.trim() === question) prompt.value = "";
    resize();
    files = files.filter((file) => !submittedFiles.includes(file));
    paintFiles();
    $("messages").append(node("div", "user", question));
    $("progress").textContent = queued ? t("queued", result.queuePosition ?? 1) : t("working");
    main.scrollTop = main.scrollHeight;
    if (pages.some((p) => p.truncated)) notify(t("shortened"));
  } catch (error) {
    report(error);
  } finally {
    busy = false;
    paintControls();
    if (pendingTarget) continueChat(pendingTarget);
    void refresh();
  }
}
$("files").onchange = () => {
  const added = [...files, ...$("files").files];
  $("files").value = "";
  if (added.length > 5 || added.reduce((n, f) => n + f.size, 0) > 2 * 1024 * 1024)
    return notify(t("files_limit"));
  files = added;
  paintFiles();
};
$("composer").onsubmit = (e) => {
  e.preventDefault();
  void submit();
};
prompt.oninput = resize;
prompt.onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    if (!active) void submit();
  }
};
$("add").onclick = () =>
  show($("add"), [
    [t("attach"), () => $("files").click()],
    [t("choose_tabs"), () => context.open().catch(report)],
    [t("follow_tab"), () => context.follow().catch(report), context.following]
  ]);
$("new").onclick = () => switchChat(undefined, client, !taskId);
$("desktop").onclick = () => request(taskId ? { action: "open", taskId } : { action: "focus" }).catch(report);
$("connection").onclick = () => chooseDevice($("connection"));
$("brand").onclick = () => chooseDevice($("brand"));
$("more").onclick = options;
$("earlier").onclick = () => {
  limit = Math.min(100, limit + 16);
  stamp = undefined;
  void refresh(true);
};
$("recent-title").onclick = $("history").onclick = () => {
  if (!$("history-view").hidden) return switchChat(taskId);
  showMain("history-view");
  $("search-history").value = "";
  $("search-history").focus();
  paintHistory();
  void refresh();
};
$("close-history").onclick = () => switchChat(taskId);
$("search-history").oninput = paintHistory;
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
  else clearTimeout(refreshTimer);
});
for (const [key, image] of [
  ["summary", "summary"],
  ["todos", "todos"],
  ["compare", "tabs"]
]) {
  const suggest = button(
    t(key),
    () => {
      dismiss();
      prompt.value = t(key);
      resize();
      prompt.focus();
      if (key === "compare") context.open().catch(report);
      else if (!context.count) context.follow().catch(report);
    },
    image
  );
  suggest.append(t(key), icon("fill"));
  $("suggestions").append(suggest);
}
showMain(taskId ? "conversation" : "home");
paintControls();
