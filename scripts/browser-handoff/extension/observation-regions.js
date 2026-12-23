// Region enumeration uses the same rendered, modal-aware traversal as control
// observations. A display label is never a selector, a write key or an ID.
(() => {
  const row = "tr,[role=row]";
  const table = "table,[role=grid],[role=table],[role=treegrid]";
  const cell = "td,th,[role=gridcell],[role=cell],[role=rowheader],[role=columnheader]";
  const heading = "h1,h2,h3,h4,h5,h6,[role=heading]";
  const boundary =
    row +
    ",li,[role=listitem],form,dialog,section,article,main,aside,nav,[role=dialog],[role=alertdialog],[role=region],[role=form],[role=group]";
  const roles = new Set([
    "row",
    "listitem",
    "dialog",
    "alertdialog",
    "form",
    "region",
    "main",
    "complementary",
    "navigation",
    "search",
    "banner",
    "contentinfo",
    "article",
    "group"
  ]);
  const controls =
    "button,input,select,textarea,option,[role=button],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=option],[role=searchbox],[role=spinbutton],[role=listbox],.xterm";
  const single = (items) => (items.length === 1 ? items[0] : undefined);
  const owned = (root, selector) =>
    [...root.querySelectorAll(selector)].filter((el) => el.closest(row) === root);
  const merged = (el) =>
    ["rowspan", "colspan", "aria-rowspan", "aria-colspan"].some(
      (attr) => el.hasAttribute(attr) && el.getAttribute(attr) !== "1"
    );
  const dynamic =
    /^(?:#?\s*\d+\s*\/\s*\d+|\d{1,2}:\d{2}(?::\d{2})?|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?:\s+.*)?|已完成|进行中|待处理|已取消|已支付|未支付|成功|失败|pending|active|inactive|complete[d]?|open|closed|failed)$/iu;
  const volatileHeader =
    /^(?:#|no\.?|index|序号|行号|状态|时间|日期|计数|进度|status|time|date|count|progress)$/iu;
  const stableText = (value) => value.replace(/\b\d+\s*\/\s*\d+\b/gu, "").trim();

  globalThis.formicandRegions = ({
    randomUUID,
    norm,
    idOf,
    roleOf,
    safe,
    inViewport,
    omitText,
    activeModal
  }) => {
    function collect(query, coverage, overBudget) {
      const visible = (el) => safe(el) && !omitText(el) && (query.scope !== "viewport" || inViewport(el));
      const clips = new Map();
      // Never use innerText, input.value, dataset, hidden labels or a row's
      // implicit accessible name for matching. A clipped value cannot be exact.
      function text(el) {
        if (!el) return "";
        if (clips.has(el)) return clips.get(el);
        if (el.closest(controls) || !visible(el)) return "";
        const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let value = "",
          count = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (++count > 128) {
            coverage.summaryLimited = true;
            value = "";
            break;
          }
          const parent = node.parentElement;
          if (!parent || (parent !== el && (parent.closest(controls) || !visible(parent)))) continue;
          // A suffix beyond the summary limit can distinguish two orders.
          // Never normalize a clipped prefix into a seemingly complete key.
          if (node.length > 1024 || value.length + node.length > 1024) {
            coverage.summaryLimited = true;
            value = "";
            break;
          }
          value += " " + node.data;
        }
        value = norm(value);
        if (value.length > 1024) {
          value = "";
          coverage.summaryLimited = true;
        }
        clips.set(el, value);
        return value;
      }
      function explicitName(el) {
        const refs = norm(el.getAttribute("aria-labelledby"));
        if (refs) {
          const modal = activeModal(el.ownerDocument);
          const nodes = refs
            .split(" ")
            .slice(0, 9)
            .map((id) => el.getRootNode().getElementById(id));
          if (
            nodes.length <= 8 &&
            nodes.every((node) => node && (!modal || modal.contains(node)) && text(node))
          )
            return nodes.map(text).join(" ");
        }
        return norm(el.getAttribute("aria-label"));
      }
      function ownHeading(el) {
        const titles = [...el.querySelectorAll(heading)].filter((node) => {
          const ancestor = node.parentElement?.closest(boundary);
          return (ancestor === el || !el.contains(ancestor)) && text(node);
        });
        return text(single(titles));
      }
      const tables = new Map();
      function columns(grid) {
        if (!grid) return;
        if (tables.has(grid)) return tables.get(grid);
        const headers = [
          ...grid.querySelectorAll("th:not([scope=row]):not([role=rowheader]),[role=columnheader]")
        ].filter((node) => node.closest(table) === grid && visible(node));
        const header =
          query.keyColumn && single(headers.filter((node) => text(node) === norm(query.keyColumn)));
        const headerRow = header?.closest(row);
        const cells = headerRow && owned(headerRow, cell);
        const info = {
          headers,
          header,
          cells,
          index: cells?.indexOf(header),
          simple: Boolean(
            cells &&
            !headerRow.hasAttribute("aria-colindex") &&
            !cells.some(merged) &&
            ![...grid.querySelectorAll("[rowspan],[aria-rowspan]")].some(
              (node) => node.closest(table) === grid && merged(node)
            )
          )
        };
        tables.set(grid, info);
        return info;
      }
      function associate(grid, cells) {
        const map = columns(grid),
          header = map?.header;
        if (!header || merged(header)) return;
        const relation =
          header.id &&
          cells.filter((node) => norm(node.getAttribute("headers")).split(" ").includes(header.id));
        const column = header.getAttribute("aria-colindex");
        let target;
        if (relation?.length) {
          if (grid.getRootNode().getElementById(header.id) !== header) return;
          target = single(relation);
        } else if (column && /^[1-9]\d*$/u.test(column)) {
          if (map.headers.filter((node) => node.getAttribute("aria-colindex") === column).length !== 1)
            return;
          target = single(cells.filter((node) => node.getAttribute("aria-colindex") === column));
        } else if (
          map.simple &&
          map.cells.length === cells.length &&
          map.index >= 0 &&
          !cells[0].closest(row).hasAttribute("aria-colindex") &&
          !cells.some(merged) &&
          !cells.some((node) => node.hasAttribute("headers") || node.hasAttribute("aria-colindex")) &&
          !map.cells.some((node) => node.hasAttribute("aria-colindex")) &&
          (!grid.hasAttribute("aria-colcount") || Number(grid.getAttribute("aria-colcount")) === cells.length)
        ) {
          target = cells[map.index];
        }
        if (!target || merged(target) || !text(target)) return;
        return {
          value: text(target),
          association: [
            idOf(grid),
            idOf(header),
            idOf(target),
            map.index,
            cells.indexOf(target),
            column,
            text(header),
            text(target)
          ]
        };
      }
      const items = [],
        groups = new Map(),
        patterns = new Map();
      function contextOf(item) {
        if (item.key) return item.key.value;
        const summary = item.cells.length
          ? (item.values ?? item.cells.map(text)).filter(Boolean).join(" ")
          : text(item.el);
        if (summary.length > 512) coverage.summaryLimited = true;
        return summary.slice(0, 512);
      }
      const requested = query.role;
      function accepts(el) {
        if (requested === "row") return el.matches(row);
        if (requested === "listitem") return el.matches("li,[role=listitem]");
        return el.matches(boundary + ",[role],div") || (requested && el.localName === requested);
      }
      function add(el, path, active) {
        if (omitText(el)) return;
        let role = roleOf(el);
        if (role === "nav") role = "navigation";
        if (role === "aside") role = "complementary";
        const card = role === "div" && !el.hasAttribute("role");
        if (card) role = "region";
        if (requested && role !== requested && el.localName !== requested) return;
        if (!roles.has(role) && !query.within) return;
        if (query.scope === "viewport" && !inViewport(el)) return;
        if (card && !el.querySelector(heading)) return;
        const isRow = role === "row";
        const cells = isRow ? owned(el, cell) : [];
        if (
          isRow &&
          (el.closest("thead") ||
            (cells.length &&
              cells.every((node) =>
                node.matches("th:not([scope=row]):not([role=rowheader]),[role=columnheader]")
              )))
        )
          return;
        const grid = isRow ? el.closest(table) : undefined;
        const key = query.keyColumn && associate(grid, cells);
        if (query.keyColumn && !key) {
          coverage.unresolvedColumns = (coverage.unresolvedColumns ?? 0) + 1;
          return;
        }
        const title = isRow
          ? text(single(cells.filter((c) => c.matches("th[scope=row],[role=rowheader]") && text(c))))
          : ownHeading(el);
        let label = explicitName(el) || title || key?.value;
        if (card && !title) return;
        if (!label && !["row", "listitem", "dialog", "alertdialog"].includes(role) && !query.within) return;
        if (label?.length > 512) {
          coverage.summaryLimited = true;
          label = undefined;
        }
        const group = grid ?? el.parentNode;
        const item = { el, role, label, key, cells, group, path, active, card, title };
        if (query.within && !label) item.label = contextOf(item);
        if (card) {
          item.pattern = idOf(group) + ":" + [...el.children].map((child) => roleOf(child)).join(",");
          patterns.set(item.pattern, (patterns.get(item.pattern) ?? 0) + 1);
        }
        if (isRow && !item.label && !key && !groups.has(group))
          groups.set(group, {
            count: 0,
            distinct: [],
            nonOrdinal: new Set(),
            headers: columns(grid)?.headers.map(text) ?? []
          });
        items.push(item);
      }
      // Most tables have row headers. Only scan every column when a row
      // actually needs a distinguishing label from its peers.
      function compareColumns() {
        for (const item of items) {
          const data = groups.get(item.group);
          if (!data || item.role !== "row") continue;
          item.values = item.cells.map(text);
          ++data.count;
          item.values.forEach((value, index) => {
            if (
              value &&
              value !== String(data.count) &&
              value !== "#" + data.count &&
              value !== data.count + "."
            )
              data.nonOrdinal.add(index);
            if (value && !dynamic.test(value) && !volatileHeader.test(data.headers[index] ?? ""))
              (data.distinct[index] ??= new Set()).add(value);
          });
          if (overBudget()) break;
        }
      }
      function finish(bound) {
        if (groups.size) compareColumns();
        const exact = [],
          partial = [],
          parents = new Set(),
          usable = [];
        const name = norm(query.name);
        for (const item of items) {
          if (overBudget()) break;
          const { el, role, key, group, values } = item;
          if (bound && requested && el !== bound) continue;
          if (item.card && patterns.get(item.pattern) < 2) continue;
          const data = groups.get(group);
          if (!item.label && values) {
            item.label = values.find(
              (value, i) =>
                data?.nonOrdinal.has(i) &&
                data.distinct[i]?.has(value) &&
                (data.distinct[i].size > 1 || data.count === 1)
            );
          }
          if (!item.label) coverage.unlabeled = (coverage.unlabeled ?? 0) + 1;
          const match = key?.value ?? item.label;
          const full = !name || match === name;
          if (!full && query.exact !== false) continue;
          const context = contextOf(item);
          if (!full && !match?.includes(name) && !context.includes(name)) continue;
          item.full = full;
          // The list version includes the visible summary. Keep a separate
          // identity so a changed description only invalidates pagination.
          item.binding = JSON.stringify([
            location.href,
            idOf(el),
            idOf(group),
            el.ownerDocument.URL,
            item.path.map(idOf),
            role,
            el.id,
            el.getAttribute("data-id"),
            el.getAttribute("data-key"),
            el.getAttribute("aria-rowindex"),
            stableText(item.label || context),
            // A recycled row can retain a generic aria-label while its visible
            // heading now identifies a different record.
            stableText(item.title),
            key?.association
          ]);
          item.summary = {
            role,
            ...(item.label && { label: item.label }),
            ...(key ? { context: key.value } : context && context !== item.label ? { context } : {})
          };
          usable.push(item);
          if (!requested) {
            for (let parent = el.parentElement; parent; parent = parent.parentElement) {
              if (parents.has(parent)) break;
              parents.add(parent);
            }
          }
        }
        for (const item of usable) {
          if (
            !requested &&
            parents.has(item.el) &&
            !item.title &&
            !item.el.hasAttribute("aria-label") &&
            !item.el.hasAttribute("aria-labelledby")
          )
            continue;
          (item.full ? exact : partial).push(item);
        }
        const rows = exact.concat(partial);
        coverage.matches = rows.length;
        return rows;
      }
      return { accepts, add, finish };
    }
    function list(tx, rows, coverage) {
      const signature = JSON.stringify([
        idOf(document.body),
        coverage,
        rows.map((item) => [item.binding, item.summary])
      ]);
      if (!tx.valid(signature) || tx.offset > rows.length) return tx.expired();
      const candidates = new Map(),
        regions = [];
      const data = { regions, coverage };
      const limit = tx.query.limit ?? 10;
      let index = tx.offset;
      for (; index < rows.length && regions.length < limit; index++) {
        const item = rows[index],
          regionRef = "r_" + randomUUID();
        regions.push({ ...item.summary, regionRef });
        if (tx.cost(data) > tx.maxSize) {
          regions.pop();
          break;
        }
        candidates.set(regionRef, { el: item.el, signature: item.binding, query: tx.query });
      }
      const reasons = index < rows.length ? [regions.length === limit ? "limit" : "size"] : [];
      return tx.publish(data, { signature, nextOffset: index, candidates, reasons });
    }
    return { collect, list };
  };
})();
