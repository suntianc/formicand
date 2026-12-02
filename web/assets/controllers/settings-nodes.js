import { createCapacitySettings } from "./settings-capacity.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createModal } from "../ui/modal.js";
import { formatStamp } from "../ui/time-format.js";
import { createVisiblePoll } from "../ui/visible-poll.js";
const RESOURCE_POLL_MS = 5_000;
/** System ids that have their own mark in file-icons.svg. */
const SYSTEM_MARKS = new Set([
  "macos",
  "windows",
  "ubuntu",
  "debian",
  "fedora",
  "centos",
  "arch",
  "rhel",
  "alpine",
  "rocky",
  "opensuse",
  "linuxmint",
  "almalinux",
  "linux"
]);
const SYSTEM_TINT = {
  ubuntu: "#E95420",
  debian: "#A81D33",
  fedora: "#51A2DA",
  centos: "#9B59B6",
  arch: "#1793D1",
  rhel: "#EE0000",
  alpine: "#0D597F",
  rocky: "#10B981",
  opensuse: "#73BA25",
  linuxmint: "#86BE43",
  linux: "#FCC624",
  windows: "#0078D4"
};
const systemMark = (system) => {
  const id = String(system || "").replace(/^opensuse-.*/, "opensuse");
  return SYSTEM_MARKS.has(id) ? id : "";
};
const ROLE_LABEL = { internal: "对内", external: "对外" };
const NODE_STATE = {
  online: { label: "在线", tone: "is-ok" },
  connecting: { label: "连接中", tone: "is-muted" },
  offline: { label: "离线", tone: "is-muted" },
  unauthorized: { label: "未授权", tone: "is-alert" },
  failed: { label: "不可用", tone: "is-alert" },
  disconnected: { label: "已断开", tone: "is-muted" }
};

export function createSettingsNodes({
  root,
  api,
  nodes,
  addNode,
  renameNode,
  reauthorizeNode,
  reconnectNode,
  disconnectNode,
  removeNode,
  showToast,
  visible
}) {
  let resources;
  let nodeMenu;
  let nodeMenuTrigger;
  let nodeDialog;
  let nodeDialogModal;
  let nodeRefreshPending = false;
  let nodeDialogMode = "add";
  let nodeDialogOrigin;

  const $ = (selector) => root.querySelector(selector);
  const localNode = () => {
    const listed = (Array.isArray(nodes()) ? nodes() : []).find((node) => node && node.local);
    return (
      listed ?? {
        origin: location.origin,
        name: ui("本机"),
        role: "internal",
        address: location.host,
        local: true,
        status: "online"
      }
    );
  };
  const remoteNodes = () => (Array.isArray(nodes()) ? nodes() : []).filter((node) => node && !node.local);
  const capacityNodes = () => remoteNodes().filter((node) => node.role === "external");
  const { capacityBlock, refreshCapacity } = createCapacitySettings({ root, api, showToast, capacityNodes });
  const nodeStatus = (node) => node.status ?? "online";
  const nodeState = (node) => NODE_STATE[nodeStatus(node)] ?? NODE_STATE.offline;
  const nodeAddress = (node) => {
    if (node.address) return node.address;
    try {
      return new URL(node.origin).host;
      // eslint-disable-next-line no-restricted-syntax -- a stored record always passed the origin check; a value that cannot be parsed is shown as recorded
    } catch {
      return node.origin;
    }
  };

  /* ---------------------------------------------------------------- nodes */

  /** The card's mark: the system's own logo on its colour, or a server. */
  function nodeMark(node) {
    const system = systemMark(node.local ? resources?.system : node.system);
    if (!system) return `<span class="node-card-mark">${icon("server")}</span>`;
    const tint = SYSTEM_TINT[system];
    return `<span class="node-card-mark has-system"${tint ? ` style="--mark-tint:${tint}"` : ""}><svg class="node-card-system" aria-hidden="true" focusable="false"><use href="/assets/file-icons.svg#os-${system}"/></svg></span>`;
  }

  function resourceCell(label, value, detail) {
    const known = Number.isFinite(value);
    const tone = !known ? "" : value >= 90 ? " is-danger" : value >= 70 ? " is-warn" : " is-ok";
    return `<div class="node-resource${tone}"${detail ? ` title="${esc(detail)}"` : ""}>
      <span class="node-resource-head"><span>${label}</span><span class="node-resource-value">${known ? `${value}%` : "—"}</span></span>
      <span class="node-resource-track"><span class="node-resource-fill" style="transform:scaleX(${known ? value / 100 : 0})"></span></span>
    </div>`;
  }

  function nodeResources(node) {
    const read = node.local && nodeStatus(node) === "online" ? resources : undefined;
    const gib = (bytes) => `${(bytes / 1024 ** 3).toFixed(bytes >= 100 * 1024 ** 3 ? 0 : 1)} GB`;
    return `<div class="node-resources" data-node-resources>
      ${resourceCell("CPU", read?.cpu)}
      ${resourceCell(ui("内存"), read?.memory, read ? ui`内存 ${gib((read.memoryBytes * read.memory) / 100)} / ${gib(read.memoryBytes)}` : "")}
      ${resourceCell(ui("磁盘"), read?.disk, read ? ui`磁盘 ${gib((read.diskBytes * read.disk) / 100)} / ${gib(read.diskBytes)}` : "")}
    </div>`;
  }

  function nodeCard(node) {
    const status = nodeStatus(node);
    const state = nodeState(node);
    const online = status === "online";
    const retry = !node.local && ["offline", "failed", "disconnected"].includes(status);
    const line = online
      ? `<span class="node-card-address is-mono">${esc(nodeAddress(node))}</span>`
      : `<span class="node-card-address">${esc(ui(state.label))}${status === "offline" && node.lastSeen ? ` · ${esc(formatStamp(node.lastSeen))}` : ""}</span>`;
    const external = !node.local && node.role === "external";
    return `<article class="node-card${online ? "" : " is-offline"}"${node.local ? " data-local-node" : ""} data-node="${esc(node.origin)}">
      <div class="node-card-head">
        ${nodeMark(node)}
        <span class="node-card-text">
          <span class="node-card-line"><span class="node-card-name">${esc(node.name)}</span><span class="settings-role">${ui(ROLE_LABEL[node.role] ?? ROLE_LABEL.internal)}</span>${
            online
              ? `<span class="settings-dot is-ok" aria-hidden="true"></span><span class="sr-only">${esc(ui(state.label))}</span>`
              : ""
          }</span>
          ${line}
        </span>
        <span class="settings-row-spacer"></span>
        ${retry ? `<button class="settings-outline-button" type="button" data-node-reconnect="${esc(node.origin)}">${ui("重连")}</button>` : ""}
        ${
          node.local
            ? ""
            : `<button class="settings-icon-button" type="button" data-node-menu="${esc(node.origin)}" aria-label="${esc(ui("节点操作"))}" aria-haspopup="menu" aria-expanded="false">${icon("more")}</button>`
        }
      </div>
      ${nodeResources(node)}
      ${external ? capacityBlock(node) : ""}
    </article>`;
  }

  function renderNodes({ force = false } = {}) {
    const cards = $("#settings-node-cards");
    // A card control keeps focus while a status notify arrives; the next
    // focusout (or section open) brings the cards up to date.
    if (!force && cards.contains(document.activeElement)) return;
    cards.innerHTML = [localNode(), ...remoteNodes()].map(nodeCard).join("");
    $("#settings-node-add").hidden = !addNode;
  }

  /** Only the resource figures change between reads; the cards stay put. */
  function paintResources() {
    const card = $("#settings-node-cards [data-local-node]");
    const current = card?.querySelector("[data-node-resources]");
    if (!current) return;
    current.outerHTML = nodeResources(localNode());
    const mark = card.querySelector(".node-card-mark");
    if (mark && resources?.system && !mark.classList.contains("has-system"))
      mark.outerHTML = nodeMark(localNode());
  }

  async function readResources() {
    try {
      resources = await api("/api/node-resources");
      paintResources();
      // eslint-disable-next-line no-restricted-syntax -- 资源读数失败只让卡片显示“—”，下次轮询再读
    } catch {
      resources = undefined;
      paintResources();
    }
  }

  const resourcePoll = createVisiblePoll({ run: readResources, intervalMs: RESOURCE_POLL_MS, active: false });
  function watchResources() {
    resourcePoll.setActive(visible());
  }
  function outsideMenu(event) {
    if (!nodeMenu.contains(event.target) && !nodeMenuTrigger?.contains(event.target)) closeNodeMenu();
  }
  function currentMenuNode() {
    return remoteNodes().find((node) => node.origin === nodeMenuTrigger?.dataset.nodeMenu);
  }

  function closeNodeMenu({ restoreFocus = false } = {}) {
    if (!nodeMenu || nodeMenu.hidden) return;
    document.removeEventListener("pointerdown", outsideMenu);
    nodeMenu.hidden = true;
    nodeMenuTrigger?.setAttribute("aria-expanded", "false");
    const previous = nodeMenuTrigger;
    const origin = previous?.dataset.nodeMenu;
    nodeMenuTrigger = undefined;
    if (nodeRefreshPending) {
      nodeRefreshPending = false;
      if (visible()) renderNodes();
    }
    if (!restoreFocus) return;
    const target = origin ? root.querySelector(`[data-node-menu="${CSS.escape(origin)}"]`) : previous;
    if (target?.isConnected) target.focus();
  }

  function positionNodeMenu() {
    if (!nodeMenu || nodeMenu.hidden || !nodeMenuTrigger) return;
    const anchor = nodeMenuTrigger.getBoundingClientRect();
    const row = nodeMenuTrigger.closest(".settings-row")?.getBoundingClientRect();
    const width = nodeMenu.offsetWidth;
    const height = nodeMenu.offsetHeight;
    // The board aligns the menu's right edge with the node rows and its top
    // with the pressed ellipsis, so it overlaps the row beneath.
    const right = row?.right ?? anchor.right;
    const left = Math.max(8, Math.min(right - width, innerWidth - width - 8));
    const top = Math.max(8, Math.min(anchor.top, innerHeight - height - 8));
    nodeMenu.style.left = `${left}px`;
    nodeMenu.style.top = `${top}px`;
  }

  function nodeMenuItems() {
    return [...nodeMenu.querySelectorAll("button:not(:disabled)")].filter((item) => !item.hidden);
  }

  function ensureNodeMenu() {
    if (nodeMenu) return nodeMenu;
    nodeMenu = document.createElement("div");
    nodeMenu.className = "settings-node-menu";
    nodeMenu.setAttribute("role", "menu");
    nodeMenu.setAttribute("aria-label", ui("节点操作"));
    nodeMenu.hidden = true;
    nodeMenu.innerHTML = `<button type="button" role="menuitem" data-node-action="rename">${icon("pencil")}<span>${ui("重命名")}</span></button>
      <button type="button" role="menuitem" data-node-action="reauthorize">${icon("key-round")}<span>${ui("重新授权")}</span></button>
      <button type="button" role="menuitem" data-node-action="disconnect">${icon("unplug")}<span>${ui("断开")}</span></button>
      <button type="button" role="menuitem" data-node-action="remove" class="is-danger">${icon("trash")}<span>${ui("移除节点")}</span></button>`;
    root.append(nodeMenu);
    nodeMenu.addEventListener("click", (event) => {
      const button = event.target.closest("[data-node-action]");
      if (!button) return;
      const origin = nodeMenuTrigger?.dataset.nodeMenu;
      closeNodeMenu();
      if (!origin) return;
      void runNodeAction(button.dataset.nodeAction, origin);
    });
    nodeMenu.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeNodeMenu({ restoreFocus: true });
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const items = nodeMenuItems();
      const index = items.indexOf(document.activeElement);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? items.length - 1
            : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    });
    return nodeMenu;
  }

  function openNodeMenu(triggerButton) {
    const origin = triggerButton.dataset.nodeMenu;
    ensureNodeMenu();
    closeNodeMenu();
    nodeMenuTrigger = root.querySelector(`[data-node-menu="${CSS.escape(origin)}"]`) ?? triggerButton;
    nodeMenuTrigger.setAttribute("aria-expanded", "true");
    const node = currentMenuNode();
    if (!node) {
      closeNodeMenu();
      return;
    }
    nodeMenu.querySelector('[data-node-action="disconnect"]').disabled = nodeStatus(node) === "disconnected";
    nodeMenu.hidden = false;
    document.addEventListener("pointerdown", outsideMenu);
    positionNodeMenu();
    nodeMenuItems()[0]?.focus();
  }

  function ensureNodeDialog() {
    if (nodeDialog) return nodeDialog;
    const panel = document.createElement("div");
    panel.id = "node-dialog";
    panel.className = "modal-backdrop app-dialog-backdrop";
    panel.hidden = true;
    panel.innerHTML = ui`<section class="modal-card app-dialog node-dialog" role="dialog" aria-modal="true" aria-labelledby="node-dialog-title">
      <h2 id="node-dialog-title">添加节点</h2>
      <form id="node-form">
        <div class="project-dialog-fields">
          <label for="node-address" data-node-address-field>地址</label>
          <input id="node-address" data-node-address-field required placeholder="http://127.0.0.1:3880" autocomplete="off" spellcheck="false">
          <label for="node-name">名称</label>
          <input id="node-name" maxlength="80" autocomplete="off">
          <span class="node-dialog-label" id="node-role-label" data-node-role-field>范围</span>
          <div class="settings-segmented" role="radiogroup" aria-labelledby="node-role-label" data-node-role-field>
            <button type="button" role="radio" data-node-role="internal" aria-checked="true">对内</button>
            <button type="button" role="radio" data-node-role="external" aria-checked="false">对外</button>
          </div>
        </div>
        <p class="dialog-error" id="node-error" role="alert" hidden></p>
        <div class="modal-actions dialog-actions">
          <button class="app-button is-secondary" id="node-cancel" type="button">取消</button>
          <button class="app-button is-primary" id="node-submit" type="submit">连接节点</button>
        </div>
      </form>
    </section>`;
    document.body.append(panel);
    nodeDialog = panel;
    nodeDialogModal = createModal(panel, panel.querySelector("#node-cancel"));
    panel
      .querySelector("[data-node-role]")
      .closest("[role=radiogroup]")
      .addEventListener("click", (event) => {
        const button = event.target.closest("[data-node-role]");
        if (!button) return;
        for (const option of panel.querySelectorAll("[data-node-role]"))
          option.setAttribute("aria-checked", String(option === button));
      });
    panel.querySelector("#node-form").addEventListener("submit", (event) => {
      event.preventDefault();
      void submitNodeDialog();
    });
    return nodeDialog;
  }

  function nodeDialogError(message) {
    const error = nodeDialog.querySelector("#node-error");
    error.textContent = message;
    error.hidden = !message;
  }

  function nodeDialogRole() {
    return nodeDialog.querySelector('[data-node-role][aria-checked="true"]')?.dataset.nodeRole ?? "internal";
  }

  async function submitNodeDialog() {
    const address = nodeDialog.querySelector("#node-address").value.trim();
    const name = nodeDialog.querySelector("#node-name").value.trim();
    if (nodeDialogMode === "add" && !address) {
      nodeDialogError(ui("请填写节点地址"));
      nodeDialog.querySelector("#node-address").focus();
      return;
    }
    const controls = [...nodeDialog.querySelectorAll("input, button")];
    for (const control of controls) control.disabled = true;
    nodeDialogError("");
    try {
      if (nodeDialogMode === "rename") {
        renameNode(nodeDialogOrigin, name);
      } else {
        await addNode({ baseUrl: address, name, role: nodeDialogRole() });
      }
      nodeDialogModal.close();
    } catch (error) {
      nodeDialogError(ui(error?.message || "连接失败"));
    } finally {
      for (const control of controls) control.disabled = false;
    }
  }

  function openNodeDialog({ origin } = {}) {
    ensureNodeDialog();
    nodeDialogMode = origin ? "rename" : "add";
    nodeDialogOrigin = origin;
    const node = origin ? remoteNodes().find((entry) => entry.origin === origin) : undefined;
    nodeDialog.querySelector("#node-dialog-title").textContent = origin ? ui("重命名节点") : ui("添加节点");
    nodeDialog.querySelector("#node-submit").textContent = origin ? ui("保存") : ui("连接节点");
    if (!origin) nodeDialog.querySelector("#node-address").value = "";
    nodeDialog.querySelector("#node-name").value = node?.name ?? "";
    nodeDialog.querySelector("#node-address").required = !origin;
    for (const field of nodeDialog.querySelectorAll("[data-node-address-field], [data-node-role-field]"))
      field.hidden = Boolean(origin);
    for (const option of nodeDialog.querySelectorAll("[data-node-role]"))
      option.setAttribute("aria-checked", String(!origin && option.dataset.nodeRole === "internal"));
    nodeDialogError("");
    nodeDialogModal.open();
    (origin ? nodeDialog.querySelector("#node-name") : nodeDialog.querySelector("#node-address")).focus();
  }

  async function runNodeAction(action, origin) {
    const node = remoteNodes().find((entry) => entry.origin === origin);
    try {
      if (action === "rename") {
        openNodeDialog({ origin });
        return;
      }
      if (action === "reauthorize") await reauthorizeNode?.(origin);
      else if (action === "disconnect") disconnectNode?.(origin);
      else if (action === "remove") removeNode?.(origin);
    } catch (error) {
      showToast(ui(error?.message || "节点操作未完成"));
      return;
    }
    // A user action owns the row it changed, so it updates even while that
    // row's control holds focus.
    if (visible()) renderNodes({ force: true });
    if (action === "remove") {
      const add = $("#settings-node-add");
      (add.hidden ? root.querySelector('[data-settings-section="nodes"]') : add)?.focus();
    } else if (node) root.querySelector(`[data-node-menu="${CSS.escape(origin)}"]`)?.focus();
  }

  // Actions only render when their host provides one; the settings page owns
  // the chooser while the observation data port owns the connection.
  $("#settings-node-add").addEventListener("click", () => openNodeDialog());
  $("#settings-node-cards").addEventListener("click", (event) => {
    const menu = event.target.closest("[data-node-menu]");
    if (menu) {
      if (nodeMenuTrigger === menu && !nodeMenu.hidden) closeNodeMenu({ restoreFocus: true });
      else openNodeMenu(menu);
      return;
    }
    const retry = event.target.closest("[data-node-reconnect]");
    if (retry)
      void reconnectNode?.(retry.dataset.nodeReconnect)
        .then(() => {
          if (visible()) renderNodes({ force: true });
        })
        .catch((error) => showToast(ui(error?.message || "节点操作未完成")));
  });
  // Rows paused a notify while one of their controls held focus; bring them
  // up to date as soon as focus leaves.
  $("#settings-node-cards").addEventListener("focusout", (event) => {
    if ($("#settings-node-cards").contains(event.relatedTarget)) return;
    if (visible()) refresh();
  });

  function refresh() {
    // An open action menu belongs to the row it was opened from; re-rendering
    // would replace that row under the pointer. Refresh once it closes.
    if (nodeMenu && !nodeMenu.hidden) nodeRefreshPending = true;
    else renderNodes();
  }
  return { renderNodes, refreshCapacity, watchResources, closeNodeMenu, openNodeDialog, refresh };
}
