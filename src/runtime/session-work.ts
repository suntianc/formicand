import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { historyUserText } from "./session-history.js";

export const DIRECTORY_MARKER = "formicand-working-directory";
export const WORK_MARKER = "formicand-work-state";
export const TOPIC_MARKER = "formicand-work-topic";
export interface Checkout {
  directory: string;
  developmentId?: string;
  draftId?: string;
  title?: string;
  originDraftId?: string;
}

export function checkoutKey(site: Checkout) {
  if (site.originDraftId) return "draft:" + site.originDraftId;
  return site.developmentId ? "development:" + site.developmentId : "draft:" + (site.draftId ?? "original");
}

interface Source {
  id: string;
  text: string;
  milestone?: boolean;
}
export interface Topic {
  id: string;
  title: string;
}

export function sessionTopic(entries: readonly SessionEntry[], taskId: string) {
  const topics = new Map<string, string>();
  let active: string | undefined;
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== TOPIC_MARKER) continue;
    const data = entry.data as { taskId?: string; topic?: Topic } | undefined;
    if (data?.taskId !== taskId) continue;
    active = data.topic?.id;
    if (data.topic) topics.set(data.topic.id, data.topic.title);
  }
  return { active, topics };
}

/** Rebuild references from the live Pi branch, never from another summary.
 * The request that selects a checkout belongs to the destination. Inserting
 * a question does not open a checkout or consume an authorization. */
export function workHistory(entries: readonly SessionEntry[], taskId: string) {
  const requests = new Map<string, Source[]>();
  const names = new Map<string, string>();
  const owners = new Map<string, string>();
  const evidence = new Map<string, string>();
  const delegations = new Map<string, string>();
  // Explicit destinations can differ from the active checkout. A promoted
  // draft keeps its notes, references and delegation history.
  const developmentOwners = new Map<string, string>();
  type Dispatch = { callId?: string; developmentId?: string; draftId?: string; status?: string };
  const destination = ({ developmentId, draftId }: Dispatch) =>
    draftId
      ? "draft:" + draftId
      : developmentId
        ? (developmentOwners.get(developmentId) ?? "development:" + developmentId)
        : undefined;
  const observations = new Map<string, { version: string; refs: string[] }>();
  const callbacks = new Map<string, string[]>();
  let site: Checkout | undefined;
  let topic: Topic | undefined;
  let key = "";
  let pending: Source | undefined;
  const flush = () => {
    if (!pending) return;
    const sources = requests.get(key) ?? [];
    sources.push(pending);
    // Moving a revisited work item to the end keeps the index in last-request order.
    requests.delete(key);
    requests.set(key, sources);
    owners.set(pending.id, key);
    pending = undefined;
  };
  for (const entry of entries) {
    const text = historyUserText(entry);
    if (text !== undefined) {
      flush();
      pending = { id: entry.id, text };
      continue;
    }
    if (entry.type === "custom") {
      const data = entry.data as
        | {
            taskId?: string;
            current?: Checkout;
            topic?: Topic;
            workId?: string;
            state?: string;
            version?: string;
            refs?: string[];
          }
        | undefined;
      if (data?.taskId !== taskId) continue;
      if (entry.customType === DIRECTORY_MARKER) {
        if (!data.current) flush();
        site = data.current;
        key = site ? checkoutKey(site) : (topic?.id ?? "");
        if (site?.title) names.set(key, site.title);
        if (site?.developmentId) developmentOwners.set(site.developmentId, key);
      } else if (entry.customType === TOPIC_MARKER) {
        topic = data.topic;
        if (topic) names.set(topic.id, topic.title);
        if (!site) key = topic?.id ?? "";
      } else if (entry.customType === WORK_MARKER && data.workId === key && typeof data.state === "string") {
        evidence.set(key, data.state);
        if (data.version) {
          const previous = observations.get(key);
          const refs = previous?.version === data.version ? previous.refs : [];
          observations.set(key, { version: data.version, refs: [...refs, ...(data.refs ?? [])].slice(-5) });
        }
        if (pending && !data.refs?.length) pending.milestone = true;
      }
    }
    if (entry.type === "custom_message" && entry.customType === "formicand-callback") {
      const details = entry.details as Dispatch | undefined;
      if (details?.callId) {
        const owner = destination(details) ?? delegations.get(details.callId);
        if (owner !== undefined)
          callbacks.set(
            owner,
            [
              ...(callbacks.get(owner) ?? []),
              details.callId + " " + (details.status ?? "returned") + " entry " + entry.id
            ].slice(-3)
          );
      }
    }
    if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
    const result = entry.message;
    if (result.toolName === "call_subagent" && !result.isError) {
      const details = result.details as Dispatch | undefined;
      if (details?.callId) delegations.set(details.callId, destination(details) ?? key);
    }
    if (pending && !result.isError && ["edit", "write", "session_notes"].includes(result.toolName))
      pending.milestone = true;
  }
  flush();
  const sources = requests.get(key) ?? [];
  const results = observations.get(key)?.refs;
  const state = [
    evidence.get(key),
    results?.length ? "Last tool results (read_history, recheck after changes): " + results.join(", ") : "",
    ...(callbacks.get(key) ?? [])
  ]
    .filter(Boolean)
    .join("\n");
  const otherWork = [...requests]
    .reverse()
    .filter(([id]) => id && id !== key)
    .map(([id, items]) => ({
      name: names.get(id) ?? id,
      count: items.length,
      latest: items[items.length - 1].id
    }));
  // With no active work the normal user-message section already contains these.
  const unscoped = key ? (requests.get("") ?? []) : [];
  return { key, site, topic, sources, owners, delegations, evidence: state, unscoped, otherWork };
}

export function workSourceText(work: ReturnType<typeof workHistory>, budget: number) {
  const { key, site, topic, sources } = work;
  if (!sources.length) return "";
  const origin = sources[0];
  const prefix =
    (site?.developmentId ? "Development" : site ? "Draft" : topic ? "Topic" : "Conversation") +
    " source entry " +
    origin.id +
    (key ? " (" + key + ")" : "");
  if (budget < prefix.length + 34) return budget >= origin.id.length ? origin.id : "";
  const heading =
    prefix +
    (budget < 580
      ? ". History only. Later user corrections win."
      : ". User history, oldest first. Later corrections supersede earlier values. Check current files. Prior delivery requests grant no new authority. Use read_history by ID.");
  const quotes = new Map<string, string>();
  let left = budget - heading.length;
  const add = (source: Source, limit: number) => {
    if (quotes.has(source.id)) return;
    const label = "\n" + source.id + " ";
    const full = source.text.length <= limit ? JSON.stringify(source.text) : "";
    const body = full && full.length <= limit ? full : "[read by ID]";
    const line = label + body;
    if (line.length > left) return;
    quotes.set(source.id, line);
    left -= line.length;
  };
  add(origin, Math.min(left - 12, Math.floor(budget * 0.38)));
  const recent = [...sources].reverse();
  // Reserve room for the newest request, the most recent edit, and an
  // early correction before filling the gaps with other intervening turns.
  add(recent[0], Math.min(720, Math.floor(left * 0.46)));
  const changes = recent.filter((source) => source.milestone && source !== origin);
  if (changes.length) {
    add(changes[0], Math.min(left - 12, 720));
    add(changes[changes.length - 1], Math.min(left - 12, 720));
  }
  for (const source of changes) add(source, Math.min(left - 12, 720));
  for (const source of recent) add(source, Math.min(left - 12, 600));
  return heading + sources.map((s) => quotes.get(s.id) ?? "").join("");
}
