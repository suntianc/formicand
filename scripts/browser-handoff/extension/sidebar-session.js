// Store only conversation addresses. Drafts and captures stay in the panel.
export const tabSessionKey = (tabId) => "sidebarConversation:tab:" + tabId;

export async function loadConversation(tabId) {
  const key = tabSessionKey(tabId);
  return (await chrome.storage.session.get(key))[key];
}

export function saveConversation(tabId, id, taskId) {
  return chrome.storage.session.set({ [tabSessionKey(tabId)]: { id, taskId } });
}
