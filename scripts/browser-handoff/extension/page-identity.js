// Never send an extra key to a legacy client (Windows validates strict frames).
export function negotiate(offered) {
  if (!offered?.includes("pageIdentity")) return [];
  if (!offered.includes("scopedObserve")) return ["pageIdentity"];
  return [
    "pageIdentity",
    "scopedObserve",
    "guardedClick",
    "sourceRead",
    "workingValue",
    "partialName",
    "observeChanges"
  ].filter((name) => offered.includes(name));
}

export function identity(s) {
  if (!s.features.includes("pageIdentity")) return {};
  const source = s.registry.get(s.sourceTabId);
  const linked = source && !source.working && source.id === s.sourcePageId;
  return {
    pageKind: s.working ? "working" : "source",
    ...(s.working && { stateOrigin: s.sourceTabId === undefined ? "new_page" : "url_reload" }),
    ...(linked && { sourcePageId: source.id, urlDiverged: s.url !== source.url })
  };
}

export function pageResult(s, result) {
  if (!s?.features.includes("pageIdentity")) return result;
  return { ...result, pageId: s.id, ...identity(s) };
}
