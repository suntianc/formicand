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
    "observeChanges",
    "regionText"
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

// Validate the wire again before a source tab could be copied or read.
export function observationError(cmd, features, working) {
  const q = cmd.query;
  const reject = (errorCode, text) => ({ ok: false, dispatchStatus: "not_sent", errorCode, text });
  const invalid = () => reject("invalid_argument", "区域查询参数不符合当前协议。");
  if (cmd.cursor !== undefined) {
    if (
      cmd.operation !== "observe" ||
      q !== undefined ||
      cmd.target !== undefined ||
      typeof cmd.cursor !== "string" ||
      // Before regionText macOS attached its group title even to a continuation.
      Object.keys(cmd).some(
        (k) =>
          !["operation", "pageId", "cursor"].includes(k) &&
          !(k === "groupName" && !features.includes("regionText"))
      )
    )
      return invalid();
    if (!working) return reject("stale_cursor", "请在原工作页续读。");
  }
  if (q?.keyColumn !== undefined && q.read !== "region" && (q.read !== "regionList" || q.role !== "row"))
    return invalid();
  if (q?.regionRef !== undefined && q.read !== "region") return invalid();
  if (q?.exact === false && !features.includes("partialName"))
    return reject("unsupported_capability", "当前连接不支持 partialName。");
  if (q?.read !== "regionList" && q?.read !== "region") return;
  if (cmd.operation !== "observe" || cmd.target !== undefined) return invalid();
  if (!features.includes("regionText") || !features.includes("scopedObserve"))
    return reject("unsupported_capability", "当前连接不支持 regionText。");
  if (!working) return reject("working_page_required", "区域查询需要工作页。");
  const text = (value, max = 256) =>
    typeof value === "string" && value.trim().length > 0 && value.trim().length <= max;
  if (q.scope !== undefined && !["document", "viewport"].includes(q.scope)) return invalid();
  if (q.keyColumn !== undefined && (!text(q.keyColumn) || /^\d+$/u.test(q.keyColumn.trim())))
    return invalid();
  if (q.read === "region") {
    const locators = [q.within, q.regionRef, q.keyColumn].filter((value) => value !== undefined);
    const keys = q.keyColumn === undefined ? ["regionRef", "within"] : ["keyColumn", "name", "role"];
    if (
      Object.keys(q).some((k) => !["read", "scope", ...keys].includes(k)) ||
      locators.length !== 1 ||
      (q.keyColumn !== undefined && (!text(q.name) || (q.role !== undefined && q.role !== "row"))) ||
      (q.regionRef !== undefined &&
        (typeof q.regionRef !== "string" || !/^r_[a-zA-Z0-9_-]{6,78}$/u.test(q.regionRef))) ||
      (q.within !== undefined &&
        (!text(q.within?.role, 60) || !text(q.within.name) || Object.keys(q.within).length !== 2))
    )
      return invalid();
  } else if (
    Object.keys(q).some(
      (k) => !["read", "scope", "role", "name", "keyColumn", "limit", "exact"].includes(k)
    ) ||
    (q.role !== undefined && !text(q.role, 60)) ||
    (q.name !== undefined && !text(q.name)) ||
    (q.exact !== undefined && (typeof q.exact !== "boolean" || !q.name)) ||
    (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 100))
  )
    return invalid();
}
