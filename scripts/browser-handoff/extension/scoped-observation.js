// Loaded only on working pages with scopedObserve. All element references and
// continuation state belong to one extension port in this isolated world.
(() => {
  const norm = (text) => (text || "").replace(/\s+/gu, " ").trim();
  const match = (el, role, name, filter) =>
    (!filter.role || filter.role === role || filter.role === el.localName) &&
    (!filter.name ||
      (filter.exact === false ? name.includes(norm(filter.name)) : norm(filter.name) === name));
  const rowSelector = "tr,[role=row],[role=listitem],li";
  const maxDepth = 8;
  const supportsModal = globalThis.CSS?.supports?.("selector(dialog:modal)");
  // Only a native modal blocks its document. With stacked dialogs DOM order
  // is unrelated to the top layer. After blur, a hit on the backdrop also
  // identifies that dialog. Do not infer modality from roles or styling.
  function activeModal(doc) {
    if (!supportsModal) return null;
    for (const hit of [false, true]) {
      let root = doc,
        modal = null;
      for (let depth = 0; root && depth <= maxDepth; depth++) {
        const el = hit ? root.elementFromPoint(0, 0) : root.activeElement;
        if (!el || el.getRootNode() !== root) break;
        modal = el.closest("dialog:modal") ?? modal;
        root = el.shadowRoot;
      }
      if (modal) return modal;
    }
    return null;
  }
  // A native modal escapes an inert ancestor, but explicit marks on the
  // dialog or its descendants and all privacy exclusions still apply.
  function inert(el) {
    const marked = el.closest("[inert]");
    if (!marked) return false;
    const modal = supportsModal && el.closest("dialog:modal");
    return !modal || modal.contains(marked);
  }
  const omitText = (el) =>
    el.closest(
      "script,style,template,noscript,textarea,input,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[aria-hidden=true],[hidden],[data-sensitive],[data-private],[aria-secret=true]"
    ) || inert(el);
  const roles = {
    a: "link",
    textarea: "textbox",
    select: "combobox",
    summary: "button",
    tr: "row",
    li: "listitem",
    ul: "list",
    ol: "list",
    section: "region",
    th: "columnheader",
    td: "cell",
    h1: "heading",
    h2: "heading",
    h3: "heading",
    h4: "heading",
    h5: "heading",
    h6: "heading"
  };
  function roleOf(el) {
    const aria = el.getAttribute("role");
    if (aria) return aria;
    if (el.localName === "input")
      return (
        {
          checkbox: "checkbox",
          radio: "radio",
          search: "searchbox",
          range: "slider",
          number: "spinbutton",
          submit: "button",
          reset: "button",
          button: "button",
          file: "button"
        }[el.type] || "textbox"
      );
    return roles[el.localName] || (el.isContentEditable ? "textbox" : el.localName);
  }
  const fieldContent =
    "[role=combobox],[role=listbox],[role=option],[role=searchbox],[role=spinbutton],.xterm";
  function description(el, detail = false) {
    if (!el || omitText(el)) return "";
    const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let out = "",
      node,
      count = 0;
    while ((node = walker.nextNode()) && out.length < 512 && ++count <= 100) {
      if (
        !omitText(node.parentElement) &&
        !(detail && node.parentElement.closest(fieldContent)) &&
        node.parentElement.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      )
        out += " " + node.data.slice(0, 512);
    }
    return norm(out);
  }
  function nameOf(el) {
    const refs = (el.getAttribute("aria-labelledby") || "").trim().split(/\s+/).slice(0, 8);
    const label = refs
      .map((id) => id && description(el.getRootNode().getElementById(id)))
      .filter(Boolean)
      .join(" ");
    return norm(
      label ||
        el.getAttribute("aria-label") ||
        description(el.labels?.[0]) ||
        (el.matches("tr,[role=row]") && description(el.querySelector("[role=rowheader],th[scope=row],th"))) ||
        description(el) ||
        el.getAttribute("placeholder") ||
        el.getAttribute("title") ||
        (el.matches("input[type=button],input[type=submit]") && el.value) ||
        el.getAttribute("name") ||
        el.localName
    );
  }
  const fingerprint = (el) =>
    JSON.stringify([
      roleOf(el),
      el.id,
      el.type,
      el.getAttribute("name"),
      nameOf(el),
      el.getAttribute("href"),
      el.formAction
    ]);
  const rowKey = (row) =>
    row &&
    JSON.stringify([
      nameOf(row),
      row.id,
      row.getAttribute("data-id"),
      row.getAttribute("data-key"),
      row.getAttribute("aria-rowindex"),
      description(row)
    ]);
  function checked(el) {
    if (el.localName === "input" && ["checkbox", "radio"].includes(el.type))
      return el.indeterminate ? "mixed" : el.checked;
    const value = el.getAttribute("aria-checked");
    if (value === "mixed") return value;
    if (value === "true" || value === "false") return value === "true";
  }
  const disabled = (el) => el.matches(":disabled") || Boolean(el.closest("[aria-disabled=true]"));
  const focused = (el) => el.getRootNode().activeElement === el;
  function state(el) {
    const result = { disabled: disabled(el), focused: focused(el), checked: checked(el) };
    for (const key of ["expanded", "selected"]) {
      const value = el.getAttribute("aria-" + key);
      if (value === "true" || value === "false") result[key] = value === "true";
    }
    if (el.localName === "option") result.selected = el.selected;
    if (el.localName === "select") {
      result.selectedOptions = Array.from(el.selectedOptions)
        .slice(0, 12)
        .map((o) => o.label.slice(0, 100));
      result.options = Array.from(el.options)
        .slice(0, 16)
        .map((o) => ({
          label: o.label.slice(0, 80),
          value: o.value.slice(0, 80),
          selected: o.selected,
          disabled: o.disabled
        }));
      if (el.options.length > result.options.length) result.optionsTruncated = true;
    }
    return result;
  }

  function inViewport(el) {
    let node = el;
    while (node) {
      const box = node.getBoundingClientRect(),
        win = node.ownerDocument.defaultView;
      if (
        !win ||
        box.bottom <= 0 ||
        box.right <= 0 ||
        box.left >= win.innerWidth ||
        box.top >= win.innerHeight
      )
        return false;
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        const style = win.getComputedStyle(parent);
        if (style.display === "contents" || (style.overflowX === "visible" && style.overflowY === "visible"))
          continue;
        const rect = parent.getBoundingClientRect();
        if (
          (style.overflowX !== "visible" && (box.left >= rect.right || box.right <= rect.left)) ||
          (style.overflowY !== "visible" && (box.top >= rect.bottom || box.bottom <= rect.top))
        )
          return false;
      }
      node = win.frameElement;
    }
    return true;
  }
  function frameRect(frame) {
    const rect = frame.getBoundingClientRect();
    if (Math.abs(rect.width - frame.offsetWidth) > 1 || Math.abs(rect.height - frame.offsetHeight) > 1)
      return;
    for (let p = frame; p; p = p.parentElement)
      if (p.ownerDocument.defaultView.getComputedStyle(p).transform !== "none") return;
    return rect;
  }
  // Apply link, form and menu handling to the control under a screenshot point.
  function elementAt(x, y) {
    let hit = document.elementFromPoint(x, y);
    for (let depth = 0; hit && depth < maxDepth; depth++) {
      let root = hit.shadowRoot;
      if (hit.localName === "iframe" && hit.contentDocument) {
        const rect = frameRect(hit);
        if (!rect) break;
        x -= rect.left + hit.clientLeft;
        y -= rect.top + hit.clientTop;
        root = hit.contentDocument;
      }
      const child = root?.elementFromPoint(x, y);
      if (!child || child === hit) break;
      hit = child;
    }
    return hit;
  }
  // A document-relative point is actionable only when each frame and shadow
  // boundary hits the expected child. Reject transforms we cannot translate.
  function pointOf(el, scroll = true) {
    if (scroll) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const box = el.getBoundingClientRect(),
      view = el.ownerDocument.defaultView;
    const x1 = Math.max(0, box.left),
      x2 = Math.min(view.innerWidth, box.right);
    const y1 = Math.max(0, box.top),
      y2 = Math.min(view.innerHeight, box.bottom);
    const error = { error: "控件位置、遮挡或嵌入范围已变化，请重新观察" };
    if (x2 <= x1 || y2 <= y1) return error;
    let x = (x1 + x2) / 2,
      y = (y1 + y2) / 2,
      child = el;
    while (child) {
      const root = child.getRootNode(),
        hit = root.elementFromPoint(x, y);
      if (!hit || !(hit === child || child.contains(hit) || child.control === hit)) return error;
      if (root.host) {
        child = root.host;
        continue;
      }
      if (root === document) return { x, y };
      const frame = root.defaultView?.frameElement;
      if (!frame || frame.contentDocument !== root) return error;
      const rect = frameRect(frame);
      if (!rect) return error;
      x += rect.left + frame.clientLeft;
      y += rect.top + frame.clientTop;
      child = frame;
    }
    return error;
  }

  globalThis.formicandObservation = ({
    randomUUID,
    visible,
    sensitive,
    controlSelector,
    terminalViewport,
    watchFrame
  }) => {
    const ids = new WeakMap();
    const registry = globalThis.formicandElementRegistry(randomUUID);
    let seq = 0,
      known = new WeakMap();
    const idOf = (node) => {
      if (!node) return 0;
      if (!ids.has(node)) ids.set(node, ++seq);
      return ids.get(node);
    };
    const allowed = (el) =>
      el.isConnected &&
      !sensitive(el) &&
      !el.closest("[hidden],[aria-hidden=true],[data-sensitive],[data-private],[aria-secret=true]") &&
      !inert(el);
    const contents = (el) => el.ownerDocument.defaultView?.getComputedStyle(el).display === "contents";
    const safe = (el) => visible(el) && allowed(el);
    const regions = globalThis.formicandRegions?.({
      randomUUID,
      norm,
      idOf,
      roleOf,
      safe,
      inViewport,
      omitText,
      activeModal
    });
    function pathValid(path) {
      return path.every((p) => {
        if (p.host)
          return p.host.shadowRoot === p && allowed(p.host) && (visible(p.host) || contents(p.host));
        const frame = p.defaultView?.frameElement;
        return frame?.contentDocument === p && safe(frame);
      });
    }
    function snapshot(query, detail, started = performance.now(), bound) {
      const rows = [],
        scopes = new Set(),
        texts = [],
        parts = [],
        nextKnown = new WeakMap();
      const coverage = {
        scope: query.scope ?? "document",
        renderedOnly: true,
        virtualized: false,
        crossOriginFrames: 0,
        closedShadowRoots: "excluded"
      };
      let scanned = 0,
        partial = false,
        textLength = 0,
        canvas = false;
      const overBudget = () => {
        if (performance.now() - started > 300) partial = true;
        return partial;
      };
      const collection =
        query.read === "regionList" ? regions.collect(query, coverage, overBudget) : undefined;
      const filtered = !detail && Boolean(collection || query.role || query.name || query.within);
      const rowCounts = new Map();
      function visit(root, path, scope, parentActive = () => true) {
        const doc = root.ownerDocument || root;
        // A same-origin frame has its own top layer. Shadow trees share the
        // enclosing document's layer and still need their host checks.
        const nested = root.host || root === detail?.el;
        const modal = nested ? null : activeModal(doc);
        const active = nested ? parentActive : () => parentActive() && activeModal(doc) === modal;
        if (modal) {
          coverage.modal = true;
          const shadows = [];
          for (let tree = modal.getRootNode(); tree.host; tree = tree.host.getRootNode()) {
            if (!allowed(tree.host) || !(visible(tree.host) || contents(tree.host))) return;
            shadows.unshift(tree);
          }
          path = [...path, ...shadows];
          root = modal;
        }
        if (path.length > maxDepth) {
          partial = true;
          return;
        }
        const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        const containers = new Map();
        for (let node = modal ?? walker.nextNode(); node; node = walker.nextNode()) {
          if (++scanned > 25000 || (scanned % 128 === 0 && overBudget())) {
            partial = true;
            break;
          }
          if (node.nodeType === Node.TEXT_NODE) {
            if (
              filtered ||
              textLength >= 128000 ||
              !node.parentElement ||
              omitText(node.parentElement) ||
              (detail && node.parentElement.closest(fieldContent))
            )
              continue;
            const chunk = node.data.slice(0, 128000 - textLength).trim();
            if (
              !chunk ||
              !node.parentElement.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
              (query.scope === "viewport" && !inViewport(node.parentElement))
            )
              continue;
            texts.push(chunk);
            textLength += chunk.length;
            if (textLength >= 128000) coverage.textLimited = true;
            continue;
          }
          const el = node;
          const canBeTarget = collection
            ? collection.accepts(el)
            : el.matches(controlSelector) ||
              el.matches(
                detail ? "[contenteditable=plaintext-only]" : "[role],option,[contenteditable=plaintext-only]"
              ) ||
              (query.role && (roleOf(el) === query.role || el.localName === query.role));
          if (
            !canBeTarget &&
            (!query.within || collection) &&
            !el.shadowRoot &&
            !el.matches("iframe,canvas,.xterm,[aria-rowcount],[aria-setsize],tr,li")
          )
            continue;
          // A display:contents wrapper has no box of its own. Its rendered children
          // still inherit the scope, including through an open shadow root.
          const rendered = visible(el);
          if (!rendered && !((query.within || el.shadowRoot) && contents(el))) continue;
          if (!allowed(el)) continue;
          if (!detail && !collection && el.matches(".xterm,canvas")) {
            const box = el.getBoundingClientRect();
            if (box.width * box.height >= (innerWidth * innerHeight) / 4) canvas = true;
            if (el.matches(".xterm")) {
              const output = terminalViewport(el);
              if (output) parts.push(output.slice(-4000));
            }
          }
          if (el.hasAttribute("aria-rowcount")) {
            const total = Number(el.getAttribute("aria-rowcount"));
            if (total === -1 || total > el.querySelectorAll(rowSelector).length) coverage.virtualized = true;
          }
          if (
            el.hasAttribute("aria-setsize") &&
            Number(el.getAttribute("aria-setsize")) !== (el.parentElement?.childElementCount ?? 0)
          )
            coverage.virtualized = true;
          if (collection && rendered && canBeTarget) collection.add(el, path, active);
          if (!collection && el.matches(rowSelector)) {
            const key = nameOf(el);
            rowCounts.set(key, (rowCounts.get(key) ?? 0) + 1);
          }
          const parentScope = containers.get(el.parentElement) ?? scope;
          let container = parentScope;
          if (query.within && !collection && !detail) {
            if (match(el, roleOf(el), nameOf(el), query.within)) {
              scopes.add(el);
              container = el;
            }
            if (container) containers.set(el, container);
          }
          if (el.shadowRoot) visit(el.shadowRoot, [...path, el.shadowRoot], container, active);
          if (el.localName === "iframe") {
            if (el.contentDocument?.body) {
              watchFrame(el.contentDocument);
              visit(el.contentDocument, [...path, el.contentDocument], container, active);
            } else coverage.crossOriginFrames++;
          }
          if (
            collection ||
            !rendered ||
            !canBeTarget ||
            (!detail && query.within && !container) ||
            (detail &&
              (el.closest(
                "option,[role=option],.xterm,textarea *,[contenteditable]:not([contenteditable=false]) *,[role=textbox] *"
              ) ||
                el.matches(rowSelector))) ||
            (el.localName === "label" && el.control?.type !== "file")
          )
            continue;
          const role = roleOf(el),
            name = detail ? detailName(el, detail.el) : nameOf(el);
          if (!match(el, role, name, query)) continue;
          const viewport = inViewport(el);
          if (query.scope === "viewport" && !viewport) continue;
          const row = el.closest(rowSelector) ?? (container?.matches(rowSelector) ? container : null);
          const key = rowKey(row),
            rowName = row ? (detail ? detail.label : nameOf(row)) : undefined;
          const sig = fingerprint(el);
          const context = path.map((p) => (p.host ? "shadow:" : "frame:") + idOf(p)).join("/");
          const identity = [idOf(el), context, sig, key, container && idOf(container)];
          const status = detail ? { disabled: disabled(el), focused: focused(el) } : state(el);
          const current = JSON.stringify([
            sig,
            key,
            status.checked,
            status.selected,
            status.expanded,
            status.disabled
          ]);
          nextKnown.set(el, current);
          const changed = known.has(el) && known.get(el) !== current;
          const priority = !query.scope
            ? status.focused
              ? 0
              : el.closest("dialog,[role=dialog]")
                ? 1
                : changed
                  ? 2
                  : viewport
                    ? 3
                    : 4
            : 0;
          const valid = () =>
            safe(el) &&
            active() &&
            !disabled(el) &&
            sig === fingerprint(el) &&
            rowKey(row) === key &&
            (el.closest(rowSelector) ?? (container?.matches(rowSelector) ? container : null)) === row &&
            (!row || row.isConnected) &&
            (detail
              ? detail.valid() &&
                (detail.el.contains(el) ||
                  path.some((p) => detail.el.contains(p.host ?? p.defaultView?.frameElement ?? null)))
              : !container ||
                (container.isConnected &&
                  (container.contains(el) ||
                    path.some((p) => container.contains(p.host ?? p.defaultView?.frameElement ?? null))) &&
                  match(container, roleOf(container), nameOf(container), query.within))) &&
            pathValid(path);
          rows.push({
            el,
            valid,
            order: rows.length,
            priority,
            identity,
            rowName,
            row,
            container,
            control: {
              role,
              tag: el.localName,
              name: name.slice(0, 256),
              ...(el.localName === "input" && { type: el.type }),
              ...(el.localName === "label" && { type: "file" }),
              ...(context && { context }),
              ...(rowName && { row: rowName.slice(0, 256) }),
              ...status
            }
          });
        }
      }
      if (detail) {
        if (detail.el.matches(rowSelector)) rowCounts.set(detail.label, 1);
        visit(detail.el, detail.path, undefined, detail.active);
      } else if (document.body) visit(document.body, []);
      if (collection) {
        const candidates = collection.finish(bound);
        if (overBudget()) coverage.scanLimited = true;
        return { candidates, coverage };
      }
      if (!query.scope) rows.sort((a, b) => a.priority - b.priority);
      if (query.within && scopes.size > 1) coverage.ambiguousWithin = true;
      if (partial) coverage.scanLimited = true;
      coverage.matches = rows.length;
      const raw = [...parts, ...texts].join("\n");
      return { raw, rows, rowCounts, nextKnown, coverage, canvas };
    }

    // A virtual list can reuse a node or gain a duplicate between the read,
    // hover and click. Recheck the row key and exact control in the live DOM.
    function uniqueTarget(item, query) {
      const { el, row, rowName, control } = item;
      const fresh = snapshot({
        scope: "document",
        within: query.within,
        role: control.role,
        name: control.name
      });
      if (fresh.coverage.ambiguousWithin || fresh.coverage.scanLimited) return false;
      if (row && fresh.rowCounts.get(rowName) !== 1) return false;
      const matches = fresh.rows.filter(
        (candidate) => candidate.row === row && candidate.container === item.container
      );
      return matches.length === 1 && matches[0].el === el;
    }

    function detailName(el, root) {
      const labelText = (node) =>
        node && root.contains(node) && safe(node) && !node.closest(fieldContent)
          ? description(node, true)
          : "";
      const refs = norm(el.getAttribute("aria-labelledby")).split(" ").slice(0, 8);
      const labels = refs.map((id) => id && labelText(el.getRootNode().getElementById(id))).filter(Boolean);
      const textual = el.matches("button,a,summary,[role=button],[role=link],[role=tab],[role=menuitem]");
      return norm(
        labels.join(" ") ||
          el.getAttribute("aria-label") ||
          labelText(el.labels?.[0]) ||
          (textual && description(el, true)) ||
          el.getAttribute("placeholder") ||
          el.getAttribute("title") ||
          roleOf(el)
      );
    }

    // A key either names one row or the caller has to choose. Say which, and why
    // a row that exists may not have been found.
    function keyMismatch(query, count, coverage) {
      const found = "列「" + query.keyColumn + "」等于「" + query.name + "」的行";
      const gaps =
        (coverage.unresolvedColumns ? "有 " + coverage.unresolvedColumns + " 行无法对应到这一列。" : "") +
        (coverage.virtualized ? "这是虚拟列表，未渲染的行要先滚动或筛选。" : "");
      return {
        ok: false,
        dispatchStatus: "not_sent",
        errorCode: count ? "ambiguous_target" : "region_not_found",
        text: count
          ? found + "有 " + count + " 个，请用 regionList 查看后按 regionRef 读取。"
          : "没有找到" + found + "。" + gaps + "请核对列标题，或用 regionList 查看。"
      };
    }

    function detailRoot(tx, started) {
      const { binding, query } = tx;
      const search = binding
        ? { ...binding.query, name: undefined }
        : query.keyColumn
          ? { ...query, read: "regionList", role: "row" }
          : { read: "regionList", scope: query.scope ?? "viewport", ...query.within, within: query.within };
      search.scope ??= query.keyColumn ? "document" : "viewport";
      const { candidates, coverage } = snapshot(search, undefined, started, binding?.el);
      if (coverage.scanLimited)
        return {
          error: tx.previous
            ? tx.expired()
            : {
                ok: false,
                dispatchStatus: "not_sent",
                errorCode: "scan_limited",
                text: "区域扫描未完成，请缩小范围。"
              }
        };
      if (query.keyColumn && !tx.previous && candidates.length !== 1)
        return { error: keyMismatch(query, candidates.length, coverage) };
      const item = binding
        ? candidates.find((entry) => entry.el === binding.el && entry.binding === binding.signature)
        : candidates.length === 1
          ? candidates[0]
          : undefined;
      if (!item || !item.active() || !pathValid(item.path)) return { error: tx.targetLost() };
      // A button can stay in the same form while the form or its key column
      // changes. Recheck the root before using even the latest control ID.
      item.valid = () => {
        if (!safe(item.el)) return false;
        const now = snapshot(search, undefined, performance.now(), binding?.el);
        if (now.coverage.scanLimited || (!binding && now.candidates.length !== 1)) return false;
        return now.candidates.some(
          (candidate) => candidate.el === item.el && candidate.binding === item.binding
        );
      };
      return { item };
    }

    function observe(cmd, elements, upgraded) {
      const tx = registry.begin(cmd, upgraded && Boolean(regions));
      if (tx.error) return tx.error;
      const started = performance.now();
      // A key names one row wherever it is, so reading it does not stop at the viewport.
      const keyed = tx.kind === "detail" && tx.query.keyColumn;
      const query =
        tx.kind === "ordinary"
          ? tx.query
          : { ...tx.query, scope: tx.query.scope ?? (keyed ? "document" : "viewport") };
      if (tx.kind === "list") {
        const { candidates, coverage } = snapshot(query);
        return regions.list(tx, candidates, coverage);
      }
      const root = tx.kind === "detail" ? detailRoot(tx, started) : undefined;
      if (root?.error) return root.error;
      const detail = root?.item;
      // The query located the region. Inside it everything counts.
      const { raw, rows, rowCounts, nextKnown, coverage, canvas } = snapshot(
        detail ? { scope: query.scope } : query,
        detail,
        started
      );
      const signature = JSON.stringify([
        idOf(document.body),
        detail?.binding,
        coverage,
        rows.map((item) => [item.identity, item.control])
      ]);
      if (!tx.valid(signature, raw) || tx.offset > rows.length) return tx.expired();
      const limit = query.limit ?? 40;
      const prefix = randomUUID();
      const controls = [];
      const data = {
        title: detail ? "" : document.title.slice(0, 160),
        coverage,
        controls,
        text: "",
        ...(canvas && { nativeInput: true })
      };
      let offset = tx.offset;
      function addControls(budget) {
        while (offset < rows.length && controls.length < limit) {
          const item = rows[offset],
            id = prefix + "/" + controls.length;
          const { el, row, rowName } = item;
          const ambiguous =
            coverage.ambiguousWithin ||
            (row && (!rowName || rowName === row.localName || rowCounts.get(rowName) !== 1));
          const control = {
            ...item.control,
            ...(!item.control.disabled && { id }),
            ...(ambiguous && { ambiguous: true })
          };
          controls.push(control);
          if (tx.cost(data) > budget) {
            if (control.options) {
              delete control.options;
              control.optionsTruncated = true;
            }
            if (tx.cost(data) > budget) {
              controls.pop();
              break;
            }
          }
          offset++;
          if (control.id)
            elements.set(id, {
              el,
              valid: item.valid,
              ambiguous: ambiguous || coverage.scanLimited,
              canCheck: () =>
                ["checkbox", "switch"].includes(control.role) &&
                typeof control.checked === "boolean" &&
                uniqueTarget(item, query),
              checked: control.checked
            });
        }
      }
      function addText(budget) {
        let low = data.text.length,
          high = Math.min(raw.length - tx.start, detail ? tx.maxSize : 7000);
        while (low < high) {
          const length = Math.ceil((low + high) / 2);
          data.text = raw.slice(tx.start, tx.start + length);
          if (tx.cost(data) <= budget) low = length;
          else high = length - 1;
        }
        data.text = raw.slice(tx.start, tx.start + low);
        if (/[\uD800-\uDBFF]$/u.test(data.text)) data.text = data.text.slice(0, -1);
      }
      // Reserve half of the available space for detail text, fill with
      // controls, then give the text any unused space. A large first control
      // can still advance once the text runs out.
      if (detail) addText(Math.floor((tx.maxSize + tx.cost(data)) / 2));
      addControls(tx.maxSize);
      if (!query.scope && !coverage.scanLimited && controls.length === rows.length) {
        const ordered = [];
        for (const [index, control] of controls.entries()) ordered[rows[index].order] = control;
        data.controls = ordered;
      }
      addText(tx.maxSize);
      const textOffset = tx.start + data.text.length;
      const reasons = [];
      if (offset < rows.length)
        reasons.push(controls.length === limit ? "limit" : detail ? "controls" : "size");
      if (textOffset < raw.length) reasons.push("text");
      const result = tx.publish(data, { signature, raw, nextOffset: offset, textOffset, reasons });
      if (result.ok && !detail && !data.nextCursor) known = nextKnown;
      return result;
    }
    return {
      observe,
      elementAt,
      pointOf,
      checked,
      focused,
      regions: Boolean(regions),
      get active() {
        return registry.active;
      },
      fieldRead: registry.fieldRead,
      invalidate: registry.invalidate
    };
  };
})();
