export const DEFAULT_AX_ELEMENTS = 200;
export const MAX_AX_ELEMENTS = 1200;
/** A public element ID names one control for the whole window session; act accepts it only while the latest observation lists it. */
export interface ComputerAccessibilityElement {
  elementId: string;
  parentId?: string;
  role: string;
  name: string;
  value?: string;
  enabled: boolean;
  actions: Array<"press" | "confirm" | "set_value">;
}
export interface DriverAccessibilityElement extends ComputerAccessibilityElement {
  path: number[];
  identity: string;
  fingerprint: string;
  /** Session-stable public ID, assigned after capture. */
  ref?: string;
}
export interface AXPageAnchor {
  path: number[];
  identities: string[];
}
export interface DriverAccessibility {
  next?: AXPageAnchor;
  incomplete?: boolean;
  elements: DriverAccessibilityElement[];
  truncated: boolean;
  available: boolean;
}
export type ComputerWaitCondition =
  | { type: "accessibility_text"; text: string; state: "present" | "absent" }
  | {
      type: "element";
      role?: string;
      name?: string;
      value?: string;
      state: "present" | "absent" | "enabled";
    };

function boundedText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length <= maximum && !value.includes("\0");
}

/** Validate the trusted driver boundary too; omit opaque native identity data from public results. */
export function driverAccessibility(value: unknown, maxElements = DEFAULT_AX_ELEMENTS): DriverAccessibility {
  if (!value || typeof value !== "object") throw new Error("辅助功能树格式无效");
  const tree = value as DriverAccessibility;
  if (
    !Array.isArray(tree.elements) ||
    tree.elements.length > maxElements ||
    typeof tree.available !== "boolean" ||
    typeof tree.truncated !== "boolean"
  )
    throw new Error("辅助功能树超限或格式无效");
  const ids = new Set<string>();
  const elements = tree.elements.map((element) => {
    if (
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- elements 来自按 unknown 校验后断言的驱动载荷，数组元素在运行期可能为 null
      !element ||
      !boundedText(element.elementId, 128) ||
      !element.elementId ||
      ids.has(element.elementId) ||
      !boundedText(element.role, 128) ||
      !element.role ||
      !boundedText(element.name, 512) ||
      (element.value !== undefined && !boundedText(element.value, 512)) ||
      (element.parentId !== undefined && !ids.has(element.parentId)) ||
      typeof element.enabled !== "boolean" ||
      !Array.isArray(element.actions) ||
      element.actions.length > 3 ||
      element.actions.some((action) => !["press", "confirm", "set_value"].includes(action)) ||
      new Set(element.actions).size !== element.actions.length ||
      !Array.isArray(element.path) ||
      element.path.length > 32 ||
      element.path.some((index) => !Number.isSafeInteger(index) || index < 0 || index > 100_000) ||
      !boundedText(element.identity, 128) ||
      !element.identity ||
      !boundedText(element.fingerprint, 128) ||
      !element.fingerprint
    )
      throw new Error("辅助功能控件格式无效");
    ids.add(element.elementId);
    const secure = element.role === "AXSecureTextField";
    return {
      elementId: element.elementId,
      ...(element.parentId ? { parentId: element.parentId } : {}),
      role: element.role,
      name: element.name,
      ...(!secure && element.value !== undefined ? { value: element.value } : {}),
      enabled: element.enabled,
      actions: secure ? [] : [...element.actions],
      path: [...element.path],
      identity: element.identity,
      fingerprint: element.fingerprint
    };
  });
  const next = (value as { next?: AXPageAnchor | null }).next;
  const { incomplete } = tree;
  if (incomplete !== undefined && typeof incomplete !== "boolean") throw Error("无效的辅助功能扫描状态");
  if (
    next !== undefined &&
    (typeof next !== "object" ||
      next === null ||
      !tree.available ||
      !tree.truncated ||
      !Array.isArray(next.path) ||
      next.path.length > 32 ||
      next.path.some((i) => !Number.isSafeInteger(i) || i < 0 || i > 100_000) ||
      !Array.isArray(next.identities) ||
      next.identities.length !== next.path.length + 1 ||
      next.identities.some((id) => !boundedText(id, 128) || !id))
  )
    throw Error("无效的辅助功能续读位置");
  return {
    elements,
    available: tree.available,
    truncated: tree.truncated,
    ...(next ? { next } : {}),
    ...(incomplete !== undefined ? { incomplete } : {})
  };
}

export function accessibilityObservation(tree: DriverAccessibility | undefined) {
  if (!tree) return undefined;
  const refs = new Map(tree.elements.map((element) => [element.elementId, element.ref ?? element.elementId]));
  return {
    available: tree.available,
    truncated: tree.truncated,
    elements: tree.elements.map(
      ({ path: _path, identity: _identity, fingerprint: _fingerprint, ref: _ref, ...element }) => ({
        ...element,
        elementId: refs.get(element.elementId)!,
        ...(element.parentId ? { parentId: refs.get(element.parentId) ?? element.parentId } : {})
      })
    )
  };
}

/** Give each native control the same short ID for as long as the window session sees it. */
export function assignElementRefs(tree: DriverAccessibility, refs: Map<string, string>) {
  const seen = new Set<string>();
  for (const element of tree.elements) {
    // Two controls can share a native hash; the later one is told apart by its position.
    const key = seen.has(element.identity) ? `${element.identity}/${element.elementId}` : element.identity;
    seen.add(key);
    let ref = refs.get(key);
    if (!ref) {
      ref = `e${refs.size + 1}`;
      refs.set(key, ref);
    }
    element.ref = ref;
  }
}

export function computerWaitCondition(input: unknown): ComputerWaitCondition {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("等待条件必须是对象");
  const condition = input as Record<string, unknown>;
  if (
    condition.type === "accessibility_text" &&
    boundedText(condition.text, 512) &&
    condition.text.trim() &&
    ["present", "absent"].includes(String(condition.state))
  )
    return {
      type: "accessibility_text",
      text: condition.text,
      state: condition.state as "present" | "absent"
    };
  if (condition.type === "element" && ["present", "absent", "enabled"].includes(String(condition.state))) {
    const { role, name, value } = condition;
    if (
      (role !== undefined && (!boundedText(role, 128) || !role.trim())) ||
      (name !== undefined && (!boundedText(name, 512) || !name.trim())) ||
      (value !== undefined && !boundedText(value, 512)) ||
      (!role && !name)
    )
      throw new Error("控件等待条件至少需要非空 role 或 name，字段必须在长度限制内");
    return {
      type: "element",
      state: condition.state as "present" | "absent" | "enabled",
      ...(role !== undefined ? { role } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(value !== undefined ? { value } : {})
    };
  }
  throw new Error("不支持的等待条件；使用 accessibility_text 或 element");
}

export function elementText(element: ComputerAccessibilityElement) {
  return [element.role, element.name, element.value].filter(Boolean).join(" · ");
}

function matchesElement(element: ComputerAccessibilityElement, condition: ComputerWaitCondition) {
  if (condition.type === "accessibility_text") return elementText(element).includes(condition.text);
  return (
    // Observations show roles without the AX prefix, so either spelling matches.
    (condition.role === undefined || element.role.replace(/^AX/, "") === condition.role.replace(/^AX/, "")) &&
    (condition.name === undefined || element.name === condition.name) &&
    (condition.value === undefined || element.value === condition.value) &&
    (condition.state !== "enabled" || element.enabled)
  );
}

function matchingRange(elements: ComputerAccessibilityElement[], condition: ComputerWaitCondition) {
  if (condition.type !== "accessibility_text" || !condition.text.includes("\n")) {
    const index = elements.findIndex((el) => matchesElement(el, condition));
    return index < 0 ? undefined : { first: index, last: index };
  }
  const lines = elements.map(elementText);
  const start = lines.join("\n").indexOf(condition.text);
  if (start < 0) return undefined;
  const end = start + condition.text.length - 1;
  let offset = 0,
    first = -1;
  for (const [index, line] of lines.entries()) {
    const next = offset + line.length + 1;
    if (first < 0 && start < next) first = index;
    if (end < next) return { first, last: index };
    offset = next;
  }
}

/** Limit model feedback from an automatic deep scan. Keep the match, nearby controls and their real parents. */
export function waitFeedback<
  T extends { accessibilityText?: string; accessibility?: ReturnType<typeof accessibilityObservation> }
>(observation: T, condition: ComputerWaitCondition): T {
  const tree = observation.accessibility;
  if (!tree) return observation;
  const elements = tree.elements;
  const match = matchingRange(elements, condition);
  const matchText =
    match &&
    elements
      .slice(match.first, match.last + 1)
      .map(elementText)
      .join("\n");
  const withEvidence = (text?: string) =>
    matchText && !text?.includes(matchText) ? (matchText + "\n" + (text ?? "")).slice(0, 16_000) : text;
  if (elements.length <= DEFAULT_AX_ELEMENTS)
    return { ...observation, accessibilityText: withEvidence(observation.accessibilityText) };
  const selected = new Set<string>();
  const byId = new Map(elements.map((el) => [el.elementId, el]));
  function include(element: ComputerAccessibilityElement) {
    const branch: string[] = [];
    let current: ComputerAccessibilityElement | undefined = element;
    while (current && !selected.has(current.elementId)) {
      branch.push(current.elementId);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    if (selected.size + branch.length <= DEFAULT_AX_ELEMENTS) for (const id of branch) selected.add(id);
  }
  if (match) {
    include(elements[match.last]);
    for (let i = match.first; i <= match.last; i++) include(elements[i]);
  }
  const start = Math.max(0, (match?.first ?? 0) - 15);
  for (let i = start; i < elements.length && selected.size < DEFAULT_AX_ELEMENTS; i++) include(elements[i]);
  const nearby = elements.filter((el) => selected.has(el.elementId));
  return {
    ...observation,
    accessibility: { ...tree, elements: nearby, truncated: true },
    accessibilityText: match
      ? withEvidence(nearby.map(elementText).join("\n").slice(0, 16_000))
      : observation.accessibilityText
  };
}

export function waitConditionMet(
  frame: { accessibilityText?: string; accessibility?: DriverAccessibility },
  condition: ComputerWaitCondition
) {
  // Absence cannot be established from unavailable or truncated accessibility data.
  if (frame.accessibility?.available === false) return false;
  if (condition.type === "accessibility_text") {
    if (!frame.accessibility && typeof frame.accessibilityText !== "string") return false;
    const present =
      frame.accessibilityText?.includes(condition.text) ||
      (frame.accessibility && matchingRange(frame.accessibility.elements, condition));
    return condition.state === "present"
      ? Boolean(present)
      : !present && frame.accessibility?.truncated === false;
  }
  if (!frame.accessibility) return false;
  const present = frame.accessibility.elements.some((el) => matchesElement(el, condition));
  return condition.state === "absent" ? !present && !frame.accessibility.truncated : present;
}
