// Each page port owns one registry in the isolated world. None of these
// bindings, offsets or versions go through extension storage or the page DOM.
(() => {
  const fail = (errorCode, text) => ({
    ok: false,
    errorCode,
    text,
    dispatchStatus: "not_sent",
    requiresObservation: true
  });
  const stale = () => fail("stale_cursor", "翻页依据已变化，请重新查询。");
  const size = (data) => JSON.stringify(JSON.stringify(data)).length;
  const maxSize = 10600;
  const kindOf = (query) =>
    query.read === "regionList" ? "list" : query.read === "region" ? "detail" : "ordinary";

  globalThis.formicandElementRegistry = (randomUUID) => {
    const cursors = new Map();
    let batch = new Map();
    let revision = 0;
    function invalidate() {
      ++revision;
      batch.clear();
      cursors.clear();
    }
    function fieldRead() {
      ++revision;
      cursors.delete("ordinary");
    }
    function begin(cmd, upgraded) {
      const ticket = revision;
      const previous = cmd.cursor && [...cursors.values()].find((item) => item.token === cmd.cursor);
      if (cmd.cursor && (!previous || cmd.query || cmd.target)) return { error: stale() };
      const query = previous ? previous.query : (cmd.query ?? {});
      const kind = kindOf(query);
      if (kind !== "ordinary" && !upgraded)
        return { error: fail("unsupported_capability", "当前连接不支持 regionText。") };
      const binding = query.regionRef ? batch.get(query.regionRef) : undefined;
      const current = () => ticket === revision && (!previous || cursors.get(kind) === previous);
      function expired() {
        if (previous && current()) cursors.delete(kind);
        return stale();
      }
      function targetLost() {
        if (binding && current()) {
          batch.delete(query.regionRef);
          if (cursors.get("detail")?.query.regionRef === query.regionRef) cursors.delete("detail");
        }
        return previous ? expired() : fail("stale_target", "原区域已失效，请重新查找。");
      }
      if (query.regionRef && !binding) return { error: targetLost() };
      if (previous && previous.url !== location.href) return { error: expired() };

      const offset = previous?.offset ?? 0;
      const start = previous?.textOffset ?? 0;
      const token = randomUUID();
      // Reserve the complete worst-case envelope before adding rows or text.
      const reserved = {
        truncated: true,
        truncationReasons: ["controls", "limit", "text", "scan"],
        nextCursor: token,
        ...(upgraded && { cursorKind: kind })
      };
      const cost = (data) => size({ ...data, ...reserved });
      const valid = (signature, raw = "") =>
        !previous || (previous.signature === signature && previous.raw === raw && start <= raw.length);
      function publish(data, { signature, raw = "", nextOffset, textOffset = 0, reasons, candidates }) {
        // Observation is synchronous. Commit only after validation, pagination
        // and serialization, never at token lookup or during a failed scan.
        if (!current()) return stale();
        const more = reasons.length > 0;
        if (more && (nextOffset > offset || textOffset > start)) {
          data.nextCursor = token;
          if (upgraded) data.cursorKind = kind;
        } else if (more) data.coverage.narrowQuery = true;
        if (data.coverage.scanLimited || data.coverage.textLimited) {
          reasons.push("scan");
          data.coverage.narrowQuery = true;
        }
        data.truncated = Boolean(reasons.length);
        if (data.truncated) data.truncationReasons = reasons;
        const text = JSON.stringify(data);
        if (JSON.stringify(text).length > maxSize) return fail("observation_too_large", "请缩小观察范围。");
        if (!current()) return stale();
        if (candidates) {
          if (cursors.get("detail")?.query.regionRef) cursors.delete("detail");
          batch = candidates;
        }
        ++revision;
        if (data.nextCursor)
          cursors.set(kind, {
            token,
            query,
            signature,
            raw,
            offset: nextOffset,
            textOffset,
            url: location.href
          });
        else cursors.delete(kind);
        return { ok: true, text, dispatchStatus: "not_sent" };
      }
      return {
        kind,
        query,
        previous,
        offset,
        start,
        binding,
        targetLost,
        expired,
        valid,
        cost,
        maxSize,
        publish
      };
    }
    return {
      begin,
      invalidate,
      fieldRead,
      get active() {
        return Boolean(batch.size || cursors.size);
      }
    };
  };
})();
