import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";
import { checkoutState, type CheckoutState } from "../../../dist/src/runtime/checkout-state.js";
import {
  checkoutKey,
  DIRECTORY_MARKER,
  sessionTopic,
  TOPIC_MARKER,
  WORK_MARKER,
  type Checkout,
  type Topic
} from "../../../dist/src/runtime/session-work.js";
import { errorMessage } from "../helpers.ts";

export interface DraftLabel {
  draftId: string;
  title?: string;
}
const title = (name: string) => JSON.stringify(name.slice(0, 120));

/** Current observations are attached at the request tail. The Pi branch
 * records changes only, so returning to an item never replays a stale cwd. */
export function registerWorkContext(pi: ExtensionAPI, taskId: string, current: () => Checkout | undefined) {
  let drafts: DraftLabel[] = [];
  let topics = new Map<string, string>();
  let topic: Topic | undefined;
  let state: CheckoutState | undefined;
  let inspected: string | undefined;
  let edited = false;
  let saved = false;
  let problem: string | undefined;
  const workId = () => {
    const site = current();
    return site ? checkoutKey(site) : topic?.id;
  };
  function restore(ctx: ExtensionContext) {
    const restored = sessionTopic(ctx.sessionManager.getBranch(), taskId);
    topics = restored.topics;
    const id = restored.active;
    topic = id ? { id, title: topics.get(id) ?? id } : undefined;
    drafts = [];
    inspected = undefined;
    state = undefined;
    saved = edited = false;
  }
  function focus(id: string, name?: string) {
    if (id === "list") return { active: workId(), topics: [...topics].map(([id, title]) => ({ id, title })) };
    if (current()) throw new Error("Use project_preview direct to select a different checkout first.");
    if (id === "new") {
      if (!name?.trim() || name.length > 120) throw new Error("Use a short title for the new topic.");
      id = "topic:" + randomBytes(8).toString("hex");
      topics.set(id, name.trim());
    }
    const label = topics.get(id);
    if (!label && id !== "session")
      throw new Error("Unknown topic. Use list to find an ID from this session.");
    topic = label ? { id, title: label } : undefined;
    pi.appendEntry(TOPIC_MARKER, { taskId, topic });
    return { active: topic ?? "session" };
  }
  function snapshot() {
    if (!state) return problem;
    const { head, branch, version, changed, paths, partial } = state;
    return `HEAD ${head.slice(0, 12)} on ${title(branch)}, ${changed} pending path(s) ${JSON.stringify(paths)}, observation ${version}${partial ? " (partial, recheck files)" : ""}.`;
  }
  async function inspect(initial: boolean) {
    const site = current();
    if (!site) {
      inspected = state = problem = undefined;
      return;
    }
    const before = inspected === site.directory ? state : undefined;
    try {
      state = await checkoutState(site.directory);
      inspected = site.directory;
      problem = undefined;
      const changed = before?.version !== state.version;
      if (!initial && before && changed) edited = true;
      if (changed)
        pi.appendEntry(WORK_MARKER, { taskId, workId: workId(), state: snapshot(), version: state.version });
    } catch (error) {
      state = undefined;
      problem = "Checkout observation unavailable. Verify the checkout before reporting results.";
      console.warn("[Formicand] " + problem, errorMessage(error));
    }
  }
  pi.on("turn_end", async (event) => {
    const site = current();
    if (!site) {
      saved = false;
      return;
    }
    const wrote = saved;
    saved = false;
    if (
      wrote ||
      inspected !== site.directory ||
      event.toolResults.some((r) =>
        [
          "bash",
          "powershell",
          "edit",
          "write",
          "project_preview",
          "project_development",
          "wait_for_subagents",
          "get_subagent_status"
        ].includes(r.toolName)
      )
    )
      await inspect(false);
    if (wrote) edited = true;
    if (state && !state.partial) {
      const refs = event.toolResults.flatMap((result, n) => {
        if (
          !["bash", "powershell", "edit", "write", "project_preview", "project_development"].includes(
            result.toolName
          )
        )
          return [];
        return [result.toolName + " " + event.toolResultEntryIds[n] + (result.isError ? " (error)" : "")];
      });
      if (refs.length)
        pi.appendEntry(WORK_MARKER, {
          taskId,
          workId: workId(),
          state: snapshot(),
          version: state.version,
          refs: refs.slice(-6)
        });
    }
  });
  function context() {
    const site = current();
    const parts: string[] = [];
    if (site?.developmentId) parts.push("Active development " + site.developmentId + ".");
    else if (site)
      parts.push(
        "Active Direct draft " +
          (site.draftId ?? "original") +
          (site.title ? " " + title(site.title) : "") +
          ". Continue edits here unless the user wants a separate draft."
      );
    const observed = snapshot();
    if (site && observed) parts.push(observed);
    const others = drafts.filter((d) => d.draftId !== site?.draftId);
    if (others.length)
      parts.push(
        "Other drafts (historical): " +
          others
            .slice(-5)
            .map((d) => d.draftId + (d.title ? " " + title(d.title) : ""))
            .join(", ") +
          "."
      );
    if (site?.draftId || others.length) {
      const ready = pi.getActiveTools().includes("project_preview");
      parts.push(
        "For questions keep the current selection. For draft work skip project_read. " +
          (ready
            ? ""
            : 'To switch or start a draft, first call enable_tools({"groups":["project_preview"]}). ') +
          'Use project_preview({"action":"direct","draftId":"new","title":"…"}) for a separate trial. To return, use the original draft ID instead of "new". Show changes with preview_direct.'
      );
    }
    if (!site && topic) parts.push("Active topic " + topic.id + " " + title(topic.title) + ".");
    return parts.join("\n");
  }
  return {
    focus,
    restore,
    context,
    workId,
    draftStatus() {
      const active = current()?.draftId;
      if (!active && !drafts.length) return;
      return { selected: active, drafts };
    },
    selected(next?: Checkout) {
      if (next?.originDraftId) drafts = drafts.filter((d) => d.draftId !== next.originDraftId);
      saved = edited = false;
      if (inspected !== next?.directory) state = problem = inspected = undefined;
      pi.appendEntry(DIRECTORY_MARKER, { taskId, current: next });
    },
    drafts(data: Record<string, unknown>) {
      if (Array.isArray(data.drafts)) drafts = data.drafts as DraftLabel[];
    },
    inspect,
    wrote() {
      saved = true;
    },
    takeEdit() {
      const result = edited;
      edited = false;
      return result;
    }
  };
}
