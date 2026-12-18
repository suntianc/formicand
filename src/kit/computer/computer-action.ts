import type { GuiAction } from "./contracts.js";

export class ComputerUseError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly errorCode = status === 400
      ? "invalid_argument"
      : status === 403
        ? "access_denied"
        : status === 409
          ? "target_changed"
          : status === 502
            ? "invalid_driver_response"
            : "driver_failed",
    readonly dispatchStatus: "not_sent" | "sent" | "unknown" = "not_sent",
    readonly requiresObservation = dispatchStatus !== "not_sent",
    readonly parts?: { type: "sent"; key: "sent" | "unknown" | "not_sent" }
  ) {
    super(message);
  }
}
export const COMPUTER_KEYS = [
  "Meta",
  "Control",
  "Alt",
  "Shift",
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  ..."abcdefghijklmnopqrstuvwxyz0123456789".split("")
];
const KEY_ALIASES: Record<string, string> = {
  cmd: "Meta",
  command: "Meta",
  super: "Meta",
  win: "Meta",
  windows: "Meta",
  ctrl: "Control",
  ctl: "Control",
  option: "Alt",
  opt: "Alt",
  return: "Enter",
  esc: "Escape",
  del: "Delete",
  left: "ArrowLeft",
  right: "ArrowRight",
  up: "ArrowUp",
  down: "ArrowDown",
  pgup: "PageUp",
  pgdn: "PageDown"
};
const KEY_BY_NAME = new Map(COMPUTER_KEYS.map((key) => [key.toLowerCase(), key]));
const MODIFIERS = ["Meta", "Control", "Alt", "Shift"];
const KEY_HELP =
  'keys 是按键数组，一个主键加可选修饰键，例如 ["Enter"]、["Control","c"]、["Meta","Shift","z"]。可用：' +
  COMPUTER_KEYS.slice(0, 17).join("/") +
  "、单个字母或数字";

/** Accept common spellings (Return, ctrl, "ctrl+c", uppercase letters) and return canonical names. */
function computerKeys(value: unknown): string[] | undefined {
  const parts = (Array.isArray(value) ? value : [value]).flatMap((key) =>
    typeof key === "string" && key.length > 1 ? key.split("+") : [key]
  );
  const keys: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string") return;
    const name = part.trim().toLowerCase();
    const key = KEY_ALIASES[name] ?? KEY_BY_NAME.get(name);
    if (!key) return;
    keys.push(key);
  }
  if (
    keys.length < 1 ||
    keys.length > 5 ||
    new Set(keys).size !== keys.length ||
    keys.filter((key) => !MODIFIERS.includes(key)).length !== 1
  )
    return;
  return keys;
}

function point(x: unknown, y: unknown) {
  return typeof x === "number" &&
    typeof y === "number" &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= 0 &&
    y >= 0
    ? { x, y }
    : undefined;
}

export function computerAction(value: unknown): GuiAction {
  if (!value || typeof value !== "object") throw new ComputerUseError(400, "操作必须是对象");
  const action = value as Record<string, unknown>;
  switch (action.type) {
    case "restore":
      if (
        typeof action.restoreId === "string" &&
        action.restoreId.length > 0 &&
        action.restoreId.length <= 80
      )
        return { type: "restore", restoreId: action.restoreId };
      throw new ComputerUseError(400, "需要当前会话的一次性还原凭据");
    case "activate":
      return { type: "activate" };
    case "click":
      if (
        typeof action.x !== "number" ||
        typeof action.y !== "number" ||
        !Number.isFinite(action.x) ||
        !Number.isFinite(action.y) ||
        action.x < 0 ||
        action.y < 0 ||
        !["left", "right"].includes(String(action.button))
      )
        break;
      return { type: "click", x: action.x, y: action.y, button: action.button as "left" | "right" };
    case "double_click": {
      const at = point(action.x, action.y);
      if (!at) break;
      return { type: "double_click", ...at };
    }
    case "scroll": {
      const at = point(action.x, action.y);
      const amount = action.amount ?? 3;
      if (
        !at ||
        !["up", "down", "left", "right"].includes(String(action.direction)) ||
        typeof amount !== "number" ||
        !Number.isInteger(amount) ||
        amount < 1 ||
        amount > 50
      )
        break;
      return {
        type: "scroll",
        ...at,
        direction: action.direction as "up" | "down" | "left" | "right",
        amount
      };
    }
    case "drag": {
      const from = point(action.x, action.y);
      const to = point(action.toX, action.toY);
      if (!from || !to) break;
      return { type: "drag", ...from, toX: to.x, toY: to.y };
    }
    case "menu":
      if (
        !Array.isArray(action.path) ||
        action.path.length < 1 ||
        action.path.length > 16 ||
        !action.path.every(
          (label) => typeof label === "string" && label.trim() && label.length <= 256 && !label.includes("\0")
        )
      )
        break;
      return { type: "menu", path: action.path as string[] };
    case "type":
      if (
        typeof action.text !== "string" ||
        !action.text ||
        action.text.includes("\0") ||
        Buffer.byteLength(action.text) > 16_384
      )
        break;
      if (action.keys === undefined) return { type: "type", text: action.text };
      {
        const keys = computerKeys(action.keys);
        if (!keys) throw new ComputerUseError(400, "按键写法不对；" + KEY_HELP);
        return { type: "type", text: action.text, keys };
      }
    case "key": {
      const keys = computerKeys(action.keys);
      if (!keys) throw new ComputerUseError(400, "按键写法不对；" + KEY_HELP);
      return { type: "key", keys };
    }
    case "confirm":
    case "press":
    case "set_value": {
      if (
        typeof action.elementId !== "string" ||
        !action.elementId ||
        action.elementId.length > 256 ||
        action.elementId.includes("\0")
      )
        break;
      if (action.type === "press" || action.type === "confirm")
        return { type: action.type, elementId: action.elementId };
      if (
        typeof action.value !== "string" ||
        action.value.includes("\0") ||
        Buffer.byteLength(action.value) > 16_384
      )
        break;
      return { type: "set_value", elementId: action.elementId, value: action.value };
    }
  }
  throw new ComputerUseError(
    400,
    "不支持的操作或参数；使用 restore/activate/click/double_click/scroll/drag/menu/type/key/press/confirm/set_value"
  );
}
