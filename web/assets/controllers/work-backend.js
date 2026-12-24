import { createManagementClient } from "./management-client.js";
import { createVisiblePoll } from "../ui/visible-poll.js";
import { ui } from "../ui/language.js";

/** As long as the desktop host waits for a backend to take this window in. */
const ANSWER_MS = 10_000;

/** Who answers at a base URL this window may use: its own backend, or another computer's by way of the desktop host. */
async function whoAnswers(baseUrl, headers) {
  let response;
  let value;
  try {
    response = await fetch(`${baseUrl}/api/backend`, {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(ANSWER_MS)
    });
    value = await response.json();
    // eslint-disable-next-line no-restricted-syntax -- no answer, or one that is not JSON, is the refusal named below
  } catch {
    value = undefined;
  }
  if (response?.ok && value) {
    const { protocol, ...backend } = value;
    return { session: { sessionId: baseUrl || "self" }, backend, protocol };
  }
  const error = new Error(value?.error || ui("联系不上这台电脑，请稍后重试。"));
  error.code = value?.code || `http_${response?.status ?? 0}`;
  throw error;
}

export function createWorkBackend({
  browserSessionStorage,
  showToast,
  getCatalog,
  connectionChanged,
  backendReplaced,
  updateSendButton,
  localChanged
}) {
  let catalogStreaming = false;
  const transportHeaders = { "x-formicand-desktop-nonce": window.formicandDesktop.transportNonce };
  let authorized = false;
  /**
   * Bind to a backend. Another computer's window lends its own session to what
   * comes over the link, so there is none to ask for here. This window keeps
   * its session with its own backend while it works in another computer: it is
   * asked for again only once the backend no longer takes it.
   */
  async function reach(input) {
    if (input.baseUrl) return whoAnswers(input.baseUrl, transportHeaders);
    if (authorized && input.reuse) {
      const held = await whoAnswers("", transportHeaders).catch((error) => {
        if (error.code !== "http_401") console.warn("本机后台没有认出这个窗口，重新授权", error);
      });
      if (held) return held;
    }
    const result = await window.formicandDesktop.backend.authorize(input);
    if (result.error) {
      const error = new Error(result.error.message);
      error.code = result.error.code;
      error.status = result.error.status;
      throw error;
    }
    if (result.temporaryCredential) showToast(ui("系统密钥库不可用，本次会话凭据仅保存在内存中"));
    authorized = true;
    return result;
  }
  const management = createManagementClient({
    clientName: "Formicand Desktop",
    hostManagedSession: true,
    transportHeaders,
    authorizeSession: reach,
    storage: browserSessionStorage,
    events: {
      onSnapshot: (snapshot) => getCatalog().adoptCatalogSnapshot(snapshot),
      onEvent: (record) => getCatalog().applyCatalogEvent(record),
      onReset: (reset) => {
        // A cursor reset only asks for a new snapshot of the same backend; the
        // screen is rebuilt from that snapshot. Only a backend change discards it.
        if (reset?.reason === "backend_switched" || reset?.reason === "backend_mismatch")
          getCatalog().resetBackendView();
        if (reset?.reason === "backend_mismatch") backendReplaced();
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
  return { management, api, reach, transportHeaders, isStreaming: () => catalogStreaming };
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
