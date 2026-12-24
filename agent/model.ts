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

/** Runs what it is given one after another. */
function queue() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const done = last.then(work, work);
    last = done;
    return done;
  };
}
/** One change of the connection at a time. Storing a key may wait for the owner to allow it. */
const inTurn = queue();
/** One change of the settings' file at a time, which waits for nobody. */
const onFile = queue();
/** The key being saved, until the settings name its server as well. */
let arriving: { key: string; named: Promise<void> } | undefined;
/** Goes up as each is. */
let arrivals = 0;

/** The saved settings and the key for them: never a key with a server it was not given for. */
export async function readModelConnection(
  home: string,
  store: SecretStore
): Promise<{ model: AgentModel | undefined; key: string | undefined }> {
  for (;;) {
    const before = arrivals;
    const [model, key] = await Promise.all([readAgentModel(home), store.get(MODEL_KEY)]);
    if (arriving && key === arriving.key) await arriving.named;
    else if (arrivals === before) return { model, key };
  }
}

/** The fields of a connection that may be changed, as they were sent. */
export interface ModelChanges {
  baseUrl?: unknown;
  model?: unknown;
  api?: unknown;
}

/** The key that came with a request, if any, and whether a paired device sent it. */
export interface GivenKey {
  key?: string;
  fromDevice?: boolean;
}

/** The saved settings with the given fields changed; checked before the owner is asked for the key. */
async function changedAgentModel(home: string, changes: ModelChanges): Promise<AgentModel> {
  return parseModel({ ...(await readAgentModel(home)), ...changes });
}

/**
 * The key typed in, else the saved one, which only goes to the server it was
 * given for. A device that points the model at another address, even on the
 * same server, must bring the key for it: the saved key is never sent
 * somewhere a paired device chose, so a lost device cannot walk off with it.
 */
async function modelKey(
  home: string,
  store: SecretStore,
  baseUrl: string,
  { key, fromDevice }: GivenKey
): Promise<string> {
  const typed = key?.trim();
  if (typed) {
    if (typed.length > 4096 || /[\r\n\0]/.test(typed))
      throw new ModelFieldError("apiKey", "API Key 格式不对");
    return typed;
  }
  const { model, key: saved } = await readModelConnection(home, store);
  if (fromDevice && model?.baseUrl !== baseUrl)
    throw new ModelFieldError("apiKey", "从设备改模型地址时要同时填写 API Key");
  if (saved === undefined) throw new ModelFieldError("apiKey", "请填写 API Key");
  if (!sameModelServer(model?.baseUrl, baseUrl)) throw new ModelFieldError("apiKey", KEY_FOR_ANOTHER_SERVER);
  return saved;
}

/** Change the saved connection; without a new key the saved one stays. */
export function changeAgentModel(
  home: string,
  store: SecretStore,
  changes: ModelChanges,
  given: GivenKey
): Promise<AgentModel> {
  return inTurn(async () => saveAgentModel(home, store, await changedAgentModel(home, changes), given));
}

/** The key is saved before the settings that point to it. */
async function saveAgentModel(
  home: string,
  store: SecretStore,
  model: AgentModel,
  given: GivenKey
): Promise<AgentModel> {
  const value = await modelKey(home, store, model.baseUrl, given);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const write = () =>
    onFile(async () => {
      // It may have been changed while the key was being stored.
      const next: AgentModel = { ...model, thinking: (await readAgentModel(home))?.thinking };
      await writeModel(home, next);
      return next;
    });
  const before = await store.get(MODEL_KEY);
  if (value === before) return write();
  let resolve = () => {};
  arriving = { key: value, named: new Promise((done) => (resolve = done)) };
  try {
    await store.set(MODEL_KEY, value);
    try {
      return await write();
    } catch (error) {
      // The settings still name the server before, which the new key was not given for.
      await (before === undefined ? store.delete(MODEL_KEY) : store.set(MODEL_KEY, before));
      throw error;
    }
  } finally {
    arriving = undefined;
    arrivals += 1;
    resolve();
  }
}

async function writeModel(home: string, model: AgentModel) {
  await replaceFile(modelFile(home), JSON.stringify(model, null, 2) + "\n", { mode: 0o600 });
}

/** Keep the owner's thinking level with the saved model; undefined goes back to the model's own. */
export function saveAgentThinking(home: string, thinking: PiThinkingLevel | undefined): Promise<AgentModel> {
  return onFile(async () => {
    const saved = await readAgentModel(home);
    if (!saved) throw new RequestInputError("还没有设置模型连接");
    const next: AgentModel = { ...saved, thinking };
    await writeModel(home, next);
    return next;
  });
}

/** One real request with these settings; the key typed in, else the saved one. */
export async function testAgentModel(
  home: string,
  store: SecretStore,
  changes: ModelChanges,
  given: GivenKey
) {
  const model = await changedAgentModel(home, changes);
  const { testModelConnection } = await import("../src/kit/model/connection-test.js");
  return testModelConnection(
    { ...NEW_CONNECTION_PROFILE, ...model, apiKey: await modelKey(home, store, model.baseUrl, given) },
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
  changes: ModelChanges,
  given: GivenKey
): Promise<{ models: ListedModel[] }> {
  const endpoint = parseEndpoint({ ...(await readAgentModel(home)), ...changes });
  const [{ availableModels }, { modelsDevModel }] = await Promise.all([
    import("../src/kit/model/model-catalog.js"),
    import("../src/kit/model/models-dev.js")
  ]);
  const listed = await availableModels(
    { ...endpoint, apiKey: await modelKey(home, store, endpoint.baseUrl, given), model: "" },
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
