const platform =
  globalThis.window?.formicandDesktop?.capabilities?.platform ||
  globalThis.navigator?.userAgentData?.platform ||
  // eslint-disable-next-line no-restricted-syntax -- browsers without UA Client Hints need navigator.platform to label the keyboard modifier.
  globalThis.navigator?.platform ||
  "";
const appleKeyboard = /^(darwin|mac|iphone|ipad|ipod)/i.test(platform);

export function isPrimaryModifier(event) {
  return (
    !event.altKey &&
    !event.shiftKey &&
    (appleKeyboard ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
  );
}

export function primaryShortcut(key) {
  return appleKeyboard ? `⌘${key}` : `Ctrl + ${key}`;
}

export function labelShellShortcuts(root) {
  for (const button of root.querySelectorAll("[data-shortcut-key]")) {
    const key = button.dataset.shortcutKey;
    button.setAttribute("aria-keyshortcuts", `${appleKeyboard ? "Meta" : "Control"}+${key}`);
    const hint = button.querySelector("kbd");
    if (hint) hint.textContent = primaryShortcut(key);
  }
}

export function bindRadioGroupKeys(root) {
  root.addEventListener("keydown", (event) => {
    if (
      event.defaultPrevented ||
      !["ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)
    )
      return;
    const group = event.target.closest?.('[role="radiogroup"]');
    if (!group || !event.target.matches('button[role="radio"]')) return;
    const radios = [...group.querySelectorAll('button[role="radio"]:enabled')];
    const index = radios.indexOf(event.target);
    if (index < 0) return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? radios.length - 1
          : (index + (event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1) + radios.length) %
            radios.length;
    radios[next].focus();
    radios[next].click();
  });
}
