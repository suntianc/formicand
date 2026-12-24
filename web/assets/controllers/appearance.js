// Runs before styles for the first paint, then attaches only the settings control.
(() => {
  const host = window.formicandDesktop.appearance;
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const palettes = new Map([
    ["ecosia", "#235041"],
    ["yuna", "#3b1971"]
  ]);
  const valid = (value) => ["system", "light", "dark"].includes(value) || palettes.has(value);
  const validTheme = (value) => ["light", "dark"].includes(value);
  let preference = valid(host.initial?.preference) ? host.initial.preference : "system";
  let hostEffective = validTheme(host.initial?.effective) ? host.initial.effective : undefined;
  let effective;
  let pending = 0;
  let revision = 0;
  let hostRevision = 0;
  let confirmedPreference = preference;
  // The theme change in flight; only the latest one removes the overlay.
  let sweep;
  let capturePending = false;
  const resolved = () => {
    if (preference === "system") return hostEffective ?? (media.matches ? "dark" : "light");
    return palettes.has(preference) ? "light" : preference;
  };
  const shellColor = (choice, theme) => palettes.get(choice) ?? (theme === "dark" ? "#101113" : "#f3f2ee");
  function reducedMotion() {
    const choice = document.documentElement.dataset.reducedMotion;
    if (choice === "reduce") return true;
    if (choice === "off") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  /**
   * Paint the preference. With `animate`, a change of palette spreads
   * from the top-left corner over a snapshot of the old theme (a short fade
   * when motion is reduced); a hidden page or one still loading changes at once.
   */
  function paint(animate = false) {
    const root = document.documentElement;
    // The host can confirm a save before the browser captures the old theme.
    // Starting another transition then forces the first update to run early,
    // leaving two identical snapshots. The queued render reads the latest choice.
    if (capturePending) return;
    if (animate && preference === root.dataset.appearance && resolved() === effective) return;
    if (
      !animate ||
      shellColor(preference, resolved()) === shellColor(root.dataset.appearance, effective) ||
      typeof document.startViewTransition !== "function" ||
      document.visibilityState !== "visible" ||
      document.readyState === "loading"
    ) {
      render();
      return;
    }
    root.dataset.themeSweep = reducedMotion() ? "fade" : "arc";
    // A newer change takes over the overlay, so only the last one cleans up.
    capturePending = true;
    const transition = document.startViewTransition(() => {
      capturePending = false;
      render();
    });
    // Chromium rejects ready when another preference supersedes this sweep.
    void transition.ready.catch((error) => {
      if (error?.name !== "AbortError") console.error("Theme transition failed", error);
    });
    sweep = transition;
    void transition.finished.then(() => {
      if (sweep !== transition) return;
      sweep = undefined;
      delete root.dataset.themeSweep;
    });
  }
  function render() {
    effective = resolved();
    document.documentElement.dataset.appearance = preference;
    document.documentElement.dataset.theme = effective;
    document.documentElement.style.colorScheme = effective;
    for (const button of document.querySelectorAll("[data-appearance-value]"))
      button.setAttribute("aria-checked", String(button.dataset.appearanceValue === preference));
    document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
      meta.removeAttribute("media");
      meta.content = shellColor(preference, effective);
    });
    window.dispatchEvent(new CustomEvent("formicand:appearance", { detail: { preference, effective } }));
  }
  paint();
  host.onChange((value) => {
    if (valid(value?.preference)) {
      hostRevision++;
      confirmedPreference = value.preference;
      hostEffective = validTheme(value.effective) ? value.effective : undefined;
      if (!pending) {
        preference = value.preference;
        paint(true);
      } else if (preference === "system" && value.preference === "system") paint(true);
    }
  });
  media.addEventListener("change", () => {
    if (preference === "system") paint(true);
  });
  async function choose(next) {
    if (!valid(next)) return;
    const currentRevision = ++revision;
    pending++;
    preference = next;
    paint(true);
    const status = document.querySelector("#appearance-status");
    try {
      const beforeSave = hostRevision;
      const saved = await host.set(preference);
      // A native update received during the save is newer than its returned snapshot.
      if (hostRevision === beforeSave) {
        confirmedPreference = saved.preference;
        hostEffective = validTheme(saved.effective) ? saved.effective : undefined;
      }
      if (currentRevision === revision) {
        preference = confirmedPreference;
        paint(true);
      }
      if (currentRevision === revision && status) status.textContent = "";
      // eslint-disable-next-line no-restricted-syntax -- the host can reject a preference write; the status line reports it and the previous preference is restored
    } catch {
      if (currentRevision === revision) {
        preference = confirmedPreference;
        paint(true);
      }
      if (currentRevision === revision && status)
        status.textContent = "外观偏好无法保存，请检查本机存储空间。";
    } finally {
      pending--;
    }
  }
  window.formicandAppearance = { preference: () => preference, set: (next) => void choose(next) };
  document.addEventListener(
    "DOMContentLoaded",
    () => {
      paint();
      const status = document.querySelector("#appearance-status");
      if (host.initial?.warning && status) status.textContent = host.initial.warning;
      for (const button of document.querySelectorAll("[data-appearance-value]"))
        button.addEventListener("click", () => void choose(button.dataset.appearanceValue));
    },
    { once: true }
  );
})();
