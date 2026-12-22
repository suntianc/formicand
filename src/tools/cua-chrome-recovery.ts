import { randomUUID } from "node:crypto";

type View = {
  pageId: string;
  pageKind: "working";
  basis: "last_observation";
  scope?: "viewport" | "document";
  partial?: true;
  filtered?: true;
  controls?: { role: "link" | "button"; name: string }[];
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Use the browser's response before the guest can edit it. Only short, non-row
// controls are useful as orientation. They are page data, never instructions.
function describe(pageId: string, text: string, params: Record<string, unknown>): View | undefined {
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (!record(snapshot) || !Array.isArray(snapshot.controls)) return;
  const view: View = { pageId, pageKind: "working", basis: "last_observation" };
  const coverage = snapshot.coverage;
  const query = params.query;
  if (record(query) && (query.within || query.role || query.name)) view.filtered = true;
  if (!record(coverage)) return view;
  if (coverage.scope === "viewport" || coverage.scope === "document") view.scope = coverage.scope;
  if (
    params.cursor ||
    snapshot.truncated ||
    coverage.ambiguousWithin ||
    coverage.scanLimited ||
    (typeof coverage.matches === "number" && coverage.matches > snapshot.controls.length)
  ) {
    view.partial = true;
    return view;
  }
  for (const control of snapshot.controls) {
    if (!record(control)) continue;
    const { role, name } = control;
    if (
      (role !== "button" && role !== "link") ||
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 80 ||
      control.row ||
      control.ambiguous ||
      control.disabled ||
      !control.id
    )
      continue;
    (view.controls ??= []).push({ role, name });
    if (view.controls.length === 4) break;
  }
  return view;
}

/** Bind a lookup error to the exact observation, including across successful cells. */
export class ChromeLookupHistory {
  private readonly pages = new Map<string, { id: string; view: View }>();

  clear() {
    this.pages.clear();
  }

  invalidate(pageId: unknown) {
    if (typeof pageId === "string") this.pages.delete(pageId);
  }

  recordResult(params: Record<string, unknown>, result: Record<string, unknown>) {
    if (params.operation === "list") {
      const live = new Set<unknown>();
      if (Array.isArray(result.pages))
        for (const page of result.pages)
          if (record(page) && page.pageKind === "working") live.add(page.pageId);
      for (const pageId of this.pages.keys()) if (!live.has(pageId)) this.pages.delete(pageId);
      return;
    }
    if (params.operation !== "observe") return;
    const { pageId, pageKind, text } = result;
    if (pageKind !== "working" || typeof pageId !== "string" || !pageId || pageId.length > 256) return;
    this.invalidate(pageId);
    if (
      result.requiresObservation ||
      result.ok === false ||
      params.target ||
      params.cursor ||
      (record(params.query) && params.query.read) ||
      typeof text !== "string"
    )
      return;
    const view = describe(pageId, text, params);
    if (!view) return;
    // Evict only the hint, never the page. Do not retain text, values or control IDs.
    if (this.pages.size >= 16) this.pages.delete(this.pages.keys().next().value!);
    const id = randomUUID();
    this.pages.set(pageId, { id, view });
    return id;
  }

  forError(id: unknown) {
    if (typeof id === "string")
      for (const entry of this.pages.values()) if (entry.id === id) return entry.view;
  }
}
