import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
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

export function createSettingsNodes({ root, api, nodes, visible }) {
  let resources;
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
  function nodeMark() {
    const system = systemMark(resources?.system);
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
    const read = nodeStatus(node) === "online" ? resources : undefined;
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
    const line = online
      ? `<span class="node-card-address is-mono">${esc(nodeAddress(node))}</span>`
      : `<span class="node-card-address">${esc(ui(state.label))}${status === "offline" && node.lastSeen ? ` · ${esc(formatStamp(node.lastSeen))}` : ""}</span>`;
    return `<article class="node-card${online ? "" : " is-offline"}" data-local-node data-node="${esc(node.origin)}">
      <div class="node-card-head">
        ${nodeMark()}
        <span class="node-card-text">
          <span class="node-card-line"><span class="node-card-name">${esc(node.name)}</span><span class="settings-role">${ui(ROLE_LABEL[node.role] ?? ROLE_LABEL.internal)}</span>${
            online
              ? `<span class="settings-dot is-ok" aria-hidden="true"></span><span class="sr-only">${esc(ui(state.label))}</span>`
              : ""
          }</span>
          ${line}
        </span>
      </div>
      ${nodeResources(node)}
    </article>`;
  }

  function renderNodes() {
    $("#settings-node-cards").innerHTML = nodeCard(localNode());
  }

  /** Only the resource figures change between reads; the cards stay put. */
  function paintResources() {
    const card = $("#settings-node-cards [data-local-node]");
    const current = card?.querySelector("[data-node-resources]");
    if (!current) return;
    current.outerHTML = nodeResources(localNode());
    const mark = card.querySelector(".node-card-mark");
    if (mark && resources?.system && !mark.classList.contains("has-system")) mark.outerHTML = nodeMark();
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
  return { renderNodes, watchResources };
}
