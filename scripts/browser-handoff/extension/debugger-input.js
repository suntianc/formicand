// Trusted mouse and keyboard input through Chrome's debugger API. Pages treat it like the user's
// own input. A tab stays attached only while the Agent acts on it, so Chrome's "started debugging
// this browser" bar disappears a few seconds after the last action.
const idleMs = 5000;
// A command the page never acknowledges fails instead of holding the Agent.
const commandMs = 4000;
// Chrome shows its bar on the first attach, which can push page content down.
const settleMs = 300;
const tabs = new Map();
// Tabs whose debugging bar the user dismissed. The Agent does not attach to them again.
const declined = new Set();

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  const entry = tabs.get(tabId);
  if (!entry) return;
  clearTimeout(entry.timer);
  tabs.delete(tabId);
  if (reason === "canceled_by_user") declined.add(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => declined.delete(tabId));
// Acknowledged frames keep the screencast, and with it the tab's rendering, going.
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method === "Page.screencastFrame" && tabs.has(source.tabId))
    chrome.debugger
      .sendCommand(source, "Page.screencastFrameAck", { sessionId: params.sessionId })
      .catch(() => {
        /* The session ended with the tab or the debugger. */
      });
});

// A background tab draws no frames, and Chrome holds mouse and key events until the next one.
// A tiny screencast keeps it rendering; focus emulation lets keys take their default actions.
async function keepRendering(tabId) {
  await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true });
  await chrome.debugger.sendCommand({ tabId }, "Page.startScreencast", {
    format: "jpeg",
    quality: 1,
    maxWidth: 32,
    maxHeight: 32,
    everyNthFrame: 30
  });
}

function keepAlive(tabId, entry) {
  clearTimeout(entry.timer);
  if (entry.busy) return;
  entry.timer = setTimeout(() => {
    if (tabs.get(tabId) !== entry) return;
    tabs.delete(tabId);
    chrome.debugger.detach({ tabId }).catch(() => {
      /* The tab closed or the user already ended debugging. */
    });
  }, idleMs);
}

/** Attaches to the tab unless the user declined it; returns false when trusted input is unavailable. */
export async function attachInput(tabId) {
  if (declined.has(tabId)) return false;
  let entry = tabs.get(tabId);
  if (!entry) {
    entry = {
      busy: 0,
      ready: chrome.debugger
        .attach({ tabId }, "1.3")
        .then(() => keepRendering(tabId))
        .then(() => new Promise((resolve) => setTimeout(resolve, settleMs)))
        .then(
          () => true,
          () => false
        )
    };
    tabs.set(tabId, entry);
  }
  keepAlive(tabId, entry);
  const attached = await entry.ready;
  if (!attached && tabs.get(tabId) === entry) {
    clearTimeout(entry.timer);
    tabs.delete(tabId);
  }
  return attached;
}

export function inputDeclined(tabId) {
  return declined.has(tabId);
}

async function send(tabId, method, params) {
  const entry = tabs.get(tabId);
  if (!entry || !(await entry.ready)) throw Error("调试连接已断开");
  entry.busy++;
  clearTimeout(entry.timer);
  let timer;
  try {
    return await Promise.race([
      chrome.debugger.sendCommand({ tabId }, method, params),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("页面没有响应输入")), commandMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
    entry.busy--;
    keepAlive(tabId, entry);
  }
}

const modifierBits = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const named = {
  Enter: { keyCode: 13, text: "\r" },
  Tab: { keyCode: 9 },
  Escape: { keyCode: 27 },
  Backspace: { keyCode: 8 },
  Delete: { keyCode: 46 },
  ArrowUp: { keyCode: 38 },
  ArrowDown: { keyCode: 40 },
  ArrowLeft: { keyCode: 37 },
  ArrowRight: { keyCode: 39 },
  Home: { keyCode: 36 },
  End: { keyCode: 35 },
  PageUp: { keyCode: 33 },
  PageDown: { keyCode: 34 },
  Space: { key: " ", keyCode: 32, text: " " }
};
for (let n = 1; n <= 12; n++) named["F" + n] = { keyCode: 111 + n };
// Chrome on macOS runs editing shortcuts as commands rather than from the key itself.
const macCommands = { "Meta+a": "selectAll", "Meta+z": "undo", "Meta+Shift+z": "redo" };
const modifierOrder = ["Control", "Alt", "Meta", "Shift"];

/** Parses "Enter", "Shift+Tab" or "Meta+A" into one key press; returns null for an unknown key. */
export function parseKeys(keys) {
  const parts = keys.split("+");
  const name = parts.pop();
  const mods = parts.map((p) => (p === "Ctrl" ? "Control" : p === "Cmd" ? "Meta" : p));
  if (mods.some((m) => !(m in modifierBits))) return null;
  const modifiers = mods.reduce((bits, m) => bits | modifierBits[m], 0);
  const combo = [...modifierOrder.filter((m) => mods.includes(m)), name.toLowerCase()].join("+");
  if (named[name]) {
    const { key = name, keyCode, text } = named[name];
    return { key, code: name, keyCode, text, modifiers, combo };
  }
  if (!/^[A-Za-z0-9]$/.test(name)) return null;
  const letter = /[A-Za-z]/.test(name);
  const key = letter && mods.includes("Shift") ? name.toUpperCase() : name.toLowerCase();
  const shortcut = mods.some((m) => m !== "Shift");
  return {
    key,
    code: letter ? "Key" + name.toUpperCase() : "Digit" + name,
    keyCode: name.toUpperCase().charCodeAt(0),
    text: shortcut ? undefined : key,
    modifiers,
    combo
  };
}

async function pressKey(tabId, press, mac) {
  const base = {
    modifiers: press.modifiers,
    key: press.key,
    code: press.code,
    windowsVirtualKeyCode: press.keyCode,
    nativeVirtualKeyCode: press.keyCode
  };
  const command = mac ? macCommands[press.combo] : undefined;
  await send(tabId, "Input.dispatchKeyEvent", {
    ...base,
    type: press.text ? "keyDown" : "rawKeyDown",
    ...(press.text ? { text: press.text, unmodifiedText: press.text } : {}),
    ...(command ? { commands: [command] } : {})
  });
  await send(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Performs one input that the page script resolved to viewport coordinates or the focused element. */
export async function performInput(tabId, input, mac) {
  const mouse = (type, extra) =>
    send(tabId, "Input.dispatchMouseEvent", { type, x: input.x, y: input.y, ...extra });
  switch (input.kind) {
    case "click": {
      const button = input.button ?? "left";
      await mouse("mouseMoved", { button: "none" });
      for (let count = 1; count <= (input.double ? 2 : 1); count++) {
        await mouse("mousePressed", { button, buttons: button === "right" ? 2 : 1, clickCount: count });
        await pause(30);
        await mouse("mouseReleased", { button, buttons: 0, clickCount: count });
      }
      return;
    }
    case "hover":
      await mouse("mouseMoved", { button: "none" });
      return;
    case "scroll": {
      const step = 100 * input.amount;
      const [deltaX, deltaY] = {
        up: [0, -step],
        down: [0, step],
        left: [-step, 0],
        right: [step, 0]
      }[input.direction];
      await mouse("mouseMoved", { button: "none" });
      await send(tabId, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: input.x,
        y: input.y,
        deltaX,
        deltaY
      });
      return;
    }
    case "type":
      // Inserts text the way an input method does: one trusted beforeinput and input event.
      if (input.text) await send(tabId, "Input.insertText", { text: input.text });
      else await pressKey(tabId, parseKeys("Backspace"), mac);
      return;
    case "press":
      for (let n = 0; n < (input.repeat ?? 1); n++) await pressKey(tabId, parseKeys(input.keys), mac);
      return;
    default:
      throw Error("不支持的输入");
  }
}
