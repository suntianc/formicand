import { escapeHtml as esc } from "./html.js";
import { icon } from "./icons.js";
import { ui } from "./language.js";

/** System IDs with an os-* glyph in the shared UI sprite. */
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

/** A computer's system logo, or "" when its system has none. */
export function systemMark(system) {
  const id = String(system || "").replace(/^opensuse-.*/, "opensuse");
  return SYSTEM_MARKS.has(id) ? icon(`os-${id}`) : "";
}

/** The mark of a computer wherever it is named; one of an unknown system is a laptop. */
export const computerIcon = (computer) => systemMark(computer.system) || icon("laptop");

const gib = (bytes) => `${(bytes / 1024 ** 3).toFixed(bytes >= 100 * 1024 ** 3 ? 0 : 1)} GB`;

function meter(label, percent, total) {
  const known = Number.isFinite(percent);
  const tone = percent >= 90 ? " is-danger" : percent >= 70 ? " is-warn" : "";
  const detail = known && total ? `${gib((total * percent) / 100)} / ${gib(total)}` : "";
  return `<span class="usage-meter${known ? tone : ""}"${detail ? ` title="${esc(detail)}"` : ""}><span class="usage-meter-head">${esc(label)}<b>${known ? `${percent}%` : "—"}</b></span><span class="usage-meter-track"><i style="transform:scaleX(${known ? percent / 100 : 0})"></i></span></span>`;
}

/** How busy a computer is; dashes until it has said. */
export function usageMarkup(resources) {
  return (
    meter("CPU", resources?.cpu) +
    meter(ui("内存"), resources?.memory, resources?.memoryBytes) +
    meter(ui("磁盘"), resources?.disk, resources?.diskBytes)
  );
}
