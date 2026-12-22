import { setTimeout as delay } from "node:timers/promises";
import { workingSnapshot, type WorkingSnapshot } from "./observation-format.js";

type Command = {
  operation: string;
  pageId?: string;
  elementId?: string;
  expectDownload?: boolean;
  query?: unknown;
  cursor?: unknown;
};
type Result = Record<string, unknown>;
type Observe = { operation: "observe"; pageId: string };
type Execute<C> = (command: C | Observe) => Promise<Result>;
type Page = Extract<WorkingSnapshot, { controls: unknown }>;
type Control = Page["controls"][number];
/** What the last observation showed. Only a whole page can tell that a click changed nothing. */
type Seen = { controls: Map<string, Control>; content?: string };

// These expire every control ID, so the next step on the page always needs a new observation.
const consuming = new Set(["click", "fill", "select"]);
// Milliseconds after the input. The later looks are for a page that has not reacted to a click yet.
const clickLooks = [250, 600, 1200];
const fieldLooks = [100];
// Observing a page that is still loading answers slowly. The receipt does not wait for every look.
const lookDeadline = 5000;
const maxPages = 32;
// The extension ends a receipt this way unless a dialog, a new tab or a finished check answers it.
const asksToObserve = /[，。]请(?:重新)?(?:观察|核对)[^，。]*。?$/u;

function contentOf(page: Page) {
  const controls = page.controls.map(({ id: _id, focused: _focused, ...control }) => control);
  return JSON.stringify([page.title, page.text, controls]);
}
const sameControl = (a: Control, b: Control) => a.role === b.role && a.name === b.name && a.row === b.row;
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Runs one session's browser_handoff calls. A click, fill or select the model
 * makes directly answers with the page it left behind, ready for the next one.
 */
export function handoffCalls() {
  const pages = new Map<string, Seen>();
  let queue: Promise<unknown> = Promise.resolve();

  function remember(result: Result, whole: boolean): Page | undefined {
    const page = workingSnapshot(result);
    if (!page || !("controls" in page) || typeof result.pageId !== "string") return;
    pages.delete(result.pageId);
    pages.set(result.pageId, {
      controls: new Map(page.controls.flatMap((control) => (control.id ? [[control.id, control]] : []))),
      ...(whole && { content: contentOf(page) })
    });
    for (const id of pages.keys()) if (pages.size > maxPages) pages.delete(id);
    return page;
  }

  /** The page after an input, whether it still looks as before, or why it could not be read. */
  async function look<C extends Command>(
    input: C,
    pageId: string,
    looks: number[],
    before: Seen | undefined,
    execute: Execute<C>,
    signal?: AbortSignal
  ) {
    const started = Date.now();
    const target = before?.controls.get(input.elementId ?? "");
    let seen: { result: Result; page: Page; unchanged: boolean } | undefined;
    let problem = "";
    for (const at of looks) {
      if (Date.now() - started > lookDeadline) break;
      await delay(Math.max(0, started + at - Date.now()), undefined, { signal });
      const result = await execute({ operation: "observe", pageId });
      const page = remember(result, true);
      if (!page) {
        // The page is navigating, or a dialog holds it and this says so.
        seen = undefined;
        problem = String(result.text);
        continue;
      }
      seen = { result, page, unchanged: contentOf(page) === before?.content };
      // A button the click disabled is usually waiting for the server, and the page stands still.
      const busy =
        target && page.controls.some((control) => control.disabled && sameControl(control, target));
      if (!seen.unchanged && !busy) break;
    }
    return seen ?? { problem };
  }

  async function act<C extends Command>(input: C, execute: Execute<C>, signal?: AbortSignal) {
    const before = pages.get(input.pageId ?? "");
    const receipt = await execute(input);
    const text = String(receipt.text);
    const { pageId } = receipt;
    const met = receipt.dispatchStatus === "not_sent";
    if (
      receipt.ok !== true ||
      receipt.pageKind !== "working" ||
      typeof pageId !== "string" ||
      input.expectDownload ||
      (!met && !asksToObserve.test(text))
    )
      return receipt;
    const looks = met ? [0] : input.operation === "click" ? clickLooks : fieldLooks;
    let after;
    try {
      after = await look(input, pageId, looks, before, execute, signal);
    } catch (error) {
      // The input already went out. Losing its receipt would invite a second one.
      after = { problem: reason(error) };
    }
    if ("problem" in after) return { ...receipt, requiresObservation: true, observationError: after.problem };
    const { requiresObservation: _asked, ...sent } = receipt;
    const { ok: _ok, text: _text, dispatchStatus: _status, ...identity } = after.result;
    const waiting = input.operation === "click" && !met && after.unchanged;
    return {
      ...sent,
      ...identity,
      text:
        text.replace(asksToObserve, "") +
        (waiting ? "，但页面尚无变化。请先 observe 核对，不要直接重复点击。" : "，结果见 snapshot。"),
      ...(waiting && { requiresObservation: true }),
      snapshot: after.page
    };
  }

  /** `script` marks a call from inside cua_script, which decides itself when to observe. */
  return function call<C extends Command>(
    input: C,
    execute: Execute<C>,
    { script, signal }: { script: boolean; signal?: AbortSignal }
  ): Promise<Result> {
    if (input.operation === "release") pages.clear();
    if (!input.pageId) return execute(input);
    // Another call must not take the control IDs between an input and the look that follows it.
    const turn = queue.then(async () => {
      if (!script && consuming.has(input.operation)) return act(input, execute, signal);
      const result = await execute(input);
      if (input.operation === "observe") remember(result, !input.query && !input.cursor);
      return result;
    });
    queue = turn.then(
      () => undefined,
      () => undefined
    );
    return turn;
  };
}
