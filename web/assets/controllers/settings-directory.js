import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";

/**
 * The frame the Agent, Skill and Memory pages share: one list for everything of
 * the user's and one for a single project, with the project picker, search and
 * pager around it. `key` names the page in its data attributes, such as
 * `data-skill-scope`. The page owns `view` and how its rows and detail look.
 */

/** Which list a request is about, in its body and in its address. */
export const scopeTarget = ({ scope, projectId }) => (scope === "project" ? { scope, projectId } : { scope });
export const scopeQuery = ({ scope, projectId }) =>
  scope === "project" ? `scope=project&projectId=${encodeURIComponent(projectId)}` : `scope=${scope}`;

export const scopeSwitchMarkup = (key, base, label) =>
  ui`<div class="settings-segmented" role="radiogroup" aria-label="范围" data-${key}-scope>
        <button type="button" role="radio" data-${key}-scope-value="${base}" aria-checked="true">${esc(ui(label))}</button>
        <button type="button" role="radio" data-${key}-scope-value="project" aria-checked="false">项目</button>
      </div>`;

/** The project picker; `below` is what the page says or asks about the chosen project. */
export const projectBarMarkup = (key, below) =>
  ui`<div class="settings-project" data-${key}-project hidden>
          <label class="settings-project-picker">
            ${icon("folder")}
            <span class="settings-project-text"><span data-${key}-project-name></span><span class="settings-project-path" data-${key}-project-dir></span></span>
            ${icon("chevrons-up-down")}
            <select data-${key}-project-select aria-label="项目"></select>
          </label>
          ${below}
        </div>`;

export const trustMarkup = (key) => `<div class="settings-project-trust" data-${key}-trust></div>`;

export const pagerMarkup = (key) =>
  ui`<div class="skill-pager" data-${key}-pager>
          <span data-${key}-total></span>
          <span class="settings-group-spacer"></span>
          <button class="settings-icon-button" type="button" data-${key}-page="-1" aria-label="上一页">${icon("chevron-left")}</button>
          <span data-${key}-page-label></span>
          <button class="settings-icon-button" type="button" data-${key}-page="1" aria-label="下一页">${icon("chevron-right")}</button>
        </div>`;

/**
 * Wire the frame a page has drawn. Parts the page left out are skipped.
 * @param {{ key: string, panel: HTMLElement, view: object, projects: () => object[],
 *   onTurn: (change: { scope: boolean }) => void, render: () => void,
 *   setTrust?: (trust: string) => Promise<unknown> }} options
 *   `onTurn` follows a change of list, by scope or by project: the page drops what
 *   belonged to the last one and loads the next.
 */
export function createSettingsDirectory({ key, panel, view, projects, onTurn, render, setTrust }) {
  const $ = (name) => panel.querySelector(`[data-${key}-${name}]`);
  const on = (name, type, listener) => $(name)?.addEventListener(type, listener);
  const nameOf = (project) => project.projectName || project.projectDirectory;

  function turn(change) {
    view.page = 1;
    view.selected = "";
    onTurn(change);
  }
  on("scope", "click", (event) => {
    const scope = event.target.closest(`[data-${key}-scope-value]`)?.getAttribute(`data-${key}-scope-value`);
    if (!scope || scope === view.scope) return;
    view.scope = scope;
    if (scope === "project" && !projects().some((project) => project.projectId === view.projectId))
      view.projectId = projects()[0]?.projectId ?? "";
    turn({ scope: true });
  });
  on("project-select", "change", (event) => {
    view.projectId = event.target.value;
    turn({ scope: false });
  });
  on("trust", "click", (event) => {
    const button = event.target.closest(`[data-${key}-trust-set]`);
    if (button) void setTrust(button.getAttribute(`data-${key}-trust-set`));
  });
  on("search", "input", (event) => {
    view.query = event.target.value;
    view.page = 1;
    render();
  });
  on("pager", "click", (event) => {
    const button = event.target.closest(`[data-${key}-page]`);
    if (!button) return;
    view.page += Number(button.getAttribute(`data-${key}-page`));
    render();
  });

  function paintTrust(project) {
    const trust = $("trust");
    if (!trust) return;
    if (!project) trust.innerHTML = "";
    else if (project.trust === "trusted" && key === "agent")
      trust.innerHTML = ui`<span class="is-ok" title="已信任此项目">已信任<span class="sr-only">此项目</span></span><button class="settings-link" type="button" data-agent-trust-set="untrusted">撤销</button>`;
    else if (project.trust === "trusted")
      trust.innerHTML = ui`<span class="is-ok">${icon("shield-check")}</span><span>已信任此项目</span><button class="settings-link" type="button" data-${key}-trust-set="untrusted">撤销</button>`;
    else
      trust.innerHTML = ui`<span class="is-alert">${icon("triangle-alert")}</span><span>${project.trust === "untrusted" ? ui("未信任") : ui("尚未决定是否信任")}</span><button class="app-button is-secondary" type="button" data-${key}-trust-set="trusted">信任此项目</button>`;
  }

  return {
    paintScope() {
      for (const button of $("scope").children)
        button.setAttribute(
          "aria-checked",
          String(button.getAttribute(`data-${key}-scope-value`) === view.scope)
        );
    },
    /** `project` is what the server said about the listed one; it can still be about the last. */
    paintProject(project) {
      const bar = $("project");
      bar.hidden = view.scope !== "project";
      if (bar.hidden) return;
      const list = projects();
      const select = $("project-select");
      select.innerHTML = list.length
        ? list
            .map(
              (entry) =>
                `<option value="${esc(entry.projectId)}"${entry.projectId === view.projectId ? " selected" : ""}>${esc(nameOf(entry))}</option>`
            )
            .join("")
        : `<option value="">${ui("还没有项目")}</option>`;
      select.disabled = !list.length;
      const chosen = list.find((entry) => entry.projectId === view.projectId);
      $("project-name").textContent = chosen ? nameOf(chosen) : ui("还没有项目");
      const shown = project?.projectId === view.projectId ? project : undefined;
      $("project-dir").textContent = shown?.displayDirectory ?? "";
      paintTrust(shown);
    },
    /** Turn to a page that exists, say where that is, and give its rows. */
    turnPage(rows, size) {
      const pages = Math.max(1, Math.ceil(rows.length / size));
      view.page = Math.min(Math.max(1, view.page), pages);
      $("pager").hidden = pages === 1;
      $("total").textContent = ui`共 ${rows.length} 个`;
      $("page-label").textContent = `${view.page} / ${pages}`;
      const [back, next] = $("pager").querySelectorAll(`[data-${key}-page]`);
      back.disabled = view.page <= 1;
      next.disabled = view.page >= pages;
      return rows.slice((view.page - 1) * size, view.page * size);
    }
  };
}
