// Runs before styles for the first paint, then attaches only the settings control.
(() => {
  const materialKey = "formicand.window-material";
  const host = window.formicandDesktop.appearance;
  const windowMaterial = window.formicandDesktop.windowMaterial?.material;
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const valid = (value) => ["system", "light", "dark"].includes(value);
  const validTheme = (value) => ["light", "dark"].includes(value);
  const materialAvailable = typeof windowMaterial === "string" && windowMaterial !== "none";
  let materialPreference = "on";
  try {
    const saved = localStorage.getItem(materialKey);
    if (saved === "on" || saved === "off") materialPreference = saved;
    // eslint-disable-next-line no-restricted-syntax -- a blocked store keeps the host material visible, which is the platform default
  } catch {
    /* The host material stays on. */
  }
  let preference = valid(host.initial?.preference) ? host.initial.preference : "system";
  let hostEffective = validTheme(host.initial?.effective) ? host.initial.effective : undefined;
  let effective;
  let pending = 0;
  let revision = 0;
  let hostRevision = 0;
  let confirmedPreference = preference;
  // The theme change in flight; the native material stays hidden until it ends.
  let sweep;
  function paintMaterial() {
    // Use the painted backdrop when the host provides no native material, and
    // during a theme change: the host repaints its material at once, which
    // would show through the old theme's snapshot.
    document.documentElement.dataset.windowMaterial =
      materialAvailable && materialPreference === "on" && !sweep ? windowMaterial : "none";
    const toggle = document.querySelector("#window-material-toggle");
    if (toggle) toggle.setAttribute("aria-checked", String(materialAvailable && materialPreference === "on"));
    const row = document.querySelector("#window-material-row");
    if (row) row.hidden = !materialAvailable;
  }
  const resolved = () =>
    preference === "system" ? (hostEffective ?? (media.matches ? "dark" : "light")) : preference;
  function reducedMotion() {
    const choice = document.documentElement.dataset.reducedMotion;
    if (choice === "reduce") return true;
    if (choice === "off") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  /**
   * Paint the preference. With `animate`, a change of light or dark spreads
   * from the top-left corner over a snapshot of the old theme (a short fade
   * when motion is reduced); a hidden page or one still loading changes at once.
   */
  function paint(animate = false) {
    const root = document.documentElement;
    if (
      !animate ||
      resolved() === effective ||
      typeof document.startViewTransition !== "function" ||
      document.visibilityState !== "visible" ||
      document.readyState === "loading"
    ) {
      render();
      return;
    }
    root.dataset.themeSweep = reducedMotion() ? "fade" : "arc";
    // A newer change takes over the overlay, so only the last one cleans up.
    const transition = document.startViewTransition(render);
    sweep = transition;
    paintMaterial();
    void transition.finished.then(() => {
      if (sweep !== transition) return;
      sweep = undefined;
      delete root.dataset.themeSweep;
      paintMaterial();
    });
  }
  function render() {
    effective = resolved();
    document.documentElement.dataset.appearance = preference;
    document.documentElement.dataset.theme = effective;
    paintMaterial();
    document.documentElement.style.colorScheme = effective;
    for (const button of document.querySelectorAll("[data-appearance-value]"))
      button.setAttribute("aria-checked", String(button.dataset.appearanceValue === preference));
    document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
      meta.removeAttribute("media");
      meta.content = effective === "dark" ? "#0b0b0c" : "#f2f2f4";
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
  window.formicandWindowMaterial = {
    available: () => materialAvailable,
    enabled: () => materialAvailable && materialPreference === "on",
    set(value) {
      materialPreference = value ? "on" : "off";
      try {
        localStorage.setItem(materialKey, materialPreference);
        // eslint-disable-next-line no-restricted-syntax -- a blocked store keeps the material visible for this session; the platform default is the safe outcome
      } catch {
        /* The host material stays on. */
      }
      paintMaterial();
    }
  };
  document.addEventListener(
    "DOMContentLoaded",
    () => {
      paint();
      const status = document.querySelector("#appearance-status");
      if (host.initial?.warning && status) status.textContent = host.initial.warning;
      for (const button of document.querySelectorAll("[data-appearance-value]"))
        button.addEventListener("click", () => void choose(button.dataset.appearanceValue));
      document
        .querySelector("#window-material-toggle")
        ?.addEventListener("click", () =>
          window.formicandWindowMaterial.set(!window.formicandWindowMaterial.enabled())
        );
    },
    { once: true }
  );
})();
