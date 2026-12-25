import { connect } from "./sidebar-channel.js";
import { createPageContext } from "./sidebar-context.js";
import { renderFiles } from "./sidebar-files.js";
import { dismiss, show } from "./sidebar-menu.js";
import { modelPicker } from "./sidebar-model.js";
import { renderLive, renderTranscript } from "./sidebar-messages.js";
import { paintProgress, setupProgress } from "./sidebar-progress.js";
import { preparePages } from "./sidebar-pages.js";
import { loadConversation, saveConversation } from "./sidebar-session.js";
import { $, button, icon, label, node, notify, report, savedIcon, setup, t, when } from "./sidebar-ui.js";

setup();
setupProgress();
const { id: windowId } = await chrome.windows.getCurrent();
// A standalone sidebar.html tab has its own identity. Chrome's side panel follows the active page.
const ownTab = await chrome.tabs.getCurrent();
const ownTabId = ownTab?.id;
const { appearance } = await chrome.storage.local.get("appearance");
document.documentElement.dataset.theme = appearance || "system";
const context = createPageContext(windowId);
const model = modelPicker();
const main = document.querySelector("main");
const prompt = $("prompt");
const checks = new Map();
const drafts = new Map();
let activeTabId = ownTabId || (await chrome.tabs.query({ active: true, windowId }))[0]?.id;
let viewTabId = activeTabId;
// A new standalone tab continues the chat of the page it was opened from.
const initial =
  (await loadConversation(activeTabId)) ??
  (ownTab?.openerTabId === undefined ? undefined : await loadConversation(ownTab.openerTabId));
let taskId = initial?.taskId,
  endpointId = initial?.id;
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
  cursor,
  partial = "",
  frame,
  epoch = 0;
let pendingTarget,
  tabSeq = 0,
  currentRequest = 0;
const send = connect(ownTabId ? { windowId, tabId: ownTabId } : { windowId }, onClients, continueChat);
const request = (payload) => send(client?.id, payload);
await context.follow().catch(report);

function paintControls() {
  const stop = active && Boolean(taskId);
  $("submit").replaceChildren(icon(stop ? "stop" : "send"));
  label($("submit"), t(stop ? "stop" : "send"));
  $("submit").disabled = busy || queued || !client || viewTabId !== activeTabId;
  $("add").disabled = busy;
  for (const remove of $("chips").querySelectorAll("button")) remove.disabled = busy;
  $("model").disabled = busy;
  $("new").disabled = busy;
  $("history").disabled = busy;
  $("desktop").hidden = !client;
  $("desktop").disabled = busy;
  prompt.placeholder = t(taskId ? "followup" : "ask");
  $("composer").setAttribute("aria-busy", String(busy));
}
function showMain(which) {
  for (const id of ["conversation", "history-view", "home"]) $(id).hidden = id !== which;
  $("composer").hidden = which === "history-view";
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
  const generation = epoch;
  const result = await request({ action: "list" });
  if (id !== client?.id || generation !== epoch) return;
  history = result.tasks;
  paintHistory();
  if (!taskId) model.use(result.model);
}
function schedule() {
  clearTimeout(refreshTimer);
  if (!client || document.hidden) return;
  refreshTimer = setTimeout(refresh, cursor ? 40 : active ? 200 : queued ? 900 : taskId ? 1000 : 15000);
}
function clearStream() {
  if (frame) cancelAnimationFrame(frame);
  frame = undefined;
  partial = "";
  cursor = undefined;
  $("progress").replaceChildren();
}
function nearBottom() {
  return main.scrollHeight - main.clientHeight - main.scrollTop < 55;
}
function appendDelta(data) {
  cursor = data.cursor;
  partial = (partial + data.delta).slice(0, 60000);
  if (frame) cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    frame = undefined;
    const bottom = nearBottom();
    renderLive($("messages"), messages, partial, checks);
    const phase = $("progress").querySelector(".phase");
    if (phase && data.phase && phase.textContent !== t(data.phase))
      phase.title = phase.textContent = t(data.phase);
    if (bottom) main.scrollTop = main.scrollHeight;
  });
}
function paintDetail(data, prepend) {
  if (data.missing) {
    const previous = draftKey(endpointId, taskId, viewTabId);
    switchChat(undefined);
    drafts.delete(previous);
    history = history.filter((item) => draftKey(endpointId, item.taskId, viewTabId) !== previous);
    paintHistory();
    notify(t("chat_removed"));
    return;
  }
  if (data.delta !== undefined) return appendDelta(data);
  if (frame) cancelAnimationFrame(frame);
  cursor = data.cursor;
  const bottom = nearBottom();
  const previousHeight = main.scrollHeight;
  const previousTop = main.scrollTop;
  active = data.active;
  queued = Boolean(data.queuePosition);
  model.use(data.model, data.profileId, data.thinkingLevel);
  let transcriptChanged = false;
  if (!data.unchanged) {
    stamp = data.stamp;
    if (JSON.stringify(messages) !== JSON.stringify(data.messages)) {
      transcriptChanged = true;
      messages = data.messages;
      renderTranscript($("messages"), messages, (source) => request({ action: "locate", source }), checks);
    }
    $("earlier").hidden = !data.more || data.limited || limit >= 100;
  }
  // The recorder may have sealed its deltas before the history reader
  // observes message_end. Keep this reply in place until history catches up.
  const next = data.partial || (active && !transcriptChanged ? partial : "");
  if (transcriptChanged || partial !== next || frame) renderLive($("messages"), messages, next, checks);
  frame = undefined;
  partial = next;
  if (active && !data.pendingQuestion) paintProgress($("progress"), data);
  else
    $("progress").textContent = queued
      ? t("queued", data.queuePosition)
      : data.queueFailed || data.status === "failed"
        ? t("failed")
        : data.pendingQuestion
          ? t("pending")
          : data.status === "paused"
            ? t("paused")
            : data.limited
              ? t("limited")
              : "";
  if (prepend) main.scrollTop = previousTop + main.scrollHeight - previousHeight;
  else main.scrollTop = bottom ? main.scrollHeight : previousTop;
  paintControls();
}
async function refresh(prepend = false) {
  clearTimeout(refreshTimer);
  if (!client || busy || document.hidden) return;
  const seq = ++currentRequest;
  const generation = epoch;
  try {
    if (!taskId || !$("history-view").hidden) return await loadHistory();
    const detail = await request({
      action: "detail",
      taskId,
      limit,
      stamp,
      cursor: prepend ? undefined : cursor
    });
    if (seq === currentRequest && generation === epoch) paintDetail(detail, prepend);
  } catch (error) {
    if (generation === epoch && seq === currentRequest) {
      cursor = undefined;
      report(error);
    }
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
  return saveConversation(viewTabId, endpointId, taskId).catch(report);
}
function draftKey(id, task, tab) {
  return (id || "") + ":" + (task || "new") + ":" + (tab ?? "");
}
function switchView(
  next,
  endpoint = client,
  { tab = viewTabId, clearOld = false, force = false, owner = endpoint?.id } = {}
) {
  if (busy) return false;
  tabSeq++;
  const targetClient = endpoint || undefined;
  const changing = Boolean(owner && endpointId && owner !== endpointId);
  if (changing || taskId !== next || force || targetClient !== client) {
    notify();
    const oldKey = draftKey(endpointId, taskId, viewTabId);
    const page = context.snapshot();
    if (!clearOld && (prompt.value || files.length || page))
      drafts.set(oldKey, { text: prompt.value, files, page });
    else drafts.delete(oldKey);
    if (changing) {
      history = [];
      paintHistory();
    }
    client = targetClient;
    endpointId = owner;
    taskId = next;
    const draft = drafts.get(draftKey(endpointId, next, tab));
    prompt.value = draft?.text ?? "";
    files = draft?.files ?? [];
    viewTabId = tab;
    context.restore(draft?.page);
    paintFiles();
    checks.clear();
    messages = [];
    $("messages").replaceChildren();
    clearStream();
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
  return true;
}
function switchChat(next, endpoint = client, reset = false) {
  switchView(next, endpoint, {
    force: reset || taskId !== next,
    clearOld: Boolean(reset && taskId === next && !(endpoint && endpointId && endpoint.id !== endpointId))
  });
}
function applyTabSaved(saved, tab) {
  // Another desktop (or an offline one) may own this tab's chat: never run it on
  // whichever client happens to be connected now. A blank tab has no such owner.
  const found = clients.find((c) => c.id === saved?.id) ?? (saved?.taskId ? undefined : client || clients[0]);
  switchView(saved?.taskId, found ?? null, { tab, force: true, owner: found?.id ?? saved?.id });
}
async function followActiveTab(tabId) {
  const seq = ++tabSeq;
  activeTabId = tabId;
  paintControls();
  if (busy) return;
  if (tabId === viewTabId) return refresh();
  currentRequest++;
  clearTimeout(refreshTimer);
  const saved = await loadConversation(tabId);
  if (seq !== tabSeq || activeTabId !== tabId) return;
  applyTabSaved(saved, tabId);
}
if (!ownTabId) {
  chrome.tabs.onActivated.addListener((info) => {
    if (info.windowId !== windowId) return;
    void followActiveTab(info.tabId).catch(report);
  });
}
function continueChat(target) {
  if (target) pendingTarget = target;
  if (busy || !pendingTarget) {
    if (!busy && !client && clients.length === 1 && !taskId) {
      // The desktop changed its local data directory. Restore only that backend's own draft.
      switchChat(undefined, clients[0]);
    }
    return;
  }
  const found = clients.find((c) => c.id === pendingTarget.id);
  if (!found) return;
  const { taskId: targetTask, tabId: targetTab } = pendingTarget;
  const tab = ownTabId || (Number.isInteger(targetTab) ? targetTab : activeTabId);
  if (switchView(targetTask, found, { tab, force: true })) pendingTarget = undefined;
  if (!ownTabId && Number.isInteger(targetTab) && targetTab !== activeTabId)
    void chrome.tabs.update(targetTab, { active: true }).catch(async () => {
      // The page closed first. Its view can never become active, so go back.
      if (viewTabId === targetTab) await followActiveTab(activeTabId).catch(report);
      notify(t("page_unavailable"));
    });
}
function onClients(next, warning) {
  const offline = $("offline");
  offline.hidden = next.length > 0;
  offline.textContent = offline.hidden ? "" : warning || t("disconnected");
  clients = next;
  const available = endpointId ? clients.find((c) => c.id === endpointId) : clients[0];
  if (client?.id !== available?.id) {
    client = available;
    cursor = undefined;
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
  }
  continueChat();
}
function options() {
  const theme = document.documentElement.dataset.theme;
  show($("more"), [
    [t("choose_tabs"), () => context.open().catch(report)],
    [t("follow_tab"), () => context.follow().catch(report), context.following],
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

function paintFiles(expanded) {
  renderFiles(
    files,
    (file, keepOpen) => {
      files = files.filter((f) => f !== file);
      paintFiles(keepOpen);
    },
    expanded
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
  if (busy || queued || !client || viewTabId !== activeTabId) return;
  const question = prompt.value.trim();
  if (!active && !question) return prompt.focus();
  notify();
  busy = true;
  currentRequest++;
  paintControls();
  const endpoint = client.id;
  const generation = epoch;
  const submitTab = viewTabId;
  let sendingTask = taskId;
  try {
    if (active) {
      await send(endpoint, { action: "stop", operationId: crypto.randomUUID(), taskId });
      return;
    }
    const submittedFiles = files;
    const modelChoice = model.values();
    const [pages, uploads] = await Promise.all([
      context.capture(),
      Promise.all(submittedFiles.map(readFile))
    ]);
    if (generation !== epoch || submitTab !== activeTabId) return;
    if (!sendingTask) {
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
      sendingTask = created.taskId;
      drafts.delete(draftKey(endpoint, undefined, submitTab));
      // Even if the user switched tabs meanwhile, the new conversation belongs
      // to the tab that started it, never to the tab now on screen.
      if (generation !== epoch) await saveConversation(submitTab, endpoint, sendingTask);
      else {
        taskId = sendingTask;
        await remember();
        showMain("conversation");
      }
    }
    const prepared = await preparePages(pages, async (text) => {
      try {
        return await send(endpoint, { action: "pagePart", taskId: sendingTask, text });
      } catch (error) {
        throw Error(t("page_transfer_failed", error.message), { cause: error });
      }
    });
    const result = await send(endpoint, {
      action: "send",
      taskId: sendingTask,
      question,
      pages: prepared,
      files: uploads,
      operationId: crypto.randomUUID(),
      ...modelChoice
    });
    if (result.status === "failed") throw Error(t("launch_failed"));
    if (result.status === "duplicate") throw Error(t("duplicate"));
    if (result.status === "paused") throw Error(t("paused"));
    // The user moved to another tab or chat while sending: keep that view's draft.
    if (generation !== epoch) return;
    queued = result.status === "queued";
    active = !queued;
    model.accepted();
    stamp = undefined;
    if (prompt.value.trim() === question) prompt.value = "";
    files = files.filter((file) => !submittedFiles.includes(file));
    paintFiles();
    $("messages").append(node("div", "user", question));
    if (queued) $("progress").textContent = t("queued", result.queuePosition ?? 1);
    else paintProgress($("progress"), {});
    main.scrollTop = main.scrollHeight;
  } catch (error) {
    if (generation === epoch) report(error);
  } finally {
    busy = false;
    paintControls();
    if (pendingTarget) continueChat();
    else if (activeTabId !== viewTabId) void followActiveTab(activeTabId).catch(report);
    else void refresh();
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
$("new").onclick = () => switchChat(undefined, client || clients[0], !taskId);
$("desktop").onclick = () => request(taskId ? { action: "open", taskId } : { action: "focus" }).catch(report);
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
  cursor = undefined;
  currentRequest++;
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
