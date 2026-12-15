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
  let capacity;
  let renderedSlots;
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
      ${known && detail ? `<small>${esc(detail)}</small>` : ""}
    </div>`;
  }

  function nodeResources(node) {
    const read = nodeStatus(node) === "online" ? resources : undefined;
    const gib = (bytes) => `${(bytes / 1024 ** 3).toFixed(bytes >= 100 * 1024 ** 3 ? 0 : 1)} GB`;
    return `<div class="node-resources" data-node-resources>
      ${resourceCell("CPU", read?.cpu)}
      ${resourceCell(ui("内存"), read?.memory, read ? `${gib((read.memoryBytes * read.memory) / 100)} / ${gib(read.memoryBytes)}` : "")}
      ${resourceCell(ui("磁盘"), read?.disk, read ? `${gib((read.diskBytes * read.disk) / 100)} / ${gib(read.diskBytes)}` : "")}
    </div>`;
  }

  function capacityRows() {
    const slot = (label, kind, quota) => {
      const running = (capacity?.running ?? []).filter((entry) => entry.kind === kind);
      const count = Number.isInteger(quota) ? quota : 0;
      const value = capacity?.settings ? `${running.length} / ${count}` : capacity ? ui("尚未配置") : "—";
      const blocks = Array.from(
        { length: Math.min(count, 32) },
        (_, i) => `<i${i < running.length ? ' class="is-used"' : ""}></i>`
      ).join("");
      const row = `<span>${esc(label)}</span><span class="node-slots" aria-hidden="true">${blocks}</span><span class="node-quota">${esc(value)}</span>`;
      if (!running.length) return `<div class="node-capacity-line">${row}</div>`;
      return `<details data-capacity="${kind}"><summary class="node-capacity-line">${row}${icon("chevron-right")}</summary>${running.map((entry) => `<div class="node-slot-detail"><strong>${esc(entry.projectName || entry.projectId)}</strong><span>${esc(entry.taskId)}</span></div>`).join("")}</details>`;
    };
    return (
      slot(ui("常驻 Maestro"), "regular", capacity?.settings?.resident) +
      slot(ui("接续 Maestro"), "continuation", capacity?.settings?.continuation)
    );
  }

  function nodeCard(node) {
    const status = nodeStatus(node);
    const state = nodeState(node);
    const online = status === "online";
    const lastSeen = status === "offline" && node.lastSeen ? ` · ${esc(formatStamp(node.lastSeen))}` : "";
    return `<article class="node-card${online ? "" : " is-offline"}" data-local-node data-node="${esc(node.origin)}">
      <div class="node-card-head">
        ${nodeMark()}
        <span class="node-card-text">
          <span class="node-card-line"><span class="node-card-name">${esc(node.name)}</span>${online ? '<span class="settings-dot is-ok" aria-hidden="true"></span>' : ""}</span>
          <span class="node-card-address" title="${esc(nodeAddress(node))}">${ui(ROLE_LABEL[node.role] ?? ROLE_LABEL.internal)} · ${esc(ui(state.label))}${lastSeen}</span>
        </span>
      </div>
      <h2 class="node-section-title">${ui("资源占用")}<span>${ui("自动刷新")}</span></h2>
      ${nodeResources(node)}
      <h2 class="node-section-title">${ui("并行名额")}</h2>
      <div class="node-capacity">${capacityRows()}</div>
    </article>`;
  }

  function renderNodes() {
    $("#settings-node-cards").innerHTML = nodeCard(localNode());
    renderedSlots = capacityRows();
  }

  /** Only the resource figures change between reads; the cards stay put. */
  function paintResources() {
    const card = $("#settings-node-cards [data-local-node]");
    const current = card?.querySelector("[data-node-resources]");
    if (!current) return;
    current.outerHTML = nodeResources(localNode());
    const slots = card.querySelector(".node-capacity");
    const open = [...slots.querySelectorAll("details[open]")].map((node) => node.dataset.capacity);
    const focused =
      slots.contains(document.activeElement) && document.activeElement.closest("details")?.dataset.capacity;
    const markup = capacityRows();
    if (renderedSlots !== markup) {
      slots.innerHTML = markup;
      renderedSlots = markup;
      for (const detail of slots.querySelectorAll("details")) {
        detail.open = open.includes(detail.dataset.capacity);
        if (detail.dataset.capacity === focused)
          detail.querySelector("summary").focus({ preventScroll: true });
      }
    }
    const mark = card.querySelector(".node-card-mark");
    if (mark && resources?.system && !mark.classList.contains("has-system")) mark.outerHTML = nodeMark();
  }

  async function readResources() {
    const [usage, quotas] = await Promise.allSettled([
      api("/api/node-resources", { cache: "no-store" }),
      api("/api/main-capacity", { cache: "no-store" })
    ]);
    resources = usage.status === "fulfilled" ? usage.value : undefined;
    capacity = quotas.status === "fulfilled" ? quotas.value : undefined;
    paintResources();
  }

  const resourcePoll = createVisiblePoll({ run: readResources, intervalMs: RESOURCE_POLL_MS, active: false });
  function watchResources() {
    resourcePoll.setActive(visible());
  }
  return { renderNodes, watchResources };
}
