// Trusted mouse and keyboard input through Chrome's debugger API. Pages treat it like the user's
// own input. A working tab stays attached until it is no longer the Agent's, so a dialog its page
// opens on its own reaches the Agent too; Chrome shows its "started debugging this browser" bar
// meanwhile. Keeping a background tab rendering costs, so that runs only while the Agent acts.
const idleMs = 5000;
// A command the page never acknowledges fails instead of holding the Agent.
const commandMs = 4000;
// Chrome shows its bar on the first attach, which can push page content down.
const settleMs = 300;
const tabs = new Map();
// Tabs whose debugging bar the user dismissed. The Agent does not attach to them again.
const declined = new Set();

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  dialogs.delete(tabId);
  const entry = tabs.get(tabId);
  if (!entry) return;
  clearTimeout(entry.timer);
  tabs.delete(tabId);
  if (reason === "canceled_by_user") declined.add(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => declined.delete(tabId));
// What a page put on an HTML drag the debugger intercepted, by tab, until it is dropped.
const dragData = new Map();
// An alert, confirm, prompt or leave-page dialog holds its page until someone answers it.
const dialogs = new Map();
const dialogListeners = new Set();
// The file chooser a click opened, by tab, while an upload waits for it.
const choosers = new Map();
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method === "Input.dragIntercepted" && tabs.has(source.tabId)) dragData.set(source.tabId, params.data);
  if (method === "Page.fileChooserOpened") choosers.get(source.tabId)?.(params);
  if (method === "Page.javascriptDialogOpening" && tabs.has(source.tabId)) {
    const dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt };
    dialogs.set(source.tabId, dialog);
    for (const listener of dialogListeners) listener(source.tabId, dialog);
  }
  if (method === "Page.javascriptDialogClosed") dialogs.delete(source.tabId);
  // Acknowledged frames keep the screencast, and with it the tab's rendering, going.
  if (method === "Page.screencastFrame" && tabs.has(source.tabId))
    chrome.debugger
      .sendCommand(source, "Page.screencastFrameAck", { sessionId: params.sessionId })
      .catch(() => {
        /* The session ended with the tab or the debugger. */
      });
});

// A background tab draws no frames, and Chrome holds mouse and key events until the next one.
// A tiny screencast keeps it rendering; focus emulation lets keys take their default actions.
async function render(tabId, on) {
  await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: on });
  if (!on) {
    await chrome.debugger.sendCommand({ tabId }, "Page.stopScreencast");
    return;
  }
  await chrome.debugger.sendCommand({ tabId }, "Page.startScreencast", {
    format: "jpeg",
    quality: 1,
    maxWidth: 32,
    maxHeight: 32,
    everyNthFrame: 30
  });
}

// Starting and stopping run in order, so an action that comes as the tab goes idle keeps rendering.
function setRendering(tabId, entry, on) {
  entry.rendering = on;
  entry.switching = entry.switching
    .then(() => render(tabId, on))
    .then(
      () => true,
      () => false
    );
  return entry.switching;
}

function keepAlive(tabId, entry) {
  clearTimeout(entry.timer);
  if (entry.busy || !entry.rendering) return;
  entry.timer = setTimeout(() => {
    if (tabs.get(tabId) === entry && !entry.busy) void setRendering(tabId, entry, false);
  }, idleMs);
}

/** Attaches to a working tab unless the user declined it; it stays attached until `detachInput`. */
export async function watchTab(tabId) {
  if (declined.has(tabId)) return false;
  let entry = tabs.get(tabId);
  if (!entry) {
    entry = {
      busy: 0,
      rendering: false,
      ready: chrome.debugger
        .attach({ tabId }, "1.3")
        // Page events report the dialogs and file choosers of the page.
        .then(() => chrome.debugger.sendCommand({ tabId }, "Page.enable"))
        .then(() => new Promise((resolve) => setTimeout(resolve, settleMs)))
        .then(
          () => true,
          () => false
        )
    };
    entry.switching = entry.ready;
    tabs.set(tabId, entry);
  }
  const attached = await entry.ready;
  if (!attached && tabs.get(tabId) === entry) tabs.delete(tabId);
  return attached;
}

/** Attaches and keeps the tab rendering for input; returns false when trusted input is unavailable. */
export async function attachInput(tabId) {
  if (!(await watchTab(tabId))) return false;
  const entry = tabs.get(tabId);
  if (!entry) return false;
  const rendering = entry.rendering ? entry.switching : setRendering(tabId, entry, true);
  keepAlive(tabId, entry);
  if (await rendering) return true;
  if (tabs.get(tabId) === entry) entry.rendering = false;
  return false;
}

/** Lets go of a tab that is no longer the Agent's; a dialog it has not answered goes to the user. */
export function detachInput(tabId) {
  const entry = tabs.get(tabId);
  if (!entry) return;
  clearTimeout(entry.timer);
  tabs.delete(tabId);
  dialogs.delete(tabId);
  void entry.ready.then((attached) =>
    attached
      ? chrome.debugger.detach({ tabId }).catch(() => {
          /* The tab closed or the user already ended debugging. */
        })
      : undefined
  );
}

export function inputDeclined(tabId) {
  return declined.has(tabId);
}

/** Calls back with each dialog a working page opens. */
export function onDialog(listener) {
  dialogListeners.add(listener);
}

export function pendingDialog(tabId) {
  return dialogs.get(tabId);
}

const dialogKinds = { alert: "提示框", confirm: "确认框", prompt: "输入框", beforeunload: "离开页面确认" };
export function describeDialog(dialog) {
  const value =
    dialog.type === "prompt" && dialog.defaultPrompt
      ? "，默认值「" + dialog.defaultPrompt.slice(0, 100) + "」"
      : "";
  return (
    "网页弹出" +
    (dialogKinds[dialog.type] ?? "对话框") +
    "：「" +
    dialog.message.slice(0, 500) +
    "」" +
    value +
    "。页面在等回答，用 dialog 确定（accept: true）或取消后再继续"
  );
}

export async function answerDialog(tabId, accept, text) {
  await send(tabId, "Page.handleJavaScriptDialog", {
    accept,
    ...(text === undefined ? {} : { promptText: text })
  });
  dialogs.delete(tabId);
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

function jpegSize(base64) {
  const bytes = Uint8Array.from(atob(base64.slice(0, 65536)), (c) => c.charCodeAt(0));
  for (let i = 2; i + 8 < bytes.length;) {
    const marker = bytes[i + 1];
    // Start-of-frame markers, the ones that carry the image size.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return { width: (bytes[i + 7] << 8) | bytes[i + 8], height: (bytes[i + 5] << 8) | bytes[i + 6] };
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  throw Error("截图格式无法识别");
}

// At fractional Windows display scales Chromium can round the two JPEG dimensions independently.
async function resizeJpeg(data, width, height) {
  const source = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + data)).blob());
  const canvas = new OffscreenCanvas(width, height);
  try {
    canvas.getContext("2d").drawImage(source, 0, 0, width, height);
  } finally {
    source.close();
  }
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  const reader = new FileReader();
  return new Promise((resolve, reject) => {
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** The visible part of the page as JPEG, one image pixel per CSS pixel, the unit input takes. */
export async function captureViewport(tabId, exactSize) {
  const { cssVisualViewport: view } = await send(tabId, "Page.getLayoutMetrics");
  const width = Math.round(view.clientWidth),
    height = Math.round(view.clientHeight);
  const shot = async (scale) =>
    (
      await send(tabId, "Page.captureScreenshot", {
        format: "jpeg",
        quality: 80,
        clip: { x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight, scale }
      })
    ).data;
  // A high-density display can return more pixels than CSS pixels; scale those back once per tab.
  const entry = tabs.get(tabId);
  let data = await shot(entry.shotScale ?? 1);
  let actual = jpegSize(data);
  if (Math.abs(actual.width - width) > 1) {
    entry.shotScale = ((entry.shotScale ?? 1) * width) / actual.width;
    data = await shot(entry.shotScale);
    if (exactSize) actual = jpegSize(data);
  }
  if (exactSize && (actual.width !== width || actual.height !== height))
    data = await resizeJpeg(data, width, height);
  return { data, width, height };
}

// Moves the pressed mouse in steps. An HTML drag the page starts is intercepted and dropped at the end.
async function drag(tabId, input) {
  const at = (type, x, y, extra) =>
    send(tabId, "Input.dispatchMouseEvent", { type, x, y, button: "left", ...extra });
  dragData.delete(tabId);
  await send(tabId, "Input.setInterceptDrags", { enabled: true });
  try {
    await at("mouseMoved", input.x, input.y, { button: "none" });
    await at("mousePressed", input.x, input.y, { buttons: 1, clickCount: 1 });
    const steps = 12;
    for (let n = 1; n <= steps && !dragData.has(tabId); n++) {
      const x = input.x + ((input.toX - input.x) * n) / steps,
        y = input.y + ((input.toY - input.y) * n) / steps;
      await at("mouseMoved", x, y, { buttons: 1 });
      await pause(16);
    }
    const data = dragData.get(tabId);
    if (data)
      for (const type of ["dragEnter", "dragOver", "drop"])
        await send(tabId, "Input.dispatchDragEvent", { type, x: input.toX, y: input.toY, data });
    await at("mouseReleased", input.toX, input.toY, { buttons: 0, clickCount: 1 });
  } finally {
    dragData.delete(tabId);
    await send(tabId, "Input.setInterceptDrags", { enabled: false });
  }
}

// Clicks what opens the file chooser, which the debugger holds back from the screen, and hands
// the chosen field to the page script under the command's token: the script sets the files.
async function upload(tabId, input, click) {
  const opened = new Promise((resolve) => choosers.set(tabId, resolve));
  await send(tabId, "Page.setInterceptFileChooserDialog", { enabled: true });
  try {
    await click();
    const chooser = await Promise.race([opened, pause(3000)]);
    if (!chooser) throw Error("点击后没有打开文件选择");
    if (chooser.mode === "selectSingle" && input.count > 1) throw Error("这个文件框只能选一个文件");
    const { object } = await send(tabId, "DOM.resolveNode", { backendNodeId: chooser.backendNodeId });
    const { result } = await send(tabId, "Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration:
        "function(t){this.dispatchEvent(new CustomEvent(t,{bubbles:true,composed:true}));return this.files.length}",
      arguments: [{ value: input.token }],
      returnByValue: true
    });
    if (result.value !== input.count) throw Error("网页没有接收文件");
    return "已选择 " + input.count + " 个文件，请重新观察结果";
  } finally {
    choosers.delete(tabId);
    await send(tabId, "Page.setInterceptFileChooserDialog", { enabled: false });
  }
}

/**
 * Performs one input that the page script resolved to viewport coordinates or the focused element.
 * Returns the reply text when the input has its own.
 */
export async function performInput(tabId, input, mac) {
  const mouse = (type, extra) =>
    send(tabId, "Input.dispatchMouseEvent", { type, x: input.x, y: input.y, ...extra });
  const click = async () => {
    const button = input.button ?? "left";
    if (!input.positioned) await mouse("mouseMoved", { button: "none" });
    for (let count = 1; count <= (input.double ? 2 : 1); count++) {
      await mouse("mousePressed", { button, buttons: button === "right" ? 2 : 1, clickCount: count });
      await pause(30);
      await mouse("mouseReleased", { button, buttons: 0, clickCount: count });
    }
  };
  switch (input.kind) {
    case "click":
      await click();
      return;
    case "upload":
      return await upload(tabId, input, click);
    case "hover":
      await mouse("mouseMoved", { button: "none" });
      return;
    case "drag":
      await drag(tabId, input);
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
