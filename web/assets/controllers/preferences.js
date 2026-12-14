// Applies the accessibility/format preferences before the first paint, then
// owns their changes. A page that never opens settings still reads them here.
(() => {
  const motionKey = "formicand.reduced-motion";
  const formatKey = "formicand.time-format";
  const sizeKey = "formicand.font-size";
  const fontSize = (value) => {
    const size = Number(value);
    return size >= 90 && size <= 150 && size % 10 === 0 ? size : 100;
  };
  const motionValues = ["system", "on", "off"];
  const formatValues = ["relative", "absolute"];
  const listeners = new Set();
  let motion = "system";
  let format = "relative";

  const read = (key) => {
    try {
      return localStorage.getItem(key);
      // eslint-disable-next-line no-restricted-syntax -- a blocked store still paints a usable default; the preference stays in memory for this session
    } catch {
      return null;
    }
  };
  const stored = read(motionKey);
  if (motionValues.includes(stored)) motion = stored;
  const storedFormat = read(formatKey);
  if (formatValues.includes(storedFormat)) format = storedFormat;
  let size = fontSize(read(sizeKey));

  function previewSize(value) {
    const slider = document.querySelector("#font-size");
    if (!slider) return;
    slider.value = String(value);
    slider.setAttribute("aria-valuetext", value + "%");
    slider.style.setProperty("--progress", ((value - 90) / 60) * 100 + "%");
    document.querySelector("#font-size-value").textContent = value + "%";
    document.querySelector("#font-size-preview").style.setProperty("--text-scale", String(value / 100));
    document.querySelector("#font-size-down").disabled = value === 90;
    document.querySelector("#font-size-up").disabled = value === 150;
    document.querySelector("#font-size-reset").hidden = value === 100;
  }

  function applySize(value) {
    size = fontSize(value);
    document.documentElement.style.setProperty("--text-scale", String(size / 100));
    document.documentElement.toggleAttribute("data-large-text", size >= 130);
    previewSize(size);
  }
  applySize(size);

  function commitSize(value) {
    applySize(value);
    save(sizeKey, String(size));
  }

  function paint() {
    // "system" leaves the attribute off so the media query stays in charge.
    if (motion === "system") delete document.documentElement.dataset.reducedMotion;
    else document.documentElement.dataset.reducedMotion = motion === "on" ? "reduce" : "off";
    document.documentElement.dataset.timeFormat = format;
    const motionSelect = document.querySelector("#reduced-motion-choices");
    const formatSelect = document.querySelector("#time-format-choices");
    if (motionSelect) motionSelect.value = motion;
    if (formatSelect) formatSelect.value = format;
    for (const listener of listeners) listener({ motion, format });
  }

  function save(key, value) {
    try {
      localStorage.setItem(key, value);
      // eslint-disable-next-line no-restricted-syntax -- saving is optional; a full or blocked store keeps the choice in memory for this session
    } catch {
      /* The session keeps the chosen preference. */
    }
  }

  paint();
  window.formicandPreferences = {
    motion: () => motion,
    format: () => format,
    setMotion(value) {
      if (!motionValues.includes(value) || value === motion) return;
      motion = value;
      save(motionKey, value);
      paint();
    },
    setFormat(value) {
      if (!formatValues.includes(value) || value === format) return;
      format = value;
      save(formatKey, value);
      paint();
    },
    onChange(listener) {
      if (typeof listener !== "function") return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
  window.addEventListener("storage", (event) => {
    if (event.key === sizeKey) applySize(event.newValue);
    else if (event.key === motionKey && motionValues.includes(event.newValue)) {
      motion = event.newValue;
      paint();
    } else if (event.key === formatKey && formatValues.includes(event.newValue)) {
      format = event.newValue;
      paint();
    }
  });
  document.addEventListener(
    "DOMContentLoaded",
    () => {
      const slider = document.querySelector("#font-size");
      if (slider) {
        previewSize(size);
        slider.addEventListener("input", () => previewSize(slider.valueAsNumber));
        slider.addEventListener("change", () => commitSize(slider.valueAsNumber));
        slider.addEventListener("pointercancel", () => previewSize(size));
        document.querySelector("#font-size-down").addEventListener("click", () => commitSize(size - 10));
        document.querySelector("#font-size-up").addEventListener("click", () => commitSize(size + 10));
        document.querySelector("#font-size-reset").addEventListener("click", () => commitSize(100));
      }
      document
        .querySelector("#reduced-motion-choices")
        ?.addEventListener("change", (event) => window.formicandPreferences.setMotion(event.target.value));
      document
        .querySelector("#time-format-choices")
        ?.addEventListener("change", (event) => window.formicandPreferences.setFormat(event.target.value));
      paint();
    },
    { once: true }
  );
})();
