import { createWorkBackend, bindWorkRefresh } from "./assets/controllers/work-backend.js";
import { requestErrorMessage } from "./assets/request-error.js";
import { bindConversationScrollback, historyScrollAnchor } from "./assets/controllers/conversation-pages.js";
import { escapeHtml } from "./assets/ui/html.js";
import { ui, localizeShell } from "./assets/ui/language.js";
import { labelShellShortcuts, bindRadioGroupKeys } from "./assets/ui/keyboard-shortcuts.js";
import { installLanguageSettings } from "./assets/controllers/language-settings.js";
import { createMessageEditController } from "./assets/controllers/message-edit.js";
import { createComposerSession } from "./assets/controllers/composer-session.js";
import { createDraftRecovery } from "./assets/controllers/draft-recovery.js";
import { createComposerLayout } from "./assets/controllers/composer-layout.js";
import { createSidebarLayout } from "./assets/sidebar-layout.js";
import { createResponsiveShell } from "./assets/controllers/responsive-shell.js";
import { createSidebarRail } from "./assets/controllers/sidebar-rail.js";
import { createSidebarFold } from "./assets/controllers/sidebar-fold.js";
import { createConversationHistory } from "./assets/controllers/conversation-history.js";
import { visibleDialog } from "./assets/ui/modal.js";
import { installSelectMenus } from "./assets/ui/select-menu.js";
import { installDesktopSettings } from "./assets/controllers/desktop-settings.js";
import { installDesktopUpdates } from "./assets/controllers/desktop-updates.js";
import { createArtifactController } from "./assets/controllers/artifact-controller.js";
import { createConversationView } from "./assets/controllers/conversation-view.js";
import { createSubagentConversation } from "./assets/controllers/subagent-conversation.js";
import { createConversationLayout } from "./assets/controllers/conversation-layout.js";
import { installUserText } from "./assets/controllers/conversation-user-text.js";
import { createConnectionController } from "./assets/controllers/connection-controller.js";
import { revealScrollbarsWhileScrolling } from "./assets/ui/scrollbars.js";
import { createTaskNotifications } from "./assets/controllers/task-notifications.js";
import { createSessionAttention } from "./assets/controllers/session-attention.js";
import { createComputers, LOCAL } from "./assets/controllers/computers.js";
import { createRailDock } from "./assets/controllers/rail-dock.js";
import { computerIcon } from "./assets/ui/computer-usage.js";
import { createComputerTabs } from "./assets/controllers/computer-tabs.js";
import { setRemoteComputer } from "./assets/ui/remote-computer.js";
import { createBackendConnection } from "./assets/controllers/backend-connection.js";
import { createProjectController } from "./assets/controllers/project-controller.js";
import { createBrowserSessions } from "./assets/controllers/browser-sessions.js";
import { createConversationMenu } from "./assets/controllers/conversation-menu.js";
import { createConversationOperations } from "./assets/controllers/conversation-operations.js";
import { createConversationReadState, conversationTaskId } from "./assets/conversation-actions.js";
import { createEntryController } from "./assets/controllers/entry-controller.js";
import { createProjectTrustPrompt } from "./assets/controllers/project-trust-prompt.js";
import { createRequirementPanel } from "./assets/controllers/requirement-panel.js";
import { createRunControl } from "./assets/controllers/run-control.js";
import { createBackgroundJobs } from "./assets/controllers/background-jobs.js";
import { createWindowWatch } from "./assets/context-window-progress.js";
import { configureLinkPreviews } from "./assets/link-previews.js";
import { createNewSessionView } from "./assets/controllers/new-session.js";
import { createFirstUseView } from "./assets/controllers/first-use.js";
import { createAddProjectController } from "./assets/controllers/add-project.js";
import { createProjectClones } from "./assets/controllers/project-clones.js";
import { createHumanQuestions } from "./assets/human-questions.js";
import { installComputerUse } from "./assets/controllers/computer-use.js";
import { installCodeBlockActions } from "./assets/ui/code-blocks.js";
import { installGenuiBlocks } from "./assets/ui/genui-blocks.js";
import { installSelectionGlide, installMotion } from "./assets/ui/motion.js";
import { createComposerMenu } from "./assets/controllers/composer-menu.js";

import { showToast } from "./assets/ui/toast.js";
import { createBackendFiles } from "./assets/controllers/backend-files.js";
import { createRecentModels } from "./assets/controllers/model-sources.js";
import { createProgramCatalog } from "./assets/controllers/local-programs.js";
import { createComposerModel } from "./assets/controllers/composer-model.js";
import { createComposerAttachments } from "./assets/controllers/composer-attachments.js";
import { createConversationDelivery } from "./assets/controllers/conversation-delivery.js";
import { createObservationSettings } from "./assets/controllers/observation-settings.js";
import { createSessionCatalog } from "./assets/controllers/session-catalog.js";
import { createTaskSearch } from "./assets/controllers/task-search.js";
import { createWorkSessions } from "./assets/controllers/work-sessions.js";
import { bindWorkShortcuts, createWorkView } from "./assets/controllers/work-view.js";
import { conversationTitle, textContent } from "./assets/controllers/work-title.js";
import { agentOffers, createPersonalAgentClient } from "./assets/controllers/personal-agent-client.js";
import { createPersonalAgentView } from "./assets/controllers/personal-agent-view.js";
import { createPersonalAgentPairing } from "./assets/controllers/personal-agent-pairing.js";
import { installPersonalAgentSettings } from "./assets/controllers/personal-agent-settings.js";

revealScrollbarsWhileScrolling();

localizeShell(document.body);
bindRadioGroupKeys(document);
labelShellShortcuts(document.body);

const state = {
  online: true,
  get modelConfigured() {
    return composerModel.configured;
  },
  get model() {
    return composerModel.model;
  },
  get defaultModel() {
    return composerModel.defaultModel;
  },
  tasks: [],
  projects: [],
  collapsedProjects: new Set(),
  collapsedSessions: new Set(),
  selected: null,
  detail: null,
  localMessages: [],
  submittingTaskId: null,
  composingNew: false,
  /** The computer being entered had no project when it was last seen. */
  opensEmpty: false,
  attachments: [],
  workspacePath: null,
  workspaceRoot: null,
  workspaceLabel: null,
  executionHistoryOpen: new Map()
};
let observation;
/** The personal Agent's conversation, which a work conversation replaces in the main column. */
let personalAgentView;
let subagentConversation;
/** The computers beside the collapsed sidebar, once the page has drawn them. */
let railDock;
let initialized = false;
const $ = (selector) => document.querySelector(selector);
createComposerLayout($("#composer-input"));
createSidebarLayout($(".app-layout"), $(".conversation-sidebar"), $("#sidebar-divider"));
const sidebarFold = createSidebarFold({
  sidebar: $("#conversation-sidebar"),
  layout: $(".app-layout"),
  settleRail: () => sidebarRail.refresh()
});
const responsiveShell = createResponsiveShell({
  toggles: [$("#sidebar-toggle")],
  closeButton: $("#sidebar-drawer-close"),
  sidebar: $("#conversation-sidebar"),
  fold: sidebarFold.fold
});
const sidebarRail = createSidebarRail({ sidebar: $("#conversation-sidebar") });
const conversationHistory = createConversationHistory({
  back: $("#history-back"),
  forward: $("#history-forward"),
  exists: (taskId) => state.tasks.some((task) => task.taskId === taskId),
  open: openConversation
});
/** Search, history, notifications and settings open a conversation: its project unfolds to show it. */
function openConversation(taskId) {
  const task = state.tasks.find((entry) => entry.taskId === taskId);
  if (entryController.state().mode !== "work") entryController.setMode("work");
  if (task) projectController.selectTask(task, { reveal: true });
  selectConversation(taskId);
}
let draftStorage;
let browserSessionStorage;
try {
  draftStorage = window.localStorage;
  // eslint-disable-next-line no-restricted-syntax -- the localStorage getter throws SecurityError when the browser blocks storage, and every reader below treats draftStorage as optional
} catch {
  /* storage may be disabled */
}
try {
  browserSessionStorage = window.sessionStorage;
  // eslint-disable-next-line no-restricted-syntax -- the sessionStorage getter throws when storage is blocked; the management client then keeps sessions in memory
} catch {
  /* storage may be disabled */
}
const conversationReadState = createConversationReadState(draftStorage);
const entryController = createEntryController({
  root: $(".app-layout"),
  storage: draftStorage,
  onChange: (next) => {
    observation?.applyEntry(next);
    railDock?.sync();
    subagentConversation?.sync();
    if (next.mode !== "work") return;
    requirementPanel.render();
    seeSelected();
  }
});
// The collapsed rail shows only the entry in use; pressed, it swaps to the other.
for (const button of document.querySelectorAll("[data-entry-mode]"))
  button.addEventListener("click", () => {
    const mode = button.dataset.entryMode;
    const again = sidebarRail.isRail() && entryController.state().mode === mode;
    entryController.setMode(again ? (mode === "work" ? "observe" : "work") : mode);
  });
$(".entry-switch")?.addEventListener("keydown", (event) => {
  if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
  event.preventDefault();
  const next = entryController.state().mode === "work" ? "observe" : "work";
  entryController.setMode(next);
  $(`[data-entry-mode="${next}"]`)?.focus();
});
for (const button of document.querySelectorAll("[data-observe-view]"))
  button.addEventListener("click", () => entryController.setObserveView(button.dataset.observeView));
const initialConversationTaskId = conversationTaskId(location.href);
let backendConnection;
/**
 * A result that arrives while the person is away from its session marks the
 * session unseen. Coming back to the window, or to 工作, with that session open
 * counts as seeing it; a session they marked unread themselves stays marked.
 */
const unseenWhileAway = new Set();
let openingDispatch = false;
function showingParent() {
  // Selecting the data source of a dispatch also runs the normal session
  // selection and sidebar callbacks, before the child has taken over the pane.
  return !openingDispatch && !state.subagent && !state.personalAgentOpen;
}
function markRead(taskId) {
  if (!showingParent()) return false;
  unseenWhileAway.delete(taskId);
  if (!conversationReadState.isUnread(taskId)) return false;
  conversationReadState.setUnread(taskId, false);
  return true;
}
function isViewing(taskId) {
  return (
    taskId === state.selected &&
    showingParent() &&
    entryController.state().mode === "work" &&
    $("#settings-entry").hidden &&
    document.visibilityState === "visible" &&
    document.hasFocus()
  );
}
function seeSelected() {
  const taskId = state.selected;
  if (!initialized || !unseenWhileAway.has(taskId) || !isViewing(taskId)) return;
  if (markRead(taskId)) workView.renderConversationList();
}
function markUnseen(taskId) {
  unseenWhileAway.add(taskId);
  conversationReadState.setUnread(taskId, true);
}
/** A notice about the computer on screen; clicking it comes back to that computer. */
const notify =
  window.formicandDesktop?.notify &&
  ((notice) =>
    window.formicandDesktop.notify(
      computers.isLocal() ? notice : { ...notice, computer: computers.shown().id }
    ));
const taskNotifications = createTaskNotifications({ notify, isViewing, markUnseen });
window.addEventListener("focus", seeSelected);
document.addEventListener("visibilitychange", seeSelected);
const sessionAttention = createSessionAttention({
  sidebar: $("#conversation-sidebar"),
  state,
  isUnread: (taskId) => conversationReadState.isUnread(taskId),
  desktop: window.formicandDesktop,
  elsewhere: () => computers.list().filter((computer) => !computer.shown)
});
// Work and Observe share the desktop host's selected backend, session and catalog stream.
const {
  management,
  api,
  reach,
  transportHeaders,
  isStreaming: catalogIsStreaming
} = createWorkBackend({
  browserSessionStorage,
  showToast,
  getCatalog: () => catalog,
  connectionChanged: (value) => backendConnection?.apply(value),
  backendReplaced: () => void enterReplaced(),
  updateSendButton,
  localChanged: () => observation.data.changed()
});

const personalAgentClient = createPersonalAgentClient();
/** This computer and the others paired with the same Queen; the page works in one of them at a time. */
const computers = createComputers({
  storage: draftStorage,
  reach,
  transportHeaders,
  current: () =>
    state.projectsLoaded
      ? { backendId: management.state().backendId, projects: state.projects, tasks: state.tasks }
      : undefined,
  isUnread: (taskId) => conversationReadState.isUnread(taskId),
  createNotices: (id) =>
    createTaskNotifications({
      // Another computer tells its own owner; from here a dot is enough.
      notify: id === LOCAL ? window.formicandDesktop?.notify : undefined,
      markUnseen(taskId) {
        markUnseen(taskId);
        computers.refresh();
      }
    }),
  canLeave,
  enter: enterComputer,
  localSystem: { darwin: "macos", win32: "windows", linux: "linux" }[
    document.documentElement.dataset.desktopPlatform
  ],
  readSystem: async (id) =>
    agentOffers(personalAgentView.version().agentStatus, "device-resources")
      ? (await personalAgentClient.request(`/devices/${encodeURIComponent(id)}/resources`)).system
      : undefined,
  showToast
});
const backendFiles = createBackendFiles(management, showToast);
window.addEventListener(
  "unload",
  () => {
    backendFiles.clear();
    observation?.dispose();
    computers.dispose();
    management.stop();
  },
  { once: true }
);
window.addEventListener("pagehide", () => management.stop());
window.addEventListener("pageshow", (event) => {
  if (event.persisted && initialized)
    void bootBackend().catch((error) => showToast(requestErrorMessage(error)));
});

const composerSession = createComposerSession({
  input: $("#composer-input"),
  storage: draftStorage,
  getAttachments: () => state.attachments,
  setAttachments: (files) => composerAttachments.setDraft(files),
  onError: showToast,
  onPersist: () => window.formicandDesktop?.saveComposerDrafts?.()
});
await composerSession.ready;
const composerAttachments = createComposerAttachments({
  $,
  state,
  openUpload: (id, name) => artifacts.openUpload(id, name),
  onFilesChanged: () => artifacts.updateUploads(),
  upload: (file, options) => management.upload(file, options),
  hydrate: (root) => backendFiles.hydrateImages(root),
  // Only the backend on this computer can read a file where it is; another one is sent a copy.
  getBackendId: () => (computers.isLocal() ? management.state().backendId : null),
  mediaUrl: (path) => backendFiles.mediaUrl(path),
  session: () => composerSession,
  beginNextDraft: () => delivery.beginNextDraft(),
  updateSendButton,
  showToast
});
/** The project the draft belongs to: the open session's, or the one chosen for a new session. */
function composerProjectId() {
  if (state.selected) {
    const task =
      state.detail?.task?.taskId === state.selected
        ? state.detail.task
        : state.tasks.find((entry) => entry.taskId === state.selected);
    return task?.projectId || undefined;
  }
  // A new draft goes where sending it would put it: the chosen project, else the first one.
  if (state.selectedProjectId === null && state.composingNew) return undefined;
  return state.selectedProjectId || state.projects?.[0]?.projectId || undefined;
}
const composerMenu = createComposerMenu({
  input: $("#composer-input"),
  container: $(".composer"),
  api,
  getProjectId: composerProjectId,
  commands: [
    {
      name: "compact",
      icon: "refresh",
      description: ui("换一个上下文窗口"),
      run: () => void delivery.compactConversation()
    },
    {
      name: "reload",
      icon: "rotate",
      description: ui("重新读取技能、MCP、Agent、记忆和 AGENTS.md，下一轮生效"),
      run: () => void delivery.reloadConversation()
    }
  ],
  onError: showToast
});
const trustPrompt = createProjectTrustPrompt({ api, getProjectId: composerProjectId, showToast });
const messageEdit = createMessageEditController({
  composerSession,
  input: $("#composer-input"),
  getState: () => state,
  isBusy: () =>
    Boolean(delivery.currentSubmission() || composerAttachments.busy || delivery.isTaskStopping()),
  api,
  onError: showToast,
  onChange: () => {
    workView.renderAll();
    updateSendButton();
  },
  onSubmit: () => delivery.submitMessageEdit(),
  referencesOf: (text) => delivery.draftReferences(text),
  onAccepted: async (taskId, run) => {
    if (state.selected === taskId) {
      state.localMessages = [];
      await loadDetail(taskId);
      if (run.status !== "failed") connectEventStream(taskId);
    }
    await refresh();
  }
});
state.selected = initialConversationTaskId || composerSession.activeTask;
state.composingNew = !initialConversationTaskId && composerSession.hasNewDraft;
state.selectedProjectId = composerSession.activeProject;
window.addEventListener("pagehide", () => composerSession.save());
const humanQuestions = createHumanQuestions($("#human-questions"), {
  onError: showToast,
  // An MCP card's secrets go beside the answer, never in it.
  agentModels: () => ({ api, programs, recent, identity: settingsIdentity, onError: showToast }),
  submit: (taskId, requestId, answer, secrets, parts, agentModel) =>
    humanAction(
      taskId,
      `human/${encodeURIComponent(requestId)}/answer`,
      parts ? { parts } : { answer, secrets, agentModel }
    ),
  resume: (taskId) => humanAction(taskId, "human/resume", {}),
  onEditProposal: (proposal) => observation.openAgentProposal(proposal),
  isCurrent: (taskId) =>
    taskId === state.selected &&
    !state.personalAgentOpen &&
    !state.subagent &&
    !delivery.isTaskStopping(taskId),
  onRetryStop: () => runControl.interrupt()
});
const computerUse = installComputerUse(window.formicandDesktop.computerUse);
const artifacts = createArtifactController({
  hasMedia: backendFiles.hasMedia,
  getBackend: () => management.state().backendId,
  state,
  $,
  api,
  showToast,
  renderRightPanel: () => workView.renderRightPanel(),
  mediaUrl: (path) => backendFiles.mediaUrl(path),
  previewImage: (image) => composerAttachments.previewImage(image),
  readFile: async (path) => (await management.blob(path)).blob,
  getDelivery: () => requirementPanel?.records()
});
const {
  openArtifact,
  closeArtifactDrawer,
  renderArtifactDrawer,
  openPreview,
  canOpenReference,
  openFileReference
} = artifacts;
const requirementPanel = createRequirementPanel({
  isWorkActive: () => entryController.state().mode === "work",
  state,
  $,
  api,
  onCollapse: () => void workView.toggleOutputPane(),
  openArtifact,
  openFiles: artifacts.openFiles,
  openPreview,
  onRendered: () => workView.paintTopbarContext()
});
const conversationView = createConversationView({
  retryDetail: (taskId) => loadDetail(taskId),
  state,
  $,
  textContent,
  openArtifact,
  openFiles: artifacts.openFiles,
  retry: (taskId) => void delivery.retryFailedRequest(taskId),
  retryWindow: (taskId) => (state.selected === taskId ? delivery.compactConversation() : undefined),
  messageEdit,
  edit: (taskId, target) => messageEdit.begin(taskId, target),
  fork: (taskId, messageId) => workSessions.forkConversation(taskId, messageId),
  resolveFile: canOpenReference,
  loadToolDetail: (...args) => subagentConversation.loadToolDetail(...args),
  hydrateImages: (roots) =>
    backendFiles.hydrateImages(roots, state.subagent ? subagentConversation.toolImagePath : undefined)
});
installMotion();
installUserText();
installSelectionGlide();
installCodeBlockActions(document, {
  openFile: (path, line, options) => {
    if (!openFileReference(path, line, options)) showToast(ui("项目里找不到这个文件"));
  }
});
installGenuiBlocks(document);
const runControl = createRunControl({
  state,
  $,
  api,
  showToast,
  onChanged: () => refresh(),
  interruptRun: (taskId) => delivery.stopRound(taskId),
  continueRun: (taskId) => delivery.continuePausedRun(taskId),
  isStopping: (taskId) => delivery.isTaskStopping(taskId),
  isContinuing: (taskId) => delivery.isContinuing(taskId)
});
const backgroundJobs = createBackgroundJobs({ $, state });
const { renderConversation } = conversationView;
const windowWatch = createWindowWatch({
  state,
  loadDetail: (taskId, options) => loadDetail(taskId, options),
  renderList: () => projectController.render()
});
const connection = createConnectionController({
  state,
  renderConversation,
  loadDetail,
  renderRunState: () => {
    runControl.render();
    windowWatch.sync();
    updateSendButton();
  },
  openStream: (path, options) => management.openStream(path, options)
});
const connectEventStream = connection.connect;

const projectClones = createProjectClones({
  api,
  showToast,
  notify,
  getBackendId: () => catalog.backendId,
  onChanged: () => projectController.render(),
  // A finished clone stays where it is; its project just joins the list.
  onCompleted: () => refresh()
});
const browserSessions = createBrowserSessions({
  $,
  state,
  local: () => computers.shown().id === LOCAL,
  showToast
});
const projectController = createProjectController({
  beginBrowserConversation: browserSessions.begin,
  clones: projectClones,
  openAddProject: () => addProjectController.open(),
  state,
  $,
  api,
  storage: draftStorage,
  showToast,
  beginConversation: (projectId) => beginNewConversation(projectId),
  onSelectionChanged: (project) => {
    if (!state.selected) composerSession.activate(null, { projectId: project.projectId });
  },
  isTaskVisible: () => true,
  isUnread: (taskId) => conversationReadState.isUnread(taskId),
  selectConversation: (id) => selectConversation(id),
  openDispatch: (node) => subagentConversation.open(node),
  conversationTitle,
  openTaskMenu: (node, taskId, options) => sessionMenu.open(node, taskId, options),
  quickTaskAction: (action, taskId) => {
    const task = state.tasks.find((entry) => entry.taskId === taskId);
    if (task) void sessionAction(action, taskId, task);
  },
  onRendered: () => {
    // The rail entries read the tree just drawn, also when the window crosses a breakpoint.
    sessionAttention.render();
    // The project list has just been drawn: a draft's project may only be known now.
    void trustPrompt.check();
    if (!sessionMenu.isOpen) return;
    const sidebarList = $("[data-sidebar-scroll]") || $("#project-list");
    const trigger = sidebarList.querySelector(
      `.conversation-item[data-task="${CSS.escape(sessionMenu.taskId)}"]`
    );
    if (trigger) sessionMenu.rebind(trigger);
    else sessionMenu.close();
  },
  getNavigationIdentity: () =>
    JSON.stringify([state.selected, state.selectedProjectId, composerSession.currentToken]),
  onUpdated: () => void refresh()
});
const addProjectController = createAddProjectController({
  api,
  command: (path, options) => (api.command ? api.command(path, options) : api(path, options)),
  showToast,
  onCreated: async (project) => {
    const navigation = () =>
      JSON.stringify([state.selected, state.selectedProjectId, composerSession.currentToken]);
    const before = navigation();
    await refresh();
    // The person moved elsewhere while the catalog loaded: the new project is listed, and they stay put.
    if (navigation() !== before) return;
    projectController.select(project.projectId);
    beginNewConversation(project.projectId);
  },
  onListed: () => refresh(),
  onCloneStarted: (clone) => projectClones.started(clone)
});
configureLinkPreviews((url) => api(`/api/link-preview?url=${encodeURIComponent(url)}`));
const newSession = createNewSessionView({
  state,
  $,
  onSelectProject: (projectId) => beginNewConversation(projectId),
  onSelectTask: openConversation,
  onAddProject: () => projectController.openCreate()
});
const draftRecovery = createDraftRecovery({
  button: $("#recover-drafts"),
  session: composerSession,
  getBackend: () => catalog.backendId,
  getContext: () => catalog.revision,
  getProjects: () => state.projects,
  openDraft: (projectId) => beginNewConversation(projectId)
});
async function humanAction(taskId, action, body) {
  const revision = catalog.revision;
  const current = () =>
    state.selected === taskId && !state.personalAgentOpen && catalog.revision === revision;
  const result = await api(`/api/tasks/${encodeURIComponent(taskId)}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (current()) {
    if (result.request?.status === "answered" && state.detail?.task?.taskId === taskId) {
      state.detail.humanRequests = (state.detail.humanRequests || []).map((request) =>
        request.requestId === result.request.requestId ? result.request : request
      );
      if (result.resume?.status === "error") state.detail.humanResumePending = true;
      humanQuestions.update(state.detail);
    }
    await loadDetail(taskId);
    if (current()) connectEventStream(taskId);
  }
  return result;
}

const backendId = () => management.state().backendId;
const settingsIdentity = () => {
  const current = management.state();
  return current.status === "connected"
    ? JSON.stringify([current.backendId, current.baseUrl, current.pid, current.startedAt])
    : null;
};
const recent = createRecentModels(draftStorage, backendId);
const programs = createProgramCatalog({ api, identity: settingsIdentity, showToast });
const composerModel = createComposerModel({
  recent,
  $,
  api,
  storage: draftStorage,
  selectedTask: () => state.selected,
  composerProjectDirectory: () => {
    const projectId = composerProjectId();
    return state.projects.find((entry) => entry.projectId === projectId)?.projectDirectory || "";
  },
  onReadinessChange: () => {
    if (state.projectsLoaded && !state.selected) workView.renderEmpty();
  },
  updateSendButton
});
function onModelChanged() {
  void composerModel.connectionChanged().then(() => refresh());
}
const workSessions = createWorkSessions({
  $,
  state,
  api,
  composerSession,
  composerModel,
  projectController,
  newOperationId: () => management.newOperationId(),
  currentSubmission: () => delivery.currentSubmission(),
  closeSessionMenu: () => {
    sessionMenu.close();
    composerMenu.close();
    responsiveShell.close({ restoreFocus: false });
  },
  markRead: (taskId) => {
    // Reopening the session already shown (a clicked notification) skips the list repaint.
    if (markRead(taskId) && taskId === state.selected) workView.renderConversationList();
  },
  resetRunControl: () => runControl.reset(),
  resetArtifactTask: artifacts.resetTask,
  resetRequirements: () => requirementPanel.reset(),
  connectEventStream,
  closeStream: () => connection.close(),
  renderConversationList: () => workView.renderConversationList(),
  renderEmpty: () => workView.renderEmpty(),
  loadDetail,
  updateSendButton,
  showToast
});
function beginNewConversation(...args) {
  subagentConversation?.close({ restore: false });
  personalAgentView?.close();
  return workSessions.beginNewConversation(...args);
}
function selectConversation(...args) {
  subagentConversation?.close({ restore: args[0] === state.selected });
  personalAgentView?.close();
  return workSessions.selectConversation(...args);
}
const openTaskSearch = createTaskSearch({
  $,
  tasks: () => state.tasks,
  selectConversation: openConversation
});

subagentConversation = createSubagentConversation({
  state,
  $,
  api,
  view: conversationView,
  selectParent: (taskId) => {
    openingDispatch = true;
    try {
      openConversation(taskId);
    } finally {
      openingDispatch = false;
    }
  },
  onOpen: () => {
    responsiveShell.close({ restoreFocus: false });
    if (artifacts.isOpen()) closeArtifactDrawer();
  },
  renderList: () => projectController.render({ skipRowAnimation: true }),
  updateScrollback: () => updateScrollback(),
  renderParent: (options) => {
    // SSE kept the parent shell up to date while its messages were detached.
    if (showingParent()) workView.renderConversationList();
    const detail = state.detail;
    if (detail?.task?.taskId === state.selected)
      renderConversation(detail.messages || [], detail.task, options);
    updateScrollback();
    seeSelected();
  }
});
createConversationLayout($("#conversation"));
// Interrupting a run discards the step in flight, so the stop key asks first.
$("#stop-button").addEventListener("click", () => void runControl.interrupt());

bindWorkShortcuts({
  $,
  beginNewConversation: (projectId) => {
    if (entryController.state().mode !== "work") entryController.setMode("work");
    return beginNewConversation(projectId);
  },
  openTaskSearch,
  toggleOutputPane: () => workView.toggleOutputPane(),
  artifactDrawerOpen: artifacts.isOpen,
  openFiles: artifacts.openFiles,
  readerShortcut: artifacts.shortcut,
  closeArtifactDrawer
});
const sessionAction = createConversationOperations({
  readState: conversationReadState,
  onReadChange: (taskId) => {
    // A mark the person set by hand is theirs to clear.
    unseenWhileAway.delete(taskId);
    workView.renderConversationList();
  },
  titleFor: conversationTitle,
  api,
  refresh,
  getNavigation: () => ({ taskId: state.selected, token: composerSession.currentToken }),
  onMoved: (task) => {
    projectController.selectTask(task, { reveal: true });
    workView.renderAll();
  },
  openNewConversation: () => beginNewConversation(),
  stop: (taskId) => delivery.stopTask(taskId),
  showToast
});
const sessionMenu = createConversationMenu({
  panel: $("#session-menu"),
  getProjects: () => state.projects || [],
  getTask: (taskId) => state.tasks.find((task) => task.taskId === taskId),
  getContext: () => JSON.stringify([state.selected]),
  isTaskActive: (taskId, task) =>
    ["running", "waiting"].includes(task.status) ||
    (state.detail?.task?.taskId === taskId && state.detail?.runtime?.active),
  isTaskStopping: (taskId) => delivery.isTaskStopping(taskId),
  isUnread: (taskId) => conversationReadState.isUnread(taskId),
  onAction: (action, taskId, task, projectId) => void sessionAction(action, taskId, task, projectId)
});

window.addEventListener("storage", (event) => {
  if (event.key !== "formicand.conversations.unread.v1" && event.key !== null) return;
  conversationReadState.reload();
  workView.renderConversationList();
});
window.addEventListener("popstate", () => {
  const taskId = conversationTaskId(location.href);
  if (!taskId || taskId === state.selected) return;
  if (state.tasks.some((task) => task.taskId === taskId)) selectConversation(taskId);
});
observation = createObservationSettings({
  programs,
  recent,
  $,
  api,
  management,
  computers,
  isOnline: () => state.online,
  snapshot: () => ({ projects: state.projects, tasks: state.tasks }),
  visibleProjects: () => projectController.visibleProjects(),
  entryController,
  onModelChanged,
  beginNewConversation,
  openConversation,
  openOnComputer,
  conversationAction: (action, taskId, task) => sessionAction(action, taskId, task),
  onSettingsClose: () => {
    subagentConversation.sync();
    seeSelected();
  },
  showToast
});
const personalAgentSettings = installPersonalAgentSettings({
  host: observation.settingsPages.host,
  client: personalAgentClient,
  openPairing: () => personalAgentPairing.open(),
  onChanged: () => void personalAgentView.refresh().catch((error) => showToast(error.message)),
  onProfile: (profile) => personalAgentView.setProfile(profile),
  version: () => personalAgentView.version(),
  upgrade: (options) => personalAgentView.upgrade(options),
  computerOf: computers.ofDevice,
  askComputer: computers.ask,
  showToast
});
const personalAgentPairing = createPersonalAgentPairing({
  client: personalAgentClient,
  onPaired: () => {
    void personalAgentView.refresh().catch((error) => showToast(error.message));
    personalAgentSettings.refresh();
  },
  openConversation: () => {
    observation.settingsPages.close({ restoreFocus: false });
    personalAgentView.open();
  }
});
personalAgentView = createPersonalAgentView({
  $,
  client: personalAgentClient,
  layout: $("#app-layout"),
  openPairing: () => personalAgentPairing.open(),
  openSettings: (section) => personalAgentSettings.open(section),
  openAppUpdates: () => observation.settingsPages.host.open("about"),
  onVersion: () => personalAgentSettings.refreshVersion(),
  onDevices: (devices) => {
    personalAgentSettings.setDevices(devices);
    computers.learnSystems();
  },
  computerOf: computers.ofDevice,
  openJobSession: ({ computer, taskId }) => void openOnComputer(computers.ofDevice(computer).id, taskId),
  onOpen: () => {
    state.personalAgentOpen = true;
    subagentConversation.close();
    if (entryController.state().mode !== "work") entryController.setMode("work");
    responsiveShell.close({ restoreFocus: false });
    closeArtifactDrawer();
    workView.renderConversationList();
  },
  onClose: () => {
    state.personalAgentOpen = false;
    // Closing Queen also happens on the way to a new chat or another
    // dispatch. Check what the navigation actually showed once it finishes.
    queueMicrotask(() => {
      workView.renderConversationList();
      seeSelected();
    });
  },
  showToast
});
const firstUse = createFirstUseView({
  state,
  $,
  projectCount: () => projectController.visibleProjects().length,
  onConnectModel: () => void modelSettings.open(),
  onAddProject: () => projectController.openCreate()
});
$("#titlebar-search").addEventListener("click", openTaskSearch);
$("#sidebar-search").addEventListener("click", openTaskSearch);

function refresh(options) {
  return catalog.refresh(options);
}
function loadDetail(taskId, options) {
  return catalog.loadDetail(taskId, options);
}
function updateSendButton() {
  delivery.updateSendButton();
}

const workView = createWorkView({
  browserSessions,
  $,
  state,
  trustPrompt,
  humanQuestions,
  projectController,
  showingParent,
  markRead,
  conversationHistory,
  newSession,
  firstUse,
  requirementPanel,
  renderConversation,
  renderArtifactDrawer,
  updateSendButton,
  reconcileAttachments: artifacts.reconcileAttachments,
  renderRunControl: () => {
    runControl.render();
    windowWatch.sync();
  },
  renderBackgroundJobs: backgroundJobs.render,
  markRendered: (detail) => {
    catalog.markRendered(detail);
    updateScrollback();
  },
  composerModel
});
const { renderConversationList, renderAll, renderEmpty } = workView;
const catalog = createSessionCatalog({
  beginNewConversation,
  captureScrollAnchor: () => historyScrollAnchor($("#conversation")),
  state,
  api,
  composerSession,
  composerModel,
  projectController,
  connection,
  taskNotifications,
  initialConversationTaskId,
  connectedBackend: backendId,
  onLocalProgramChanged: programs.changed,
  adoptArtifactTask: artifacts.adoptTask,
  resetBackendFiles: () => {
    subagentConversation.close({ restore: false });
    computerUse.reset();
    projectClones.reset();
    artifacts.resetTask();
    backendFiles.clear();
  },
  resetRequirements: (taskId) => requirementPanel.reset(taskId),
  onOnline: (online) => backendConnection?.setOnline(online),
  onBackendChanged: () => void draftRecovery.refresh(),
  onCatalogChanged: () => {
    observation.data.changed();
    observation.renderArchived();
  },
  composerHasUnsentContent: () => delivery.composerHasUnsentContent(),
  renderConversationList: () => {
    subagentConversation.sync();
    renderConversationList();
  },
  paintTopbarContext: () => workView.paintTopbarContext(),
  renderAll,
  renderEmpty,
  updateSendButton,
  showToast
});
const updateScrollback = bindConversationScrollback(
  $("#conversation"),
  $("#earlier-conversation"),
  state,
  () => (state.subagent ? subagentConversation.loadEarlier() : catalog.loadEarlier())
);
const delivery = createConversationDelivery({
  browserSessions,
  $,
  state,
  api,
  composerSession,
  composerModel,
  composerMenu,
  getProjectId: composerProjectId,
  lastRoundMessages: conversationView.lastRoundMessages,
  attachments: composerAttachments,
  messageEdit,
  firstUse,
  createTask: workSessions.createTask,
  connectEventStream,
  renderAll,
  refresh,
  loadDetail,
  isBackendReady: () => Boolean(backendConnection?.ready()),
  waiting: () => runControl.waiting(),
  questionStop: (taskId, error) => humanQuestions.stopState(taskId, error),
  openModelSettings: () => modelSettings.open(),
  showToast
});

composerSession.activate(state.selected, { projectId: state.selectedProjectId });
// The page ships the composer read-only: the draft lease and this first
// activation both write the input, so earlier typing would be overwritten.
// Text typed from here on, including while the backend connects, is kept.
$("#composer-input").readOnly = false;
$("#composer-input").removeAttribute("aria-busy");
/**
 * Authorize this page and load its backend.
 *
 * The page can manage another local backend than the one that served it, so
 * nothing is read before the session binds; a refused session or an
 * incompatible protocol leaves the page in an actionable state instead of a
 * half-populated screen.
 */
async function bootBackend() {
  const connected = await management.connect();
  if (connected.status !== "connected") {
    updateSendButton();
    return;
  }
  await loadBackend(connected.backendId);
  await draftRecovery.refresh();
  updateSendButton();
  window.formicandDesktop?.rendererReady?.(connected.backendId);
  if (state.modelConfigured === false && state.selected) void modelSettings.open();
}
/** Show the backend the page has just been bound to. */
async function loadBackend(backendId) {
  // Bind drafts to the backend before the first conversation is activated, or
  // the composer would read the pre-connection namespace.
  catalog.adoptBackendIdentity(backendId);
  // Another computer may be opened while this one answers; then the rest is that one's.
  const here = () => management.state().backendId === backendId;
  void computerUse.refresh();
  await composerModel.refresh();
  if (here() && !state.projectsLoaded) await refresh();
  if (!here()) return;
  observation.settingsPages.setBackend(backendId);
  void projectClones.refresh();
  updateSendButton();
}
/** What the menus list belongs to the backend being left. */
function closeMenus() {
  sessionMenu.close();
  composerMenu.reset();
}
/** The computer on screen now answers with other data, as once its data home was moved: start over with that. */
async function enterReplaced() {
  closeMenus();
  const { status, backendId } = await management.reconnect();
  if (status === "connected") await loadBackend(backendId);
}
/** Leaving a computer ends what the page is still sending to it. */
function canLeave() {
  if (composerAttachments.reading || delivery.submitting()) {
    showToast(
      composerAttachments.reading
        ? ui("附件仍在读取，请稍候再切换电脑")
        : ui("消息仍在发送，请稍候再切换电脑")
    );
    return false;
  }
  return repliesSaved();
}
/** Work in another computer: everything the page shows and asks from here on is that one's. */
async function enterComputer({ computer, baseUrl, seen, taskId, again }) {
  const here = () => management.state().status === "connected" && management.state().baseUrl === baseUrl;
  if (again && here()) return true;
  setRemoteComputer(computer.local ? null : computer);
  if (seen) taskNotifications.snapshot(seen);
  if (again) await management.connect({ baseUrl });
  else {
    // Also without one: a session wanted on a computer that was never reached is not this one's.
    catalog.openOn(taskId ?? null);
    closeMenus();
    state.opensEmpty = seen?.projects.length === 0;
    await management.switchBackend({ baseUrl });
  }
  if (!here()) {
    updateSendButton();
    return false;
  }
  await loadBackend(management.state().backendId);
  seeSelected();
  return here();
}
/** Open a session wherever it is, from a list or a notice that may be about another computer. */
async function openOnComputer(id, taskId) {
  if (!(await computers.show(id, { taskId }))) return;
  if (state.tasks.some((task) => task.taskId === taskId)) openConversation(taskId);
  else showToast(ui("在列表里没找到这个会话"), { tone: "warn" });
}
initialized = true;
void bootBackend().catch((error) => showToast(requestErrorMessage(error)));
bindWorkRefresh({ state, connection, requirementPanel, refresh, loadDetail, catalogIsStreaming });

async function prepareInterfaceClose() {
  if (composerAttachments.reading) {
    showToast(ui("附件仍在读取，请稍候再关闭窗口或更新模型连接"));
    return false;
  }
  const saved = repliesSaved();
  const composerSaved = composerSession.prepareClose();
  return saved && composerSaved;
}
function repliesSaved() {
  const saved = humanQuestions.flushDrafts();
  if (!saved) showToast(ui("人工回复草稿暂时无法保存，请保留当前窗口并稍后重试"));
  return saved;
}
observation.data.start();
backendConnection = createBackendConnection({
  management,
  // Messages keep their drafts; settings, dialogs and a key typed into a request from Queen do not.
  holdsUnsavedText: () =>
    observation.settingsPages.state().open ||
    Boolean(visibleDialog()) ||
    [...document.querySelectorAll("[data-pa-secret]")].some((field) => field.value),
  showToast,
  onReady: async ({ backendId }) => {
    await loadBackend(backendId);
    await refresh();
    // The first connection may have failed; the host waits for this one to call the window usable.
    window.formicandDesktop?.rendererReady?.(backendId);
  }
});
railDock = createRailDock({
  sidebar: $("#conversation-sidebar"),
  rail: sidebarRail,
  computers,
  isWork: () => entryController.state().mode === "work",
  isUnread: (taskId) => conversationReadState.isUnread(taskId),
  openSession: (id, taskId) => void openOnComputer(id, taskId)
});
createComputerTabs({
  root: $("#computer-tabs"),
  topbar: $("#topbar-computer"),
  computers,
  show: computers.show
});
computers.onChange(() => {
  const shown = computers.shown();
  if (!shown.local) setRemoteComputer(shown);
  $("#composer-input").placeholder = shown.local
    ? ui("描述任务，或添加后续要求…")
    : ui("在{name}上继续…").replace("{name}", () => shown.name);
  observation.settingsPages.setComputer(
    computers.many() ? `${computerIcon(shown)}<span>${escapeHtml(shown.name)}</span>` : ""
  );
  sessionAttention.render();
  workView.paintTopbarContext();
  observation.data.changed();
  personalAgentView.computersChanged();
  personalAgentSettings.computersChanged?.();
});
computers.refresh();
personalAgentClient.onComputers(computers.adopt);
window.formicandDesktop?.onPrepareClose(prepareInterfaceClose);
// A clicked system notification leaves settings for the conversation it named.
window.formicandDesktop?.onOpenTask?.(async (taskId, computer = LOCAL) => {
  if (computer === computers.shown().id && !state.tasks.some((task) => task.taskId === taskId))
    await refresh({ afterMutation: true });
  observation.settingsPages.close({ restoreFocus: false });
  void openOnComputer(computer, taskId);
});
// A clicked notice about a finished clone opens a new conversation in its project.
window.formicandDesktop?.onOpenProject?.(async (projectId, computer = LOCAL) => {
  if (!(await computers.show(computer))) return;
  if (!state.projects?.some((project) => project.projectId === projectId)) return;
  observation.settingsPages.close({ restoreFocus: false });
  projectController.select(projectId);
  beginNewConversation(projectId);
});
installLanguageSettings({ prepareClose: prepareInterfaceClose, storage: draftStorage });
installSelectMenus();
installDesktopUpdates({
  host: observation.settingsPages.host,
  // The tasks an update would interrupt are this computer's, whichever the page works in.
  runningTasks: () => (computers.lists(LOCAL)?.tasks ?? []).filter((task) => task.status === "running").length
});
const modelSettings = installDesktopSettings({
  host: observation.settingsPages.host,
  manageAgents: observation.openAgentDirectory,
  showToast,
  api,
  programs,
  recent,
  identity: settingsIdentity,
  onSaved: onModelChanged
});
$("#model-setup-button").addEventListener("click", () => void modelSettings.open());
