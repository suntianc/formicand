import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { remoteComputer } from "../ui/remote-computer.js";
import { createSettingsPages } from "./settings-pages.js";
import { createSkillSettings } from "./skill-settings.js";
import { createMemorySettings } from "./memory-settings.js";
import { createArchivedConversations } from "./archived-conversations.js";
import { createAgentSettings } from "./agent-settings.js";
import { createMcpSettings } from "./mcp-settings.js";
import { createObserveData } from "./observe-data.js";
import { createObserveOverview } from "./observe-overview.js";
import { createObserveRuns } from "./observe-runs.js";
import { createObserveSidebar } from "./observe-sidebar.js";
import { createObserveRequirements } from "./observe-requirements.js";

export function createObservationSettings({
  $,
  api,
  management,
  isOnline,
  snapshot,
  visibleProjects,
  entryController,
  onModelChanged,
  beginNewConversation,
  openConversation,
  conversationAction,
  onSettingsClose,
  showToast
}) {
  const observeData = createObserveData({
    local: {
      get origin() {
        return management.state().baseUrl || location.origin;
      },
      get name() {
        return remoteComputer()?.name ?? ui("本机");
      },
      role: "internal",
      status: () => {
        // The same "online" flag the page's offline banner uses: a catalog read
        // that could not reach the backend means the local node is offline even
        // while the management client still reports its old session.
        if (!isOnline()) return "offline";
        const status = management.state().status;
        if (status === "connected") return "online";
        if (status === "connecting" || status === "idle") return "connecting";
        if (status === "unauthorized") return "unauthorized";
        return "offline";
      },
      snapshot,
      request: (path, options) => management.request(path, options)
    }
  });
  const settingsPages = createSettingsPages({
    root: $("#settings-entry"),
    app: $("#app-layout"),
    onClose: onSettingsClose
  });
  const identity = () => management.state().backendId;
  const agentSettings = createAgentSettings({
    panel: $('[data-settings-panel="agents"]'),
    identity,
    api,
    projects: visibleProjects,
    onSection: settingsPages.onSection,
    showToast,
    // Main's model and effort are chosen here: the composer re-reads what the next turn uses.
    onBuiltinSaved: onModelChanged,
    // Main drafts the definition in a conversation and asks before it saves anything.
    askMain: () => {
      settingsPages.close();
      beginNewConversation();
      const input = $("#composer-input");
      input.value = ui("帮我创建一个 Agent：");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  });
  function openAgentProposal(proposal) {
    agentSettings.openProposal(proposal);
    settingsPages.open("agents");
  }
  createSkillSettings({
    panel: $('[data-settings-panel="skills"]'),
    identity,
    api,
    projects: visibleProjects,
    onSection: settingsPages.onSection,
    showToast
  });
  createMcpSettings({
    panel: $('[data-settings-panel="mcp"]'),
    identity,
    api,
    onSection: settingsPages.onSection,
    showToast
  });
  createMemorySettings({
    panel: $('[data-settings-panel="memory"]'),
    identity,
    api,
    projects: visibleProjects,
    onSection: settingsPages.onSection,
    showToast
  });
  const archivedConversations = createArchivedConversations({
    panel: $('[data-settings-panel="archived"]'),
    tasks: () => snapshot().tasks,
    projects: () => snapshot().projects,
    onSection: settingsPages.onSection,
    // Opening leaves settings for the conversation; it stays archived.
    openConversation: (taskId) => {
      settingsPages.close();
      openConversation(taskId);
    },
    act: conversationAction
  });
  const observeSidebar = createObserveSidebar({
    root: $(".observe-nav"),
    pane: $("#observe-entry"),
    data: observeData
  });
  /**
   * The observation requirement view reads through the same port: the list, its
   * phase tabs and the detail are one read-only view of the selected backend.
   */
  const observeRequirements = createObserveRequirements({
    pane: $("#observe-entry"),
    detail: $("#observe-detail"),
    layout: $(".app-layout"),
    data: observeData,
    showToast
  });
  observeRequirements.applyEntry(entryController.state());
  const observeRuns = createObserveRuns({
    root: $('[data-observe-panel="runs"]'),
    header: $("[data-observe-runs-controls]"),
    data: observeData
  });
  const observeOverview = createObserveOverview({
    root: $('[data-observe-panel="overview"]'),
    data: observeData,
    onOpenView: (view) => entryController.setObserveView(view)
  });
  const observePane = $("#observe-entry");
  const refreshButton = $("[data-observe-refresh]");
  refreshButton.innerHTML = icon("refresh");
  const refreshView = () => {
    const view = entryController.state().observeView;
    if (view === "overview") observeOverview.refresh({ force: true });
    if (view === "runs") observeRuns.render();
    if (view === "requirements") void observeRequirements.refresh({ force: true });
  };
  function visitTask(event) {
    const button = event.target.closest("[data-observe-conversation]");
    if (button) openConversation(button.dataset.observeConversation);
  }
  observePane.addEventListener("click", visitTask);
  refreshButton.addEventListener("click", refreshView);
  observeOverview.applyEntry(entryController.state());
  observeData.subscribe(() => {
    observeSidebar.render();
    settingsPages.refresh();
  });
  return {
    data: observeData,
    settingsPages,
    applyEntry(next) {
      observeOverview.applyEntry(next);
      observeRequirements.applyEntry(next);
    },
    openAgentProposal,
    /** The conversation list changed: an open archive page follows it. */
    renderArchived: archivedConversations.render,
    dispose() {
      observePane.removeEventListener("click", visitTask);
      refreshButton.removeEventListener("click", refreshView);
      observeRuns.dispose();
      observeSidebar.dispose();
      observeOverview.dispose();
      observeRequirements.dispose();
      observeData.dispose();
    }
  };
}
