import { ui } from "../ui/language.js";
import { createAgentModelField } from "./agent-model-field.js";
import { DEFAULT_TOOLS, LOCAL_TOOLS, runLabel } from "./agent-model-view.js";

/** Replace the whole binding, including a cleared API override or an explicit return to inheritance. */
export function agentProposalChoice(proposal, choice) {
  if (!choice || proposal.kind !== "agent") return proposal;
  const { profile, model, thinking } = choice;
  return { ...proposal, definition: { ...proposal.definition, profile, model, thinking } };
}

/** One popover across all requests, with subscriptions scoped to the expanded card. */
export function createAgentProposalModel({ api, programs, recent, identity, onError }) {
  const view = { sources: [], main: {}, agents: [] };
  let current;
  let unwatch;
  let context;
  let listeners;
  const field = createAgentModelField({
    id: "proposal-model-menu",
    view,
    programs,
    recent,
    api,
    builtinOf: (role) => view.agents.find((agent) => agent.builtin && agent.name === role),
    button: () => current?.form.querySelector("[data-agent-model]"),
    onChoose({ profileId, model, thinking }) {
      current.save({ profile: profileId, model, thinking });
    },
    onPaint(info) {
      const { form } = current;
      const local = info.source?.program;
      const permission = form.querySelector("[data-agent-run-summary]");
      const definition = view.draft;
      permission.hidden = !local && !definition.runPermission;
      permission.textContent = local
        ? runLabel(info.permission)
        : definition.runPermission
          ? [ui("本机程序"), runLabel(definition.runPermission)].join(" · ")
          : "";
      const tools = definition.tools ?? DEFAULT_TOOLS[definition.permission];
      const names = local
        ? [ui`${info.source.name} 自带`, ...tools.filter((name) => LOCAL_TOOLS.includes(name))]
        : tools;
      const summary = form.querySelector("[data-agent-tools-summary]");
      summary.textContent =
        !local && !definition.tools ? ui("按权限的默认工具") : names.join(", ") || ui("无");
      summary.title = tools.join(", ") || ui("无");
    }
  });

  function close() {
    field.close();
    listeners?.abort();
    unwatch?.();
    listeners = unwatch = current = undefined;
  }

  async function connect(form, definition, projectId, { busy, save }) {
    const backend = identity();
    const key = JSON.stringify([backend, projectId]);
    if (context !== key) {
      context = key;
      Object.assign(view, { sources: [], main: {}, agents: [], rolesFailed: false });
    }
    const card = { form, save };
    current = card;
    view.draft = { ...definition, profileId: definition.profile };
    field.update();
    if (busy && view.agents.length) return;
    if (!form.querySelector("[data-agent-model]").disabled) {
      listeners = new AbortController();
      form.addEventListener(
        "click",
        (event) => {
          if (current !== card) return;
          const button = event.target.closest("[data-agent-model], [data-agent-resolve]");
          if (!button || button.disabled) return;
          if (button.dataset.agentResolve) field.resolve(button.dataset.agentResolve);
          else field.toggle(button);
        },
        { signal: listeners.signal }
      );
    }
    unwatch = programs.watch(() => field.update());
    const scope = projectId ? "project&projectId=" + encodeURIComponent(projectId) : "global";
    const [agents, models] = await Promise.allSettled([
      api("/api/agents?scope=" + scope),
      api("/api/models")
    ]);
    if (current !== card || backend !== identity()) return;
    const rows = agents.status === "fulfilled" ? agents.value?.agents : undefined;
    view.agents = Array.isArray(rows) ? rows.filter((row) => row?.builtin?.effective) : [];
    const parent = definition.permission === "read" ? "reviewer" : "executor";
    view.rolesFailed = !view.agents.some((row) => row.name === parent);
    if (view.rolesFailed) onError?.(agents.reason?.message || ui("Agent 列表读取失败"));
    field.acceptModels(models.status === "fulfilled" ? models.value : null);
    field.update();
  }
  return { connect, close };
}
