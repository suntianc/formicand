// Adapted from Paseo 41b6cfdc, codex/app-server-transport.ts and codex/rate-limit-usage.ts.
// Copyright (c) 2025-present Mohamed Boudra. Apache-2.0. See THIRD_PARTY_NOTICES.md.
import { createInterface } from "node:readline";
import { isRecord } from "../kit/is-record.js";
import { readCodexModelPages } from "./codex-model-pages.js";
import { appServerArgs, codexHome } from "./codex/launch.js";
import {
  displayText,
  isLoginError,
  optionalUsage,
  untilAborted,
  ProbeFailure,
  programModel,
  resetTime,
  withProbeChild,
  type ProbeContext,
  type ProbeResult,
  type UsageWindow
} from "./probe.js";

export function rateLimits(value: unknown) {
  const limits: UsageWindow[] = [];
  let plan: string | undefined;
  if (isRecord(value)) {
    const buckets = new Map<string, unknown>();
    if (isRecord(value.rateLimits))
      buckets.set(displayText(value.rateLimits.limitId) ?? "codex", value.rateLimits);
    if (isRecord(value.rateLimitsByLimitId))
      for (const [id, entry] of Object.entries(value.rateLimitsByLimitId))
        if (displayText(id) && isRecord(entry)) buckets.set(id, entry);
    for (const [id, bucket] of buckets) {
      if (!isRecord(bucket)) continue;
      plan ??= displayText(bucket.planType);
      for (const slot of ["primary", "secondary", "individualLimit"]) {
        const limit = bucket[slot];
        if (!isRecord(limit)) continue;
        const used =
          limit.usedPercent ??
          (typeof limit.remainingPercent === "number" ? 100 - limit.remainingPercent : undefined);
        if (typeof used !== "number" || !Number.isFinite(used)) continue;
        const minutes = limit.windowDurationMins;
        const name = displayText(bucket.limitName);
        const resetsAt = resetTime(limit.resetsAt);
        limits.push({
          id: id + ":" + slot,
          ...(name ? { name } : {}),
          usedPercent: Math.min(100, Math.max(0, used)),
          ...(typeof minutes === "number" && minutes > 0 ? { windowMinutes: minutes } : {}),
          ...(resetsAt ? { resetsAt } : {})
        });
      }
    }
  }
  return { limits, plan };
}

/** A one-shot app-server handshake. There is no thread, turn or prompt. */
export async function probeCodex(context: ProbeContext, inherit = true): Promise<ProbeResult> {
  const home = await codexHome(context.env, inherit);
  return withProbeChild(context, async (launch) => {
    const child = launch(context.executablePath, appServerArgs(inherit), home.env);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const input = lines[Symbol.asyncIterator]();
    let nextId = 1;
    const send = (payload: object) => child.stdin.write(JSON.stringify(payload) + "\n");
    // Requests are serialized so there is never more than one outstanding response.
    const request = async (method: string, params: object): Promise<unknown> => {
      const id = nextId++;
      send({ id, method, params });
      for (;;) {
        const line = await input.next();
        if (line.done) throw new ProbeFailure();
        if (!line.value.trim()) continue;
        if (line.value.includes("\ufffd")) throw new ProbeFailure();
        const message: unknown = JSON.parse(line.value);
        if (!isRecord(message)) throw new ProbeFailure();
        if (message.id !== id || message.method) continue;
        if (isRecord(message.error)) {
          const { code, message: text } = message.error;
          if (code === -32601) throw new ProbeFailure("outdated");
          if (code === 401 || isLoginError(new Error(String(text)))) throw new ProbeFailure("not_logged_in");
          throw new ProbeFailure();
        }
        if (!isRecord(message.result)) throw new ProbeFailure();
        return message.result;
      }
    };
    try {
      const init = await request("initialize", {
        clientInfo: { name: "formicand", title: "Formicand", version: "1" }
      });
      if (!isRecord(init) || typeof init.userAgent !== "string" || !init.userAgent.trim())
        throw new ProbeFailure("outdated");
      send({ method: "initialized", params: {} });
      const account = await request("account/read", { refreshToken: false });
      if (!isRecord(account) || !("account" in account)) throw new ProbeFailure();
      if (account.account === null) return { loggedIn: false, models: [] };
      if (!isRecord(account.account) || !displayText(account.account.type)) throw new ProbeFailure();
      const page = await readCodexModelPages((params) => request("model/list", params));
      const models = page.data.flatMap((row) => {
        if (row.hidden === true) return [];
        const efforts = Array.isArray(row.supportedReasoningEfforts)
          ? row.supportedReasoningEfforts.map((entry) => (isRecord(entry) ? entry.reasoningEffort : entry))
          : [];
        return programModel("codex", row.id, row.displayName, efforts, row.defaultReasoningEffort);
      });
      const usage = rateLimits(
        await optionalUsage(
          (signal) => untilAborted(request("account/rateLimits/read", {}), signal),
          context.signal
        )
      );
      const plan = displayText(account.account.planType) ?? usage.plan;
      return {
        loggedIn: true,
        models,
        ...(plan ? { plan } : {}),
        ...(usage.limits.length ? { limits: usage.limits } : {})
      };
    } finally {
      lines.close();
    }
  }).finally(home.close);
}
