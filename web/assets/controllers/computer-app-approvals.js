import { ui } from "../ui/language.js";

export function installAppApprovals(container, native, taskLabel, showError) {
  let serial = 0,
    last;
  function clear() {
    serial++;
    last = undefined;
    container.replaceChildren();
    container.hidden = true;
  }
  async function refresh(enabled, permissionsActive) {
    if (!enabled || !native) return clear();
    const version = ++serial;
    let state;
    try {
      state = await native({ operation: permissionsActive ? "app-status" : "app-library" });
    } catch (error) {
      if (version !== serial) return;
      clear();
      throw error;
    }
    if (version !== serial) return;
    if (state?.cancelled) return clear();
    const snapshot = JSON.stringify(state);
    if (last === snapshot) return;
    last = snapshot;
    container.replaceChildren();
    function row(label, choices) {
      const group = document.createElement("div");
      const title = document.createElement("p");
      title.textContent = label;
      group.append(title);
      for (const [name, request] of choices) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "app-button is-secondary";
        button.textContent = name;
        button.addEventListener("click", async () => {
          button.disabled = true;
          try {
            await native(request);
            clear();
            await refresh(true, permissionsActive && request.operation !== "forget-app");
          } catch (error) {
            showError(error.message);
            button.disabled = false;
          }
        });
        group.append(button);
      }
      container.append(group);
    }
    for (const { id, taskId, application, title, mode } of state.pending)
      row(
        [taskLabel(taskId), application, title, mode === "control" ? ui("允许控制") : ui("仅观察")]
          .filter(Boolean)
          .join(" · "),
        [
          [ui("仅本次允许"), "once"],
          [ui("记住此应用"), "remember"],
          [ui("拒绝"), "deny"]
        ].map(([label, decision]) => [label, { operation: "app-decision", id, decision }])
      );
    for (const { key, application, mode } of state.remembered)
      row([application, mode === "control" ? ui("允许控制") : ui("仅观察")].join(" · "), [
        [ui("撤销应用许可"), { operation: "forget-app", key }]
      ]);
    container.hidden = !container.childElementCount;
  }
  return { refresh, clear };
}
