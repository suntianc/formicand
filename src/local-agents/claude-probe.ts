// Initialization-only stream from Paseo 41b6cfdc, claude/model-discovery.ts (Apache-2.0,
// Copyright (c) 2025-present Mohamed Boudra). Probe settings and usage from T3 Code
// 450315e7, ClaudeProvider.ts (MIT). Adapted for Formicand's process ownership and redaction.
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { isRecord } from "../kit/is-record.js";
import { claudeSdkExecutable } from "../platform/local-program-executable.js";
import {
  displayText,
  optionalUsage,
  ProbeFailure,
  programModel,
  resetTime,
  untilAborted,
  withProbeChild,
  type DeferredExit,
  type ProbeContext,
  type ProbeResult,
  type UsageWindow
} from "./probe.js";

function hasSource(value: unknown) {
  return typeof value === "string" && value !== "" && value !== "none";
}

function claudeLimits(value: unknown): UsageWindow[] {
  if (!isRecord(value) || !isRecord(value.rate_limits) || value.rate_limits_available === false) return [];
  const limits: UsageWindow[] = [];
  function add(id: string, row: unknown) {
    if (!isRecord(row) || typeof row.utilization !== "number" || !Number.isFinite(row.utilization)) return;
    const name = displayText(row.display_name);
    const resetsAt = resetTime(row.resets_at);
    limits.push({
      id,
      ...(name ? { name } : {}),
      usedPercent: Math.min(100, Math.max(0, row.utilization)),
      windowMinutes: id === "five_hour" ? 300 : 10080,
      ...(resetsAt ? { resetsAt } : {})
    });
  }
  for (const [key, row] of Object.entries(value.rate_limits)) {
    if (key === "five_hour" || /^seven_day(?:_[a-z_]+)?$/.test(key)) add(key, row);
    if (key === "model_scoped" && Array.isArray(row))
      row.forEach((entry, index) => add("model:" + index, entry));
  }
  return limits;
}

export async function probeClaude(
  context: ProbeContext,
  inheritUserConfig: boolean,
  exit: DeferredExit
): Promise<ProbeResult> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const binary = await claudeSdkExecutable(context.executablePath);
  let close: (() => void) | undefined;
  const cleanup = { ...exit, graceMs: 0, dispose: () => close?.() };
  return withProbeChild(
    context,
    async (launch) => {
      // Hold stdin open for control requests without ever yielding a user message.
      let end!: () => void;
      const ended = new Promise<void>((resolve) => {
        end = resolve;
      });
      const prompt: AsyncIterable<SDKUserMessage> = {
        [Symbol.asyncIterator]() {
          return {
            next: async () => {
              await ended;
              return { done: true, value: undefined };
            }
          };
        }
      };
      const session = query({
        prompt,
        options: {
          pathToClaudeCodeExecutable: binary,
          cwd: context.cwd,
          env: {
            ...context.env,
            ENABLE_CLAUDEAI_MCP_SERVERS: "false",
            CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
            CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1"
          },
          persistSession: false,
          tools: [],
          mcpServers: {},
          strictMcpConfig: true,
          settingSources: inheritUserConfig ? ["user"] : [],
          // This constant carries no user data. Older CLIs cannot receive settings over stdin.
          settingsDelivery: "argv",
          settings: { disableAllHooks: true },
          spawnClaudeCodeProcess: ({ command, args, env }) => launch(command, args, env)
        }
      });
      close = () => session.close();
      try {
        const init: unknown = await untilAborted(session.initializationResult(), context.signal);
        if (!isRecord(init) || !isRecord(init.account) || !Array.isArray(init.models))
          throw new ProbeFailure();
        const account = init.account;
        const plan = displayText(account.subscriptionType);
        const loggedIn = Boolean(
          plan ||
          account.email ||
          hasSource(account.tokenSource) ||
          hasSource(account.apiKeySource) ||
          (account.apiProvider && account.apiProvider !== "firstParty")
        );
        if (!loggedIn) return { loggedIn: false, models: [] };
        const models = init.models.flatMap((row) =>
          !isRecord(row)
            ? []
            : programModel(
                "claude",
                row.value,
                row.displayName,
                row.supportsEffort === false ? [] : row.supportedEffortLevels,
                row.defaultEffortLevel ?? row.defaultEffort
              )
        );
        // Skip the SDK's transcript scan. An older CLI may not support get_usage.
        const usage = plan
          ? await optionalUsage(
              (signal) =>
                untilAborted(
                  session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
                  signal
                ),
              context.signal
            )
          : undefined;
        // As in Paseo, let a healthy CLI finish OAuth rotation. A stalled optional usage
        // request still yields the catalog, but its process must not block the next probe.
        if (!plan || usage !== undefined) cleanup.graceMs = 60_000;
        const limits = claudeLimits(usage);
        return { loggedIn, models, ...(plan ? { plan } : {}), ...(limits.length ? { limits } : {}) };
      } finally {
        end();
      }
    },
    cleanup
  );
}
