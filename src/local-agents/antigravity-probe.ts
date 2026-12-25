// Model-specific ACP options and version comparison adapted from T3 Code 450315e7,
// AntigravityConfig.ts and Drivers/AntigravityDriver.ts (MIT). Usage buckets from Paseo
// 41b6cfdc, antigravity-provider/server/usage.ts (Apache-2.0, Copyright (c) 2025-present
// Mohamed Boudra). See THIRD_PARTY_NOTICES.md.
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { z } from "zod";
import { isLocalModelId } from "./selection.js";
import {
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

export function compareAntigravityVersions(version: string, right: readonly number[]) {
  const left = version.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = left[index] - right[index];
    if (difference !== 0) return difference;
  }
  return 0;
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
  const text = await readCommand(context, args);
  const { groups, plan } = usageSchema.parse(JSON.parse(text)).command.data;
  const limits: UsageWindow[] = [];
  for (const group of groups) {
    for (const bucket of group.buckets) {
      const id = displayText(bucket.id);
      if (bucket.disabled || bucket.remaining_fraction == null || !id) continue;
      const minutes = bucket.window === "5h" ? 300 : bucket.window === "weekly" ? 10080 : undefined;
      const resetsAt = resetTime(bucket.reset_time);
      const name = [displayText(group.name), displayText(bucket.name)].filter(Boolean).join(" · ");
      limits.push({
        id,
        ...(name ? { name } : {}),
        usedPercent: Math.max(0, 100 - bucket.remaining_fraction * 100),
        ...(minutes ? { windowMinutes: minutes } : {}),
        ...(resetsAt ? { resetsAt } : {})
      });
    }
  }
  return { plan: displayText(plan), limits };
}

function select(options: SessionConfigOption[], key: string) {
  const option = options.find((candidate) => candidate.id === key || candidate.category === key);
  if (option?.type !== "select") return undefined;
  const entries = option.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));
  return { id: option.id, current: option.currentValue, entries };
}

export async function probeAntigravity(context: ProbeContext, version: string): Promise<ProbeResult> {
  const { client, ndJsonStream, PROTOCOL_VERSION } = await import("@agentclientprotocol/sdk");
  const catalog = await withProbeChild(context, async (launch) => {
    const child = launch(context.executablePath, ["acp"]);
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
    );
    const app = client({ name: "formicand" });
    return app.connectWith(stream, async (agent) => {
      const init = await agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "formicand", version: "1" }
      });
      const session = await agent.request("session/new", { cwd: context.cwd, mcpServers: [] });
      const initial = session.configOptions ?? [];
      const model = select(initial, "model");
      const plan = displayText(session._meta?.plan ?? init._meta?.plan);
      if (!model) return { models: [], plan };
      const models = model.entries.flatMap((entry) =>
        programModel("antigravity", entry.value, entry.name, [])
      );
      const change = async (value: string) =>
        (
          await agent.request("session/set_config_option", {
            sessionId: session.sessionId,
            configId: model.id,
            value
          })
        ).configOptions;
      // agy only reports the current model's efforts. Restore that selection before closing.
      let changed = false;
      try {
        for (const entry of models) {
          let options = initial;
          if (entry.id !== model.current) {
            if (!isLocalModelId(model.current)) continue;
            try {
              options = await change(entry.id);
              changed = true;
            } catch (error) {
              if (context.signal.aborted) throw error;
              // Some modes cannot be selected in an empty session. Keep the listed model without efforts.
              continue;
            }
          }
          if (select(options, "model")?.current !== entry.id) continue;
          const thinking = select(options, "thought_level");
          if (thinking)
            Object.assign(
              entry,
              programModel(
                "antigravity",
                entry.id,
                entry.name,
                thinking.entries.map((level) => level.value),
                thinking.current
              )[0]
            );
        }
      } finally {
        if (changed && !context.signal.aborted) await change(model.current);
      }
      return { models, plan };
    });
  });
  const usage = await optionalUsage(
    (signal) => readUsage({ ...context, signal }, version),
    context.signal,
    10_000
  );
  const plan = catalog.plan ?? usage?.plan;
  return {
    loggedIn: true,
    models: catalog.models,
    ...(plan ? { plan } : {}),
    ...(usage?.limits.length ? { limits: usage.limits } : {})
  };
}
