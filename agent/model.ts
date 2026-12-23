import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { NEW_CONNECTION_PROFILE } from "../src/kit/model/connection-profile.js";
import { ALL_LEVELS } from "../src/kit/model/model-levels.js";
import {
  KEY_FOR_ANOTHER_SERVER,
  normalizeModelApi,
  sameModelServer,
  type FormicandModelApi,
  type PiThinkingLevel
} from "../src/kit/model/model-settings.js";
import { replaceFile } from "../src/kit/replace-file.js";
import { RequestInputError } from "../src/kit/request-input-error.js";
import type { SecretStore } from "./secrets.js";

/** The brain's model connection. The key is kept apart, in the secret store. */
export interface AgentModel {
  baseUrl: string;
  model: string;
  api: FormicandModelApi;
  /** The thinking level the owner chose; absent, the brain picks one for the model. */
  thinking?: PiThinkingLevel;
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

/** Where a connection goes and how it speaks, without the model. */
function parseEndpoint(input: { baseUrl?: unknown; api?: unknown }): Omit<AgentModel, "model"> {
  if (typeof input.baseUrl !== "string" || !input.baseUrl.trim())
    throw new ModelFieldError("baseUrl", "请填写模型地址");
  let api: FormicandModelApi;
  try {
    api = normalizeModelApi(input.api);
  } catch (error) {
    if (error instanceof RequestInputError) throw new ModelFieldError("api", error.message);
    throw error;
  }
  return { baseUrl: parseBaseUrl(input.baseUrl.trim()), api };
}

/** A thinking level Pi knows, or undefined for the model's own. */
export function parseThinking(value: unknown): PiThinkingLevel | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !(ALL_LEVELS as readonly string[]).includes(value))
    throw new RequestInputError(`思考强度须为 ${ALL_LEVELS.join("、")} 之一`);
  return value as PiThinkingLevel;
}

function parseModel(input: {
  baseUrl?: unknown;
  model?: unknown;
  api?: unknown;
  thinking?: unknown;
}): AgentModel {
  const endpoint = parseEndpoint(input);
  if (typeof input.model !== "string" || !input.model.trim())
    throw new ModelFieldError("model", "请填写模型名称");
  const thinking = parseThinking(input.thinking);
  return { ...endpoint, model: input.model.trim(), ...(thinking ? { thinking } : {}) };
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

/** The key typed in, else the saved one, which only goes to the server it was given for. */
async function modelKey(
  home: string,
  store: SecretStore,
  baseUrl: string,
  key: string | undefined
): Promise<string> {
  const typed = key?.trim();
  if (typed) {
    if (typed.length > 4096 || /[\r\n\0]/.test(typed))
      throw new ModelFieldError("apiKey", "API Key 格式不对");
    return typed;
  }
  const saved = await store.get(MODEL_KEY);
  if (saved === undefined) throw new ModelFieldError("apiKey", "请填写 API Key");
  if (!sameModelServer((await readAgentModel(home))?.baseUrl, baseUrl))
    throw new ModelFieldError("apiKey", KEY_FOR_ANOTHER_SERVER);
  return saved;
}

/** The key is saved before the settings that point to it; without a new key the saved one stays. */
export async function saveAgentModel(
  home: string,
  store: SecretStore,
  model: AgentModel,
  key: string | undefined
) {
  const value = await modelKey(home, store, model.baseUrl, key);
  await mkdir(home, { recursive: true, mode: 0o700 });
  if (!key?.trim()) return writeModel(home, model);
  const before = await store.get(MODEL_KEY);
  await store.set(MODEL_KEY, value);
  try {
    await writeModel(home, model);
  } catch (error) {
    // The settings still name the server before, which the new key was not given for.
    await (before === undefined ? store.delete(MODEL_KEY) : store.set(MODEL_KEY, before));
    throw error;
  }
}

async function writeModel(home: string, model: AgentModel) {
  await replaceFile(modelFile(home), JSON.stringify(model, null, 2) + "\n", { mode: 0o600 });
}

/** Keep the owner's thinking level with the saved model; undefined goes back to the model's own. */
export async function saveAgentThinking(home: string, thinking: PiThinkingLevel | undefined) {
  const saved = await readAgentModel(home);
  if (!saved) throw new RequestInputError("还没有设置模型连接");
  const { thinking: _before, ...model } = saved;
  const next: AgentModel = thinking ? { ...model, thinking } : model;
  await writeModel(home, next);
  return next;
}

/** One real request with these settings; the key typed in, else the saved one. */
export async function testAgentModel(
  home: string,
  store: SecretStore,
  model: AgentModel,
  key: string | undefined
) {
  const { testModelConnection } = await import("../src/kit/model/connection-test.js");
  return testModelConnection(
    { ...NEW_CONNECTION_PROFILE, ...model, apiKey: await modelKey(home, store, model.baseUrl, key) },
    { client: "Formicand-Queen" }
  );
}

/** A model a connection offers, with what the provider or models.dev says it can do. */
export interface ListedModel {
  id: string;
  name?: string;
  reasoning?: boolean;
  images?: boolean;
  contextWindow?: number;
}

/**
 * The models a connection offers, read from its `/models` listing with the
 * key typed in, else the saved one. Empty when the listing cannot be read;
 * the model is then typed by name.
 */
export async function listAgentModels(
  home: string,
  store: SecretStore,
  changes: { baseUrl?: unknown; api?: unknown },
  key: string | undefined
): Promise<{ models: ListedModel[] }> {
  const endpoint = parseEndpoint({ ...(await readAgentModel(home)), ...changes });
  const [{ availableModels }, { modelsDevModel }] = await Promise.all([
    import("../src/kit/model/model-catalog.js"),
    import("../src/kit/model/models-dev.js")
  ]);
  const listed = await availableModels(
    { ...endpoint, apiKey: await modelKey(home, store, endpoint.baseUrl, key), model: "" },
    "Formicand-Queen"
  );
  return {
    models: listed
      .filter((entry) => entry.id)
      .map((entry) => {
        const known = modelsDevModel(endpoint.baseUrl, entry.id);
        const name = entry.name ?? known?.name;
        const facts = {
          reasoning: entry.levels ? entry.levels.some((level) => level !== "off") : known?.reasoning,
          images: entry.limits?.images ?? known?.images,
          contextWindow: entry.limits?.contextWindow ?? known?.contextWindow
        };
        return {
          id: entry.id,
          ...(name && name !== entry.id ? { name } : {}),
          ...Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined))
        };
      })
  };
}
