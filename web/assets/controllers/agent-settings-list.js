import { icon } from "../ui/icons.js";
import { emptyRow } from "../ui/list-view.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { agentLabel, agentMark } from "./agent-settings-editor.js";

export function agentListMarkup(shown, { scope, agents, selected, keyOf, summary, emptyText }) {
  let group;
  return shown.length
    ? shown
        .map(({ agent, group: next }) => {
          const header =
            next.source !== group
              ? `<li class="agent-group" role="presentation"><span>${esc(next.title)}</span></li>`
              : "";
          group = next.source;
          const off = agent.error || agent.shadowedBy || agent.definition?.enabled === false;
          const tag =
            agent.problems.length || agent.error
              ? `<span class="skill-tag is-warn">${esc(ui("引用失效"))}</span>`
              : agent.source === "builtin"
                ? `<span class="skill-tag has-icon">${icon("lock")}${esc(ui("内置"))}</span>`
                : scope === "project" &&
                    agent.source === "project" &&
                    agents.some(
                      (other) => other.source === "global" && other.shadowedBy && other.name === agent.name
                    )
                  ? `<span class="skill-tag is-warn">${esc(ui("覆盖全局"))}</span>`
                  : scope === "project" && agent.source === "global"
                    ? `<span class="skill-tag">${esc(ui("全局"))}</span>`
                    : "";
          return `${header}<li><button type="button" class="skill-row${off ? " is-muted" : ""}" data-agent-select="${esc(keyOf(agent))}" aria-current="${keyOf(agent) === selected}">
            ${agentMark(agent)}
            <span class="skill-row-text"><span class="skill-row-name">${esc(agentLabel(agent))}</span><span class="skill-row-desc">${esc(summary(agent))}</span></span>
            ${tag}
          </button></li>`;
        })
        .join("")
    : emptyRow(emptyText());
}
