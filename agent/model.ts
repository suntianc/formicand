import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeModelApi, type FormicandModelApi } from "../src/kit/model/model-settings.js";
import { RequestInputError } from "../src/kit/request-input-error.js";
import type { SecretStore } from "./secrets.js";

/** The brain's model connection. The key is kept apart, in the secret store. */
export interface AgentModel {
  baseUrl: string;
  model: string;
  api: FormicandModelApi;
}

export const MODEL_KEY = "model-key";

const modelFile = (home: string) => join(home, "model.json");

function parseBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    if (error instanceof TypeError) throw new RequestInputError(`模型地址不是有效网址：${value}`);
    throw error;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new RequestInputError(`模型地址须以 http:// 或 https:// 开头：${value}`);
  return value.replace(/\/+$/, "");
}

function parseModel(input: { baseUrl?: unknown; model?: unknown; api?: unknown }): AgentModel {
  if (typeof input.baseUrl !== "string" || !input.baseUrl.trim()) throw new RequestInputError("缺少模型地址");
  if (typeof input.model !== "string" || !input.model.trim()) throw new RequestInputError("缺少模型名称");
  return {
    baseUrl: parseBaseUrl(input.baseUrl.trim()),
    model: input.model.trim(),
    api: normalizeModelApi(input.api)
  };
}

/** undefined until the owner sets a model. */
export async function readAgentModel(home: string): Promise<AgentModel | undefined> {
  let text: string;
  try {
    text = await readFile(modelFile(home), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return parseModel(JSON.parse(text) as Record<string, unknown>);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RequestInputError)
      throw new Error(`模型设置文件损坏：${modelFile(home)}（${error.message}）`);
    throw error;
  }
}

/** The saved settings with the given fields changed; checked before the owner is asked for the key. */
export async function changedAgentModel(
  home: string,
  changes: { baseUrl?: string; model?: string; api?: string }
): Promise<AgentModel> {
  return parseModel({ ...(await readAgentModel(home)), ...changes });
}

/** The key is saved before the settings that point to it. */
export async function saveAgentModel(home: string, store: SecretStore, model: AgentModel, key: string) {
  if (!key.trim()) throw new RequestInputError("Key 不能为空");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await store.set(MODEL_KEY, key.trim());
  const staged = `${modelFile(home)}.${String(process.pid)}.tmp`;
  await writeFile(staged, JSON.stringify(model, null, 2) + "\n", { mode: 0o600 });
  await rename(staged, modelFile(home));
}
