import { parseArgs } from "node:util";
import {
  sameModelServer,
  type FormicandModelApi,
  type PiThinkingLevel
} from "../../src/kit/model/model-settings.js";
import { NEW_CONNECTION_PROFILE } from "../../src/kit/model/connection-profile.js";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import type { AgentModel, ListedModel } from "../model.js";
import type { SecretStoreKind } from "../secrets.js";
import type { Prompter } from "../../src/kit/terminal.js";
import type { CommandContext } from "./context.js";
import { UsageError, type Words } from "./usage.js";

export interface ModelStatus {
  model: AgentModel | null;
  hasKey: boolean;
  keyStore: SecretStoreKind;
}

export interface ThinkingStatus {
  levels: PiThinkingLevel[];
  chosen: PiThinkingLevel | null;
  thinking: PiThinkingLevel;
}

const STORE_NAMES: Record<SecretStoreKind, string> = {
  keychain: "系统钥匙串",
  windows: "Windows 数据保护",
  "secret-tool": "系统密钥环",
  file: "本机文件（只有当前用户可读）"
};

const APIS: { value: FormicandModelApi; label: string }[] = [
  { value: "openai-completions", label: "Chat Completions" },
  { value: "openai-responses", label: "Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" }
];
const apiName = (api: FormicandModelApi) => APIS.find(({ value }) => value === api)?.label ?? api;

/** Models listed at once; a service may offer hundreds, so the rest are found by typing part of a name. */
const SHOWN_MODELS = 20;

const saved = ({ model, keyStore }: ModelStatus) =>
  `已保存：${String(model?.model)} @ ${String(model?.baseUrl)}，Key 存在${STORE_NAMES[keyStore]}`;

export function modelLines({ model, hasKey, keyStore }: ModelStatus): string[] {
  if (!model) return ["模型：还没有设置，运行 queen model"];
  return [
    `模型：${model.model}`,
    `地址：${model.baseUrl}`,
    `接口格式：${apiName(model.api)}`,
    `Key：${hasKey ? `已保存在${STORE_NAMES[keyStore]}` : "没有设置"}`
  ];
}

export function thinkingLine({ levels, chosen, thinking }: ThinkingStatus): string {
  return `推理强度：${thinking}${chosen ? "" : "（模型默认）"}，可选 ${levels.join("、")}`;
}

async function askName(prompt: Prompter, print: (text: string) => void, models: ListedModel[], now?: string) {
  const current = models.length && !models.some(({ id }) => id === now) ? undefined : now;
  const keep = current ? `，回车用 ${current}` : "";
  if (!models.length) {
    print("没能读到模型列表，请直接输入模型名称。");
    for (;;) {
      const name = await prompt.line(`模型名称${keep}：`, { fallback: current });
      if (name) return name;
    }
  }
  let shown = models;
  for (;;) {
    shown.slice(0, SHOWN_MODELS).forEach(({ id, name }, index) => {
      print(`  ${String(index + 1)}  ${id}${name ? `（${name}）` : ""}`);
    });
    if (shown.length > SHOWN_MODELS) print(`  还有 ${String(shown.length - SHOWN_MODELS)} 个没有列出`);
    const said = await prompt.line(`选模型（编号，或名称里的几个字${keep}）：`, { fallback: current });
    if (!said) continue;
    const numbered = /^\d+$/.test(said) ? shown.slice(0, SHOWN_MODELS).at(Number(said) - 1) : undefined;
    if (numbered && Number(said) > 0) return numbered.id;
    if (models.some(({ id }) => id === said)) return said;
    const found = models.filter(({ id, name }) =>
      `${id} ${name ?? ""}`.toLowerCase().includes(said.toLowerCase())
    );
    if (found.length) shown = found;
    else if (await prompt.yes(`列表里没有 ${said}，仍然用它吗？`)) return said;
    else shown = models;
  }
}

/**
 * Ask for a model connection step by step and save it once it answers. False
 * when the owner left it as it was: with an empty address, where that may be
 * skipped, or after a failed try.
 */
export async function askModel(ctx: CommandContext, skippable = false): Promise<boolean> {
  const { prompt, print } = ctx;
  const before = await ctx.settings<ModelStatus>("/model");
  const draft: Partial<AgentModel> = { ...before.model };
  for (;;) {
    const baseUrl = (
      await prompt.line(
        `模型地址（以 https:// 开头${draft.baseUrl ? `，回车用 ${draft.baseUrl}` : skippable ? "，回车跳过" : ""}）：`,
        { fallback: draft.baseUrl }
      )
    ).replace(/\/+$/, "");
    if (!baseUrl) {
      if (skippable) return false;
      continue;
    }
    draft.baseUrl = baseUrl;
    draft.api = await prompt.choose("接口格式", APIS, draft.api ?? NEW_CONNECTION_PROFILE.api);
    // The saved key was given for the saved server; another one gets its own.
    const reuse = before.hasKey && sameModelServer(before.model?.baseUrl, baseUrl);
    let apiKey = "";
    do
      apiKey = await prompt.line(`API Key（输入时不显示${reuse ? "，回车用已保存的" : ""}）：`, {
        hidden: true
      });
    while (!apiKey && !reuse);
    const connection = { baseUrl, api: draft.api, ...(apiKey ? { apiKey } : {}) };
    try {
      print("正在读取模型列表…");
      const { models } = await ctx.whileHere(
        ctx.settings<{ models: ListedModel[] }>("/model/list", "POST", connection)
      );
      draft.model = await askName(prompt, print, models, draft.model);
      print("正在试连…");
      const { durationMs } = await ctx.whileHere(
        ctx.settings<{ durationMs: number }>("/model/test", "POST", { ...connection, model: draft.model })
      );
      print(`连接正常（${String(durationMs)} 毫秒）。`);
    } catch (error) {
      if (!(error instanceof RequestInputError) || prompt.left) throw error;
      print(error.message);
      const next = await prompt.choose("接下来", [
        { value: "again", label: "重新填写" },
        { value: "save", label: "仍然保存" },
        { value: "leave", label: "不改了" }
      ]);
      if (next === "leave") return false;
      if (next === "again" || !draft.model) continue;
    }
    print(saved(await ctx.settings<ModelStatus>("/model", "PUT", { ...connection, model: draft.model })));
    return true;
  }
}

async function setModel(ctx: CommandContext, args: string[]) {
  let values: { "base-url"?: string; model?: string; api?: string };
  try {
    ({ values } = parseArgs({
      args,
      options: { "base-url": { type: "string" }, model: { type: "string" }, api: { type: "string" } }
    }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS"))
      throw new UsageError("model", (error as Error).message);
    throw error;
  }
  const moved =
    values["base-url"] !== undefined &&
    !sameModelServer((await ctx.settings<ModelStatus>("/model")).model?.baseUrl, values["base-url"]);
  const apiKey = await ctx.secret(`API Key（输入时不显示${moved ? "" : "，回车用已保存的"}）：`);
  ctx.print(
    saved(
      await ctx.settings<ModelStatus>("/model", "PUT", {
        ...(values["base-url"] === undefined ? {} : { baseUrl: values["base-url"] }),
        ...(values.model === undefined ? {} : { model: values.model }),
        ...(values.api === undefined ? {} : { api: values.api }),
        apiKey
      })
    )
  );
}

async function thinking(ctx: CommandContext, level: string | undefined) {
  const now = await ctx.settings<ThinkingStatus | null>("/model/thinking");
  if (!now) throw new RequestInputError("还没有设置模型，请先运行 queen model");
  if (level === undefined) {
    ctx.print(thinkingLine(now));
    return;
  }
  if (level !== "default" && !now.levels.some((known) => known === level))
    throw new RequestInputError(`这个模型的推理强度可以是 ${now.levels.join("、")}，或 default（模型默认）`);
  ctx.print(
    thinkingLine(
      await ctx.settings<ThinkingStatus>("/model/thinking", "PUT", level === "default" ? {} : { level })
    )
  );
}

export async function modelCommand(ctx: CommandContext, args: string[]) {
  const words: Words = args;
  const [action] = words;
  const rest = args.slice(1);
  if (action === "set") await setModel(ctx, rest);
  else if (action === "thinking" && rest.length <= 1) await thinking(ctx, rest[0]);
  else if (action === "test" && !rest.length) {
    const { durationMs } = await ctx.settings<{ durationMs: number }>("/model/test", "POST", {});
    ctx.print(`连接正常（${String(durationMs)} 毫秒）。`);
  } else if ((action === "show" && !rest.length) || (action === undefined && !ctx.interactive))
    ctx.print(modelLines(await ctx.settings<ModelStatus>("/model")).join("\n"));
  else if (action === undefined) {
    if (!(await askModel(ctx))) ctx.print("没有改动。");
  } else throw new UsageError("model");
}
