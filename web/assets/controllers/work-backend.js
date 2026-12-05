import { createManagementClient } from "./management-client.js";
import { createVisiblePoll } from "../ui/visible-poll.js";
import { ui } from "../ui/language.js";
export function createWorkBackend({
  browserSessionStorage,
  showToast,
  getCatalog,
  connectionChanged,
  updateSendButton,
  localChanged
}) {
  let catalogStreaming = false;
  const management = createManagementClient({
    clientName: "Formicand Desktop",
    hostManagedSession: true,
    transportHeaders: { "x-formicand-desktop-nonce": window.formicandDesktop.transportNonce },
    authorizeSession: async (input) => {
      const result = await window.formicandDesktop.backend.authorize(input);
      if (result.error) {
        const error = new Error(result.error.message);
        error.code = result.error.code;
        error.status = result.error.status;
        throw error;
      }
      if (result.temporaryCredential) showToast(ui("系统密钥库不可用，本次会话凭据仅保存在内存中"));
      return result;
    },
    storage: browserSessionStorage,
    events: {
      onSnapshot: (snapshot) => getCatalog().adoptCatalogSnapshot(snapshot),
      onEvent: (record) => getCatalog().applyCatalogEvent(record),
      onReset: (reset) => {
        // A cursor reset only asks for a new snapshot of the same backend; the
        // screen is rebuilt from that snapshot. Only a backend change discards it.
        if (reset?.reason === "backend_switched" || reset?.reason === "backend_mismatch")
          getCatalog().resetBackendView();
      },
      onStatus: (status) => {
        catalogStreaming = status === "connected";
        // A stream that resumes from its cursor sends no snapshot, and while it is
        // up the catalog is not polled: its connecting is the backend coming back.
        if (catalogStreaming) getCatalog().streamConnected();
        connectionChanged(management.state());
        updateSendButton();
      }
    },
    onStateChange: (state) => {
      if (state.status !== "connected") catalogStreaming = false;
      connectionChanged(state);
      updateSendButton();
      localChanged();
    }
  });
  /** Every business request belongs to the bound backend's session. */
  async function api(path, options) {
    return management.request(path, options);
  }
  /** A change command: same operation id and content may be retried after a lost response. */
  api.command = (path, options) => management.command(path, options);
  return { management, api, isStreaming: () => catalogStreaming };
}
export function bindWorkRefresh({
  state,
  connection,
  requirementPanel,
  refresh,
  loadDetail,
  catalogIsStreaming
}) {
  // Reserve initial navigation before starting reads that can restore a tab.
  // Automatic reads pause while hidden; explicit actions still refresh directly.
  // A catalog read stays as the bounded fallback; live changes arrive as events.
  createVisiblePoll({
    run: () => {
      requirementPanel.refreshVisibleDevelopment();
      if (!catalogIsStreaming()) return refresh({ poll: true });
    },
    intervalMs: 3500
  });
  // List metadata supplies immediate Task version changes. This independent
  // fallback catches external history/job changes even without a Task version bump.
  createVisiblePoll({
    run: () => {
      if (state.selected) {
        connection.connect(state.selected);
        return loadDetail(state.selected, { poll: true });
      }
    },
    intervalMs: () =>
      connection.isStreaming(state.selected) ? 30000 : state.detail?.runtime?.active ? 3500 : 15000
  });
}
