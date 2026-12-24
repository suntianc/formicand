import {
  deleteMemory,
  listMemories,
  MEMORY_LIMITS,
  MemoryError,
  readMemory,
  writeMemory,
  type MemoryType
} from "../src/kit/memory/memory-store.js";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { brainThinking } from "./brain/launch.js";
import { memoryDirectory } from "./brain/memory.js";
import {
  changedAgentModel,
  listAgentModels,
  MODEL_KEY,
  ModelFieldError,
  parseThinking,
  readAgentModel,
  saveAgentModel,
  saveAgentThinking,
  testAgentModel
} from "./model.js";
import { readProfile, saveProfile } from "./profile.js";
import { agentSearchStatus, saveAgentSearch } from "./search.js";
import type { SecretStore } from "./secrets.js";

/** One data home's settings, and the running brain that must hear of a change, if there is one. */
export interface SettingsHome {
  home: string;
  store: SecretStore;
  brain?: {
    /** Start again, to read what was saved. */
    reload(): void;
    /** Take a new thinking level. */
    rethink(): Promise<void>;
  };
}

export interface SettingsRequest {
  method: string;
  path: string;
  body: () => Promise<Record<string, unknown>>;
  /** It came from a paired device rather than this machine. */
  fromDevice?: boolean;
}

export interface SettingsAnswer {
  status: number;
  body: unknown;
}

const MEMORY = /^\/memory\/([^/?]+)$/;

const ok = (body: unknown): SettingsAnswer => ({ status: 200, body });

/**
 * The model fields of a request, and the key if one was typed. A device that
 * points the model at another address, even on the same server, must bring the
 * key for it: the saved key is never sent somewhere a paired device chose, so
 * a lost device cannot walk off with it.
 */
async function modelRequest({ home }: SettingsHome, request: SettingsRequest) {
  const body = await request.body();
  if (body.apiKey !== undefined && typeof body.apiKey !== "string")
    throw new ModelFieldError("apiKey", "API Key 格式不对");
  const changes: { baseUrl?: unknown; model?: unknown; api?: unknown } = Object.fromEntries(
    (["baseUrl", "model", "api"] as const)
      .filter((name) => body[name] !== undefined)
      .map((name) => [name, body[name]])
  );
  if (request.fromDevice && changes.baseUrl !== undefined && !body.apiKey?.trim()) {
    const saved = await readAgentModel(home);
    if (changes.baseUrl !== saved?.baseUrl)
      throw new ModelFieldError("apiKey", "从设备改模型地址时要同时填写 API Key");
  }
  return { changes, key: body.apiKey };
}

async function searchStatus({ home, store }: SettingsHome): Promise<SettingsAnswer> {
  const [model, key] = await Promise.all([readAgentModel(home), store.get(MODEL_KEY)]);
  return ok(await agentSearchStatus(home, store, model, key));
}

/** The model is read, changed and written back with its key: one change at a time, so that the key stays with its server. */
let saving: Promise<unknown> = Promise.resolve();
function inTurn<T>(change: () => Promise<T>): Promise<T> {
  const done = saving.then(change, change);
  saving = done;
  return done;
}

type Answer = (at: SettingsHome, request: SettingsRequest) => Promise<SettingsAnswer>;

const ROUTES: Record<string, Answer> = {
  "GET /model": async ({ home, store }) => {
    const [model, key] = await Promise.all([readAgentModel(home), store.get(MODEL_KEY)]);
    return ok({ model: model ?? null, hasKey: key !== undefined, keyStore: store.kind });
  },
  "PUT /model": async (at, request) => {
    const { home, store, brain } = at;
    const { changes, key } = await modelRequest(at, request);
    const model = await inTurn(async () => {
      const changed = await changedAgentModel(home, changes);
      await saveAgentModel(home, store, changed, key);
      return changed;
    });
    brain?.reload();
    return ok({ model, hasKey: true, keyStore: store.kind });
  },
  "GET /model/thinking": async ({ home }) => {
    const model = await readAgentModel(home);
    return ok(model ? brainThinking(model) : null);
  },
  "PUT /model/thinking": async ({ home, brain }, request) => {
    const { level } = await request.body();
    const thinking = parseThinking(level);
    const model = await inTurn(() => saveAgentThinking(home, thinking));
    await brain?.rethink();
    return ok(brainThinking(model));
  },
  "POST /model/list": async (at, request) => {
    const { changes, key } = await modelRequest(at, request);
    return ok(await listAgentModels(at.home, at.store, changes, key));
  },
  "POST /model/test": async (at, request) => {
    const { changes, key } = await modelRequest(at, request);
    return ok(await testAgentModel(at.home, at.store, await changedAgentModel(at.home, changes), key));
  },
  "GET /search": searchStatus,
  "PUT /search": async (at, request) => {
    await saveAgentSearch(at.home, at.store, await request.body());
    // The brain is given its search services when it starts.
    at.brain?.reload();
    return searchStatus(at);
  },
  "GET /profile": async ({ home }) => ok(await readProfile(home)),
  "PUT /profile": async ({ home, brain }, request) => {
    const before = await readProfile(home);
    const profile = await saveProfile(home, await request.body());
    // The brain reads the instructions with its system prompt, once per process.
    if (profile.instructions !== before.instructions) brain?.reload();
    return ok(profile);
  },
  "GET /memory": async ({ home }) =>
    ok({ memories: await listMemories(memoryDirectory(home)), limit: MEMORY_LIMITS.entries })
};

/**
 * One memory, as the owner reads, edits or removes it. A new one is about the
 * owner unless it says otherwise; an edit keeps its type. The brain sees the
 * change in its index when it next starts.
 */
async function memoryAnswer(home: string, request: SettingsRequest, name: string): Promise<SettingsAnswer> {
  const directory = memoryDirectory(home);
  const none = { status: 404, body: { error: "没有这条记忆" } };
  try {
    if (request.method === "GET") {
      const memory = await readMemory(directory, name);
      return memory ? ok({ memory }) : none;
    }
    if (request.method === "DELETE")
      return (await deleteMemory(directory, name)) ? ok({ deleted: name }) : none;
    const { description, body } = await request.body();
    if (typeof description !== "string" || typeof body !== "string")
      throw new RequestInputError("须给出一句话说明和正文");
    const type: MemoryType = (await readMemory(directory, name))?.type ?? "user";
    return ok({ memory: await writeMemory(directory, { name, type, description, body }) });
  } catch (error) {
    if (error instanceof MemoryError) throw new RequestInputError(error.message);
    throw error;
  }
}

/**
 * Answers a request about the owner's settings; undefined, at once, when it is
 * about something else. The service answers its devices and local commands with
 * it, and a command uses it directly while no service runs, so both sides
 * change the same files under the same rules.
 */
export function settingsAnswer(
  at: SettingsHome,
  request: SettingsRequest
): Promise<SettingsAnswer> | undefined {
  const { method, path } = request;
  const memory = MEMORY.exec(path)?.[1];
  if (memory !== undefined && ["GET", "PUT", "DELETE"].includes(method))
    return memoryAnswer(at.home, request, memory);
  const route = `${method} ${path}`;
  return Object.hasOwn(ROUTES, route) ? ROUTES[route](at, request) : undefined;
}
