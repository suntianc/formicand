// Model-specific ACP options and version comparison adapted from T3 Code 450315e7,
// AntigravityConfig.ts and Drivers/AntigravityDriver.ts (MIT). Usage buckets from Paseo
// 41b6cfdc, antigravity-provider/server/usage.ts (Apache-2.0, Copyright (c) 2025-present
// Mohamed Boudra). See THIRD_PARTY_NOTICES.md.
import { join } from "node:path";
import { isRecord } from "../kit/is-record.js";
import { AgyFailure } from "./antigravity/errors.js";
import { agyProfile } from "./antigravity/profile.js";
import { AgyClient } from "./antigravity/protocol.js";
import {
  changeOption,
  compareAntigravityVersions,
  initialize,
  modeOption,
  select,
  sessionIdentity
} from "./antigravity/session.js";
import { z } from "zod";
import { isLocalModelId } from "./selection.js";
import { ANTIGRAVITY_MODEL_LIMIT } from "./launch.js";
import {
  ProbeFailure,
  displayText,
  optionalUsage,
  programModel,
  readCommand,
  resetTime,
  withProbeChild,
  type ProbeContext,
  type ProbeResult,
  type UsageWindow
} from "./probe.js";

export { compareAntigravityVersions };

// agy usage reports window IDs, not a list of affected models. Match only
// named models and the shared groups reported by agy. Opaque pools are
// still displayed, but cannot disqualify an unrelated model.
export function antigravityPool(id: string, model: string) {
  if (id.startsWith(ANTIGRAVITY_MODEL_LIMIT)) return id === ANTIGRAVITY_MODEL_LIMIT + model;
  const pool = id.replace(/-(?:5h|weekly)$/, "");
  if (pool === "all" || id === "antigravity:usage" || pool === model || id === model) return true;
  if (pool === "gemini") return /^gemini-/i.test(model);
  return pool === "3p" && /^(?:claude|gpt)-/i.test(model);
}

export function antigravityRecovered(id: string, limits: UsageWindow[]) {
  if (!limits.length) return false;
  const scoped = id.startsWith(ANTIGRAVITY_MODEL_LIMIT);
  if (!scoped && id !== "antigravity:usage") return false;
  const available = (row: UsageWindow) => row.usedPercent < 100;
  if (limits.every(available)) return true;
  if (!scoped) return false;
  const model = id.slice(ANTIGRAVITY_MODEL_LIMIT.length);
  const relevant = limits.filter((row) => antigravityPool(row.id, model));
  return relevant.length > 0 && relevant.every(available);
}

const usageSchema = z.object({
  status: z.literal("SUCCESS"),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      plan: z.string().optional(),
      groups: z.array(
        z.object({
          name: z.string().optional(),
          buckets: z.array(
            z.object({
              id: z.string().min(1),
              name: z.string().optional(),
              window: z.string().optional(),
              remaining_fraction: z.number().min(0).nullish(),
              reset_time: z.string().nullish(),
              disabled: z.boolean().optional()
            })
          )
        })
      )
    })
  })
});

async function readUsage(context: ProbeContext, version: string) {
  // 1.5.22 added the dedicated, non-prompt command. Only use /usage on a release
  // known to handle that slash command locally.
  if (compareAntigravityVersions(version, [1, 5, 21]) < 0) return undefined;
  const args =
    compareAntigravityVersions(version, [1, 5, 22]) >= 0
      ? ["usage", "--json"]
      : ["-p", "/usage", "--output-format", "json"];
  const text = await readCommand(context, ["--log-file", join(context.cwd, "usage.log"), ...args]);
  const { groups, plan } = usageSchema.parse(JSON.parse(text)).command.data;
  const limits: UsageWindow[] = [];
  for (const group of groups) {
    const groupName = displayText(group.name);
    for (const bucket of group.buckets) {
      const id = displayText(bucket.id);
      if (bucket.disabled || bucket.remaining_fraction == null || !id) continue;
      const minutes = bucket.window === "5h" ? 300 : bucket.window === "weekly" ? 10080 : undefined;
      const resetsAt = resetTime(bucket.reset_time);
      const name = minutes ? undefined : (displayText(bucket.name) ?? displayText(bucket.window));
      limits.push({
        id,
        ...(groupName ? { group: groupName } : {}),
        ...(name ? { name } : {}),
        usedPercent: Math.max(0, 100 - bucket.remaining_fraction * 100),
        ...(minutes ? { windowMinutes: minutes } : {}),
        ...(resetsAt ? { resetsAt } : {})
      });
    }
  }
  return { plan: displayText(plan), limits };
}

export async function probeAntigravity(context: ProbeContext, version: string): Promise<ProbeResult> {
  const profile = await agyProfile(context.env);
  try {
    const catalog = await withProbeChild(context, async (launch) => {
      const child = launch(context.executablePath, profile.args, profile.env);
      const client = new AgyClient(child, context.signal, "");
      try {
        const capabilities = await initialize(client);
        const opened = await client.request("session/new", { cwd: context.cwd, mcpServers: [] });
        const id = sessionIdentity(opened);
        await client.initialized(id);
        const model = select(opened.configOptions, "model");
        const mode = modeOption(opened);
        if (
          !model ||
          !isLocalModelId(model.current) ||
          !mode?.entries.some((item) => item.value === "default")
        )
          throw new ProbeFailure("outdated");
        const models = [];
        let changed = false;
        // agy reports efforts only for the selected model. A failed switch
        // must not advertise that model as dispatchable.
        for (const entry of model.entries) {
          if (!isLocalModelId(entry.value)) continue;
          let options = opened.configOptions;
          if (entry.value !== model.current) {
            try {
              options = await changeOption(client, id, model.id, entry.value);
              changed = true;
            } catch (error) {
              if (!(error instanceof AgyFailure && error.kind === "model")) throw error;
              continue;
            }
          }
          if (select(options, "model")?.current !== entry.value) continue;
          const thinking = select(options, "thought_level");
          models.push(
            ...programModel(
              "antigravity",
              entry.value,
              entry.name,
              thinking?.entries.map((level) => level.value),
              thinking?.current
            )
          );
        }
        if (changed) await changeOption(client, id, model.id, model.current);
        if (!models.length) throw new ProbeFailure();
        return {
          models,
          version: capabilities.version,
          plan:
            displayText(isRecord(opened._meta) ? opened._meta.plan : undefined) ??
            displayText(capabilities.plan)
        };
      } finally {
        client.close();
      }
    });
    const usage =
      profile.usage && catalog.version === version
        ? await optionalUsage(
            (signal) => readUsage({ ...context, env: profile.env, signal }, version),
            context.signal,
            10_000
          )
        : undefined;
    const plan = catalog.plan ?? usage?.plan;
    return {
      loggedIn: true,
      models: catalog.models,
      ...(plan ? { plan } : {}),
      ...(usage?.limits.length ? { limits: usage.limits } : {})
    };
  } catch (error) {
    if (error instanceof AgyFailure) {
      if (error.kind === "login") throw new ProbeFailure("not_logged_in");
      if (error.kind === "version" || error.kind === "mcp" || error.kind === "handshake")
        throw new ProbeFailure("outdated");
    }
    throw error;
  } finally {
    await profile.close();
  }
}
