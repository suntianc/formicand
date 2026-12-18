import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";

type Element = {
  elementId: string;
  parentId?: string;
  role: string;
  name: string;
  value?: string;
  enabled: boolean;
  actions: string[];
};
type Accessibility = { available: boolean; truncated: boolean; elements?: Element[] };
type Baseline = { lines: Map<string, string>; imageHash?: string };
export type ViewRequest = { sessionId: string; full?: boolean; paged?: boolean };

/** One control per line: ID, role without the AX prefix, quoted name and value, state and actions. */
export function elementLine(element: Element) {
  let line = `${element.elementId} ${element.role.replace(/^AX/, "")}`;
  if (element.name) line += ` ${JSON.stringify(element.name)}`;
  if (element.value) line += ` = ${JSON.stringify(element.value)}`;
  if (!element.enabled) line += " (disabled)";
  if (element.actions.length) line += ` [${element.actions.join(",")}]`;
  return line;
}

/** Unnamed containers without actions carry no information; their children move up a level. */
function shown(element: Element) {
  return Boolean(element.name || element.value || element.actions.length);
}

export function outline(elements: Element[]) {
  const childIndent = new Map<string, number>();
  const rows: string[] = [];
  const lines = new Map<string, string>();
  for (const element of elements) {
    const indent = (element.parentId && childIndent.get(element.parentId)) || 0;
    if (!shown(element)) {
      childIndent.set(element.elementId, indent);
      continue;
    }
    childIndent.set(element.elementId, indent + 1);
    const line = elementLine(element);
    lines.set(element.elementId, line);
    rows.push("  ".repeat(indent) + line);
  }
  return { text: rows.join("\n"), lines };
}

/**
 * The model reads observations as compact text and, after the first one in a window session,
 * only the controls that changed. Scripts keep the full structured observation in details.
 */
export function createComputerView() {
  const baselines = new Map<string, Baseline>();
  return {
    /** The compact accessibility view for the model, and whether the screenshot repeats the previous one. */
    render(observation: Record<string, unknown>, request: ViewRequest) {
      const previous = baselines.get(request.sessionId);
      const image = typeof observation.image === "string" ? observation.image : undefined;
      const imageHash = image && createHash("sha256").update(image).digest("hex");
      const imageUnchanged = Boolean(
        !request.full && !request.paged && imageHash && previous?.imageHash === imageHash
      );
      const tree = observation.accessibility as Accessibility | undefined;
      if (!tree?.elements?.length) {
        if (!request.paged)
          baselines.set(request.sessionId, { lines: previous?.lines ?? new Map(), imageHash });
        return { imageUnchanged };
      }
      const { text, lines } = outline(tree.elements);
      const full = () => ({ available: tree.available, truncated: tree.truncated, view: "full", text });
      let accessibility: Record<string, unknown>;
      if (request.full || request.paged || !previous) accessibility = full();
      else {
        const changed: string[] = [],
          added: string[] = [];
        for (const [id, line] of lines) {
          const before = previous.lines.get(id);
          if (before === undefined) added.push("+ " + line);
          else if (before !== line) changed.push("~ " + line);
        }
        // A truncated tree may simply not reach a control, so only a complete one reports removals.
        const removed = tree.truncated ? [] : [...previous.lines.keys()].filter((id) => !lines.has(id));
        if (changed.length + added.length > lines.size / 2) accessibility = full();
        else
          accessibility = {
            available: tree.available,
            truncated: tree.truncated,
            view: "changes",
            text:
              changed.length + added.length + removed.length === 0
                ? "与上次观察相比没有变化"
                : [
                    "与上次观察相比（~ 有变化，+ 新出现）：",
                    ...changed,
                    ...added,
                    ...(removed.length ? ["已消失：" + removed.join(", ")] : [])
                  ].join("\n")
          };
      }
      if (!request.paged) baselines.set(request.sessionId, { lines, imageHash });
      return { accessibility, imageUnchanged };
    }
  };
}

/** Use deltas only while the observations they depend on still reach the model. */
export function modelComputerView(pi: Partial<Pick<ExtensionAPI, "on">>) {
  let view = createComputerView();
  let current: string | undefined;
  const dependencies = new Set<string>();
  const reset = () => {
    view = createComputerView();
    dependencies.clear();
    current = undefined;
  };
  pi.on?.("context", ({ messages }) => {
    if (!dependencies.size) return;
    const pending = new Set(dependencies);
    for (const message of messages) {
      if (message.role !== "toolResult" || !pending.has(message.toolCallId)) continue;
      const block = message.content.at(0);
      // Archived previews and cleared messages have replaced the JSON body.
      if (!message.isError && block?.type === "text" && block.text.startsWith("{"))
        pending.delete(message.toolCallId);
    }
    if (pending.size) reset();
  });
  return {
    reset,
    render(observation: Record<string, unknown>, request: ViewRequest, id: string) {
      if (request.sessionId !== current || request.full || dependencies.size >= 32) reset();
      // Script calls consume structured details. Their observations may never
      // appear in the outer tool result, so they cannot anchor a model delta.
      if (id.startsWith("cua-rpc-")) {
        reset();
        return createComputerView().render(observation, request);
      }
      current = request.sessionId;
      if (!request.paged) dependencies.add(id);
      return view.render(observation, request);
    }
  };
}
