import { isRecord } from "./is-record.js";
import { imageParts } from "./tool-image.js";
import { fileListing, lineCount, noteHeading, readExcerpt } from "./tool-text.js";

export function clipText(value: string, limit: number): string {
  const chars = Array.from(value.slice(0, limit * 2 + 1));
  return chars.length > limit ? `${chars.slice(0, Math.max(0, limit - 1)).join("")}…` : value;
}

export function extractTextContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .filter(
        (part): part is { type: "text"; text: string } =>
          isRecord(part) && part.type === "text" && typeof part.text === "string"
      )
      .map((part) => part.text)
      .join("\n");
  }
  if (isRecord(value)) {
    const details = isRecord(value.details) ? value.details : undefined;
    const archived = isRecord(details?.archivedOutput) ? details.archivedOutput : undefined;
    if (archived && "content" in archived) return extractTextContent(archived.content);
    if ("content" in value) return extractTextContent(value.content);
  }
  return "";
}

/** Unwrap archivedOutput so on-demand L3 detail shows the full user-facing output. */
export function unwrapArchivedOutput(result: unknown): unknown {
  if (!isRecord(result) || !isRecord(result.details)) return result;
  const archived = result.details.archivedOutput;
  if (!isRecord(archived)) return result;
  const { archivedOutput: _archived, ...details } = result.details;
  const { structuredContent: _structured, details: _details, ...rest } = result;
  return {
    ...rest,
    content: archived.content,
    ...(archived.structuredContent === undefined ? {} : { structuredContent: archived.structuredContent }),
    ...(Object.keys(details).length ? { details } : {})
  };
}

/** A title can show a count without retaining the rows in the transcript.
 * Keep it separate from the arguments and result, including on a second projection. */
export function toolDisplaySummary(event: Record<string, unknown>): {
  toolSummary?: Record<string, unknown>;
} {
  if (event.toolSummary !== undefined) return {};
  const name = event.toolName ?? event.name;
  const args = event.args ?? event.arguments;
  const result = unwrapArchivedOutput(event.result);
  const details = isRecord(result) && isRecord(result.details) ? result.details : undefined;
  const summary: Record<string, unknown> = {};
  const pictures = imageParts(result).length;
  const images = Array.isArray(details?.images) ? details.images : undefined;
  if (pictures || (name === "list_images" && images)) summary.images = pictures || images?.length;
  if (name === "read_image" || name === "read_images" || name === "crop_image") {
    const first = images?.[0] ?? details;
    if (isRecord(first) && typeof first.path === "string")
      summary.imageName = clipText(first.path.split(/[\\/]/).at(-1) ?? "", 150);
  }
  if (name === "read" || name === "read_file" || name === "write" || name === "write_file") {
    const read = name === "read" || name === "read_file";
    const text = read ? extractTextContent(result) : isRecord(args) && (args.content ?? args.text);
    if (typeof text === "string" && text) {
      const offset = isRecord(args) && typeof args.offset === "number" ? args.offset : undefined;
      const excerpt = name === "read" ? readExcerpt(text, offset) : undefined;
      summary.lines = excerpt?.lines ?? lineCount(text);
      if (excerpt?.more) {
        summary.more = excerpt.more;
        summary.start = excerpt.start;
      } else if (read && isRecord(details?.truncation) && details.truncation.truncated === true) {
        summary.more = true;
      }
    }
  } else if (name === "edit" || name === "apply_patch") {
    const patch = details?.patch ?? details?.diff ?? (isRecord(args) && args.patch);
    if (typeof patch === "string") {
      summary.added = patch.match(/^\+(?!\+\+ )/gm)?.length ?? 0;
      summary.removed = patch.match(/^-(?!-- )/gm)?.length ?? 0;
    }
  } else if (name === "read_attachment" && isRecord(details?.file) && typeof details.file.name === "string") {
    summary.filename = clipText(details.file.name, 160);
  } else if (name === "ls" || name === "list_files" || name === "find" || name === "browse_workspace") {
    const entries = details?.entries ?? details?.files;
    if (Array.isArray(entries)) summary.items = entries.length;
    else if (name !== "browse_workspace") {
      const text = extractTextContent(result);
      if (text) {
        const listing = fileListing(name, text);
        summary.items = listing.entries.length;
        if (
          listing.notice ||
          details?.truncated === true ||
          (isRecord(details?.truncation) && details.truncation.truncated === true)
        )
          summary.listTruncated = true;
      }
    }
  }
  if (
    name === "grep" ||
    name === "search_files" ||
    (name === "browse_workspace" && details?.mode === "search")
  ) {
    const files = new Set<string>();
    let total = 0;
    if (Array.isArray(details?.matches)) {
      for (const item of details.matches) {
        if (!isRecord(item) || typeof item.path !== "string") continue;
        files.add(item.path);
        total++;
      }
    } else {
      for (const match of extractTextContent(result).matchAll(/^(.+?):\d+:/gm)) {
        files.add(match[1]);
        total++;
      }
    }
    if (total) {
      summary.hits = total;
      summary.files = files.size;
    }
  }
  if (name === "project_development" && isRecord(args) && typeof args.goal === "string" && args.goal.trim())
    summary.hasGoal = true;
  if (name === "session_notes" && isRecord(args) && typeof args.text === "string")
    summary.noteTitle = clipText(noteHeading(args.text).title, 140);
  if (details) Object.assign(summary, activityTitle(name, details));
  if (!("items" in summary) && isRecord(result)) {
    const value = result.structuredContent ?? details;
    const arrays: unknown[] = Array.isArray(value)
      ? [value]
      : isRecord(value)
        ? Object.values(value).filter(Array.isArray)
        : [];
    if (arrays.length === 1 && Array.isArray(arrays[0]) && isRecord(arrays[0][0]))
      summary.items = arrays[0].length;
  }
  return Object.keys(summary).length ? { toolSummary: summary } : {};
}

/** Counts and short names for omitted results. Never send entire lists, briefs,
 * observations or a second copy of an agent's project data with a title. */
function activityTitle(name: unknown, data: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const label = (key: string, value: unknown) => {
    if (typeof value === "string" && value) result[key] = clipText(value, 150);
  };
  if (name === "search" || name === "web_search") {
    const sources = data.sources ?? data.results;
    if (Array.isArray(sources)) result.sources = sources.length;
  } else if (name === "get_subagent_status" && isRecord(data.summary)) {
    const summary = data.summary;
    result.progress = Object.fromEntries(
      ["queued", "running", "succeeded", "failed", "timedOut", "cancelled"].flatMap((key) =>
        Number.isSafeInteger(summary[key]) ? [[key, summary[key]]] : []
      )
    );
  } else if (name === "wait_for_subagents" && Array.isArray(data.calls) && Array.isArray(data.pending)) {
    const [id] = data.pending;
    const agent = data.calls.find((item: unknown) => isRecord(item) && item.callId === id);
    if (isRecord(agent)) label("pendingName", agent.name);
  } else if (name === "project_development" || name === "project_preview") {
    const { development, direct, review, merge, merges } = data;
    if (isRecord(development)) {
      label("developmentTitle", development.requirementTitle ?? development.title);
      label("developmentStatus", development.status);
      result.developmentDetails = Boolean(
        development.reason ||
        development.goal ||
        (Array.isArray(development.completionCriteria) && development.completionCriteria.length) ||
        (isRecord(development.workspace) && development.workspace.branch) ||
        development.branch
      );
    }
    if (isRecord(direct) && !Array.isArray(direct.files)) {
      label("draftTitle", direct.title ?? direct.branch ?? direct.target);
      if (typeof direct.reused === "boolean") result.reused = direct.reused;
    }
    if (Array.isArray(data.drafts)) result.drafts = data.drafts.length;
    if (Array.isArray(data.developments)) result.developments = data.developments.length;
    if (isRecord(review)) {
      label("reviewState", review.state);
      label("commit", review.commit ?? (isRecord(review.candidate) && review.candidate.commit));
      if (isRecord(review.reviewer)) {
        const { verdict, conclusion } = review.reviewer;
        label("reviewerVerdict", verdict ?? (isRecord(conclusion) && conclusion.verdict));
      }
      result.reviewDetails = Boolean(
        review.verdict || (Array.isArray(review.findings) && review.findings.length)
      );
    }
    if (data.pending === true) result.mergePending = true;
    if (Array.isArray(merges)) {
      result.merges = merges.length;
      result.merged = merges.filter((entry: unknown) => isRecord(entry) && entry.state === "merged").length;
    }
    const single: unknown = Array.isArray(merges) ? merges[0] : merge;
    if (isRecord(single)) {
      label("mergeState", single.state);
      label("targetBranch", single.targetBranch);
      label("mergeCommit", single.mergeCommit);
      result.mergeDetails = Boolean(
        single.detail ||
        (Array.isArray(single.reasons) && single.reasons.length) ||
        (Array.isArray(single.failedChecks) && single.failedChecks.length)
      );
    }
  } else if (name === "get_task_status" && isRecord(data.task)) {
    label("taskStatus", data.task.status);
  } else if (
    name === "project_read" ||
    name === "project_ledger" ||
    name === "project_create" ||
    name === "project_admin"
  ) {
    if (isRecord(data.lookup) && Array.isArray(data.lookup.candidates))
      result.candidates = data.lookup.candidates.length;
    const requirement = isRecord(data.context) ? data.context.requirement : data.requirement;
    if (isRecord(requirement)) label("requirementTitle", requirement.title);
  } else if (name === "manage_agent" && Array.isArray(data.agents)) result.agents = data.agents.length;
  else if (name === "memory" && isRecord(data.memory))
    label("memoryTitle", data.memory.description ?? data.memory.name);
  else if (name === "clear_context" && isRecord(data.context)) {
    const { used, capacity } = data.context;
    if (typeof used === "number" && typeof capacity === "number") result.context = { used, capacity };
  } else if (name === "enable_tools" && isRecord(data.groups)) {
    result.enabledGroups = Object.fromEntries(
      Object.entries(data.groups)
        .slice(0, 32)
        .flatMap(([key, state]) =>
          key.length <= 48 && isRecord(state) ? [[key, { enabled: state.enabled === true }]] : []
        )
    );
  } else if (name === "list_nodes" && Array.isArray(data.nodes)) {
    result.online = data.nodes.filter((node: unknown) => isRecord(node) && node.online === true).length;
  } else if (name === "read_jobs" && Array.isArray(data.jobs)) {
    result.items = data.jobs.length;
    result.jobsRunning = data.jobs.filter(
      (job: unknown) =>
        isRecord(job) &&
        typeof job.state === "string" &&
        ["running", "working", "queued", "sending", "starting"].includes(job.state)
    ).length;
  } else if (name === "cua_script" && Array.isArray(data.calls)) {
    result.steps = data.calls.length;
    result.failedAt = data.calls.findIndex((item: unknown) => isRecord(item) && item.status === "failed") + 1;
  } else if (typeof name === "string" && name.startsWith("computer_")) {
    if (Array.isArray(data.windows)) result.windows = data.windows.length;
    const observed = isRecord(data.observation) ? data.observation : data;
    const target =
      observed.target ?? (isRecord(data.session) ? data.session.target : undefined) ?? data.currentTarget;
    if (isRecord(target))
      result.target = {
        application: typeof target.application === "string" ? clipText(target.application, 80) : "",
        title: typeof target.title === "string" ? clipText(target.title, 150) : ""
      };
  } else if (typeof name === "string" && name.startsWith("browser_")) {
    if (Array.isArray(data.pages)) result.pages = data.pages.length;
    const page = data.page ?? data.observation ?? data;
    if (isRecord(page)) label("pageTitle", page.title ?? page.url);
  }
  return result;
}
