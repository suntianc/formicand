import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NEW_CONNECTION_PROFILE } from "../src/kit/model/connection-profile.js";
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

/** Bad input in one field, so the window can mark that field. */
export class ModelFieldError extends RequestInputError {
  constructor(
    readonly field: "baseUrl" | "model" | "api" | "apiKey",
    message: string
  ) {
    super(message);
  }
}

const modelFile = (home: string) => join(home, "model.json");

function parseBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    if (error instanceof TypeError)
      throw new ModelFieldError("baseUrl", "模型地址须以 http:// 或 https:// 开头");
    throw error;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new ModelFieldError("baseUrl", "模型地址须以 http:// 或 https:// 开头");
  return value.replace(/\/+$/, "");
}

function parseModel(input: { baseUrl?: unknown; model?: unknown; api?: unknown }): AgentModel {
  if (typeof input.baseUrl !== "string" || !input.baseUrl.trim())
    throw new ModelFieldError("baseUrl", "请填写模型地址");
  if (typeof input.model !== "string" || !input.model.trim())
    throw new ModelFieldError("model", "请填写模型名称");
  let api: FormicandModelApi;
  try {
    api = normalizeModelApi(input.api);
  } catch (error) {
    if (error instanceof RequestInputError) throw new ModelFieldError("api", error.message);
    throw error;
  }
  return { baseUrl: parseBaseUrl(input.baseUrl.trim()), model: input.model.trim(), api };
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
  changes: { baseUrl?: unknown; model?: unknown; api?: unknown }
): Promise<AgentModel> {
  return parseModel({ ...(await readAgentModel(home)), ...changes });
}

/** The key typed in, else the saved one. */
async function modelKey(store: SecretStore, key: string | undefined): Promise<string> {
  const typed = key?.trim();
  if (typed) {
    if (typed.length > 4096 || /[\r\n\0]/.test(typed))
      throw new ModelFieldError("apiKey", "API Key 格式不对");
    return typed;
  }
  const saved = await store.get(MODEL_KEY);
  if (saved === undefined) throw new ModelFieldError("apiKey", "请填写 API Key");
  return saved;
}

/** The key is saved before the settings that point to it; without a new key the saved one stays. */
export async function saveAgentModel(
  home: string,
  store: SecretStore,
  model: AgentModel,
  key: string | undefined
) {
  const value = await modelKey(store, key);
  await mkdir(home, { recursive: true, mode: 0o700 });
  if (key?.trim()) await store.set(MODEL_KEY, value);
  const staged = `${modelFile(home)}.${String(process.pid)}.tmp`;
  await writeFile(staged, JSON.stringify(model, null, 2) + "\n", { mode: 0o600 });
  await rename(staged, modelFile(home));
}

/** One real request with these settings; the key typed in, else the saved one. */
export async function testAgentModel(store: SecretStore, model: AgentModel, key: string | undefined) {
  const { testModelConnection } = await import("../src/kit/model/connection-test.js");
  return testModelConnection({
    ...NEW_CONNECTION_PROFILE,
    ...model,
    apiKey: await modelKey(store, key)
  });
}
