import { mkdir, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Brain, type BrainEvent } from "./brain/brain.js";
import { parseMessageText } from "./brain/incoming.js";
import { brainPaths, brainThinking } from "./brain/launch.js";
import { memoryDirectory } from "./brain/memory.js";
import { attachmentPreview } from "../src/kit/attachments/preview.js";
import { attachedFiles, keepReference, queenPaths, queenAttachment } from "./brain/attachments.js";
import { saveUpload } from "./brain/uploads.js";
import { BRAIN_TASK, handleComputer, openComputer } from "./computer.js";
import { controllable, isComputerRequest, passToComputer } from "./computers.js";
import { listenControl } from "./control.js";
import { controlAddress, localJoinFile } from "../src/kit/link/local.js";
import { Devices, type Device } from "./devices.js";
import type { ComputerDriver } from "../src/kit/computer/computer-use.js";
import { AGENT_API, AGENT_FEATURES, type AgentFeature } from "../src/kit/link/api.js";
import { checkDeviceName, LinkError } from "../src/kit/link/link.js";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { loadIdentity, type AgentIdentity } from "./identity.js";
import {
  deleteMemory,
  listMemories,
  MEMORY_LIMITS,
  MemoryError,
  readMemory,
  writeMemory,
  type MemoryType
} from "../src/kit/memory/memory-store.js";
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
import { agentSearchStatus, saveAgentSearch } from "./search.js";
import { LinkServer, linkPort } from "./link-server.js";
import { NodeJobs, type JobCard } from "./node-jobs.js";
import { Nodes } from "./nodes.js";
import { Outputs, type Output } from "./outputs.js";
import { PairingCodes } from "./pairing.js";
import { readProfile, saveProfile } from "./profile.js";
import { Proposals, type Proposal } from "./proposals.js";
import { svgQr } from "./qr.js";
import { openSecretStore, writePrivate } from "./secrets.js";
import { tailscaleName } from "./tailscale.js";
import { detectInstallation, githubRepository, Updater, type UpdateStatus } from "./update.js";

export interface AgentStatus {
  app: "formicand-agent";
  version: string;
  /** The routes' version and what this Agent offers beyond them; see src/kit/link/api.ts. */
  api: number;
  features: AgentFeature[];
  pid: number;
  startedAt: string;
  home: string;
}

export interface AgentService {
  status: AgentStatus;
  close(): Promise<void>;
}

function json(response: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  // A fixed length keeps the reply plain for the native programs' small HTTP readers.
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text)
  });
  response.end(text);
}

const BODY_LIMIT = 64 * 1024;

/** The JSON object a request carries. */
async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new RequestInputError("请求内容太大");
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new RequestInputError("请求内容不是 JSON");
    throw error;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new RequestInputError("请求内容须为 JSON 对象");
  return body as Record<string, unknown>;
}

/** The model fields of a request, and the key if one was typed. */
async function modelInput(request: IncomingMessage) {
  const body = await readBody(request);
  if (body.apiKey !== undefined && typeof body.apiKey !== "string")
    throw new ModelFieldError("apiKey", "API Key 格式不对");
  const changes = Object.fromEntries(
    (["baseUrl", "model", "api"] as const)
      .filter((name) => body[name] !== undefined)
      .map((name) => [name, body[name]])
  );
  return { changes, key: body.apiKey };
}

/** What the event stream carries besides the brain's own events. */
export type ServiceEvent =
  | { type: "proposal"; proposal: Proposal }
  | { type: "proposal-closed"; id: string; approved: boolean }
  | ({ type: "update" } & UpdateStatus)
  /** A paired device came online, went offline, was added or removed. */
  | { type: "devices"; devices: DeviceView[] }
  /** The jobs she sent to the owner's computers; then each as it changes, and one that never got there. */
  | { type: "jobs"; jobs: JobCard[] }
  | { type: "job"; job: JobCard }
  | { type: "job-gone"; job: string }
  /** The files she made for the owner. */
  | { type: "outputs"; outputs: Output[] };

/** A paired device as clients see it. */
export type DeviceView = Omit<Device, "publicKey"> & {
  online: boolean;
  /** The owner's other computers can work in it now; an older Formicand has to be upgraded first. */
  controllable: boolean;
};

/**
 * The brain's events as they happen, one JSON object per line, starting with
 * its state, where updates stand, the devices, the jobs and the files she
 * made, then each of these as it changes and proposals as they are made and
 * answered. The stream stays open until the caller leaves.
 */
function streamEvents(
  brain: Brain,
  proposals: Proposals,
  updater: Updater,
  link: LinkServer,
  deviceViews: () => DeviceView[],
  jobs: NodeJobs,
  outputs: Outputs,
  response: ServerResponse
) {
  response.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store"
  });
  const write = (event: BrainEvent | ServiceEvent) => response.write(`${JSON.stringify(event)}\n`);
  const proposed = (proposal: Proposal) => write({ type: "proposal", proposal });
  const closed = ({ id, approved }: { id: string; approved: boolean }) =>
    write({ type: "proposal-closed", id, approved });
  const updated = (update: UpdateStatus) => write({ type: "update", ...update });
  const present = () => write({ type: "devices", devices: deviceViews() });
  const moved = (job: JobCard) => write({ type: "job", job });
  const gone = (job: string) => write({ type: "job-gone", job });
  const made = (list: Output[]) => write({ type: "outputs", outputs: list });
  write({ type: "state", ...brain.status() });
  updated(updater.status());
  present();
  write({ type: "jobs", jobs: jobs.cards() });
  made(outputs.list());
  brain.on("event", write);
  proposals.on("proposal", proposed);
  proposals.on("closed", closed);
  updater.on("change", updated);
  link.on("presence", present);
  jobs.on("job", moved);
  jobs.on("gone", gone);
  outputs.on("change", made);
  response.once("close", () => {
    brain.off("event", write);
    proposals.off("proposal", proposed);
    proposals.off("closed", closed);
    updater.off("change", updated);
    link.off("presence", present);
    jobs.off("job", moved);
    jobs.off("gone", gone);
    outputs.off("change", made);
  });
}

const PROPOSAL_ANSWER = /^\/proposals\/(\d+)\/answer$/;
const DEVICE = /^\/devices\/([0-9a-f]{4}(?:-[0-9a-f]{4}){3})$/;
const DEVICE_RESOURCES = /^\/devices\/([0-9a-f]{4}(?:-[0-9a-f]{4}){3})\/resources$/;
const JOB = /^\/jobs\/([^/?]+)(?:\/(message|answer|stop|reply))?$/;
const MEMORY = /^\/memory\/([^/?]+)$/;

/**
 * What a paired device may ask over its link. Issuing pairing codes,
 * answering a device that wants to pair and adding this machine's own
 * desktop stay with this machine, as do the
 * routes the brain's own tools call, other computers' projects among them.
 */
const DEVICE_ROUTES: [string, RegExp][] = [
  ["GET", /^\/status$/],
  ["GET", /^\/model$/],
  ["PUT", /^\/model$/],
  ["POST", /^\/model\/test$/],
  ["GET", /^\/model\/thinking$/],
  ["PUT", /^\/model\/thinking$/],
  ["POST", /^\/model\/list$/],
  ["GET", /^\/search$/],
  ["PUT", /^\/search$/],
  ["GET", /^\/profile$/],
  ["PUT", /^\/profile$/],
  ["GET", /^\/memory$/],
  ["GET", MEMORY],
  ["PUT", MEMORY],
  ["DELETE", MEMORY],
  ["GET", /^\/update$/],
  ["PUT", /^\/update$/],
  ["POST", /^\/update\/(?:check|install)$/],
  ["GET", /^\/brain$/],
  ["GET", /^\/brain\/events$/],
  ["GET", /^\/brain\/history$/],
  ["POST", /^\/brain\/messages$/],
  ["POST", /^\/brain\/files\?/],
  ["GET", /^\/brain\/paths\?/],
  ["GET", /^\/brain\/preview\?/],
  ["POST", /^\/brain\/retry$/],
  ["POST", /^\/brain\/stop$/],
  ["GET", /^\/proposals$/],
  ["POST", PROPOSAL_ANSWER],
  ["GET", /^\/devices$/],
  ["GET", DEVICE_RESOURCES],
  // Sending, answering and stopping are the brain's; the owner does these in the conversation itself.
  ["GET", /^\/jobs\/[^/?]+\/reply$/],
  // Every computer with a client is the owner's, so any of them may remove any other, as on this machine.
  ["DELETE", DEVICE]
];

/**
 * Whether a paired device may ask this. A server is worked in and given work;
 * all it may ask is whether the versions match, and to be removed itself.
 */
function deviceMay(device: Device, request: IncomingMessage): boolean {
  if (device.kind === "server")
    return (
      (request.method === "GET" && request.url === "/status") ||
      (request.method === "DELETE" && request.url === `/devices/${device.id}`)
    );
  if (isComputerRequest(request.url)) return true;
  return DEVICE_ROUTES.some(([method, path]) => request.method === method && path.test(request.url ?? ""));
}

/** How often the tailnet addresses are looked at again, as Tailscale may come up after the Agent. */
const ADDRESS_REFRESH_MS = 30_000;

/** The resident service. Only one runs per data home; a second start is refused. */
export async function startAgentService(options: {
  home: string;
  version: string;
  /** The window driver; by default the native one for this platform. */
  computerDriver?: ComputerDriver;
  /** Ends the process with this exit status after an update is put in place; by default updates only download. */
  restart?: (code: number) => void;
}): Promise<AgentService> {
  const address = controlAddress(options.home);
  await mkdir(options.home, { recursive: true, mode: 0o700 });
  const status: AgentStatus = {
    app: "formicand-agent",
    version: options.version,
    api: AGENT_API,
    features: [...AGENT_FEATURES],
    pid: process.pid,
    startedAt: new Date().toISOString(),
    home: options.home
  };
  const store = await openSecretStore(options.home);
  // Read from the keychain when first needed, not at every start.
  let identity: Promise<AgentIdentity> | undefined;
  const loadSelf = () =>
    (identity ??= loadIdentity(store).catch((error: unknown) => {
      identity = undefined;
      throw error;
    }));
  const pairing = new PairingCodes();
  const devices = new Devices(options.home);
  await devices.open();
  const brain = new Brain(options.home, store);
  await brain.open();
  const proposals = new Proposals(options.home, store);
  await proposals.open();
  const outputs = new Outputs(options.home);
  await outputs.open();
  const computer = openComputer(options.home, options.computerDriver);
  // The folder holding dist/agent: a checkout, or an installed copy's app folder.
  const appRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/[\\/]$/, "");
  const updater = new Updater({
    home: options.home,
    version: options.version,
    repository: githubRepository(
      JSON.parse(await readFile(join(appRoot, "package.json"), "utf8")) as Parameters<
        typeof githubRepository
      >[0]
    ),
    installation: options.restart
      ? await detectInstallation({ appRoot, platform: process.platform, env: process.env })
      : { kind: "manual", reason: "这个服务不能自己重启" },
    ...(process.env.FORMICAND_AGENT_RELEASES_URL === undefined
      ? {}
      : { releasesUrl: process.env.FORMICAND_AGENT_RELEASES_URL }),
    idle: () => {
      const brainNow = brain.status();
      return !brainNow.busy && brainNow.queued === 0;
    },
    restart: (code) => options.restart?.(code)
  });
  // Windows go back to the owner when a turn ends or the brain stops, as a Formicand Task's do when its run settles.
  brain.on("event", (event) => {
    if (event.type === "settled" || (event.type === "state" && event.state !== "ready"))
      computer.finishTask(BRAIN_TASK);
    if (event.type === "message" || event.type === "retry") outputs.began(event.id, event.at);
    if (event.type === "settled")
      outputs
        .settled(brain.history(), event.id, event.at)
        .catch((error: unknown) => console.error("[outputs] 没能记下这一轮的产出：", error));
  });
  /**
   * The model fields of a request. A device that points the model at another
   * address must bring the key for it: the saved key is never sent somewhere
   * a paired device chose, so a lost device cannot walk off with it.
   */
  async function searchStatus() {
    const [model, key] = await Promise.all([readAgentModel(options.home), store.get(MODEL_KEY)]);
    return agentSearchStatus(options.home, store, model, key);
  }

  async function modelRequest(request: IncomingMessage, fromDevice: boolean) {
    const input = await modelInput(request);
    if (fromDevice && input.changes.baseUrl !== undefined && !input.key?.trim()) {
      const saved = await readAgentModel(options.home);
      if (input.changes.baseUrl !== saved?.baseUrl)
        throw new ModelFieldError("apiKey", "从设备改模型地址时要同时填写 API Key");
    }
    return input;
  }

  /**
   * One memory, as the owner reads, edits or removes it in settings. A new one
   * is about the owner unless it says otherwise; an edit keeps its type. The
   * brain sees the change in its index when it next starts.
   */
  async function handleMemory(request: IncomingMessage, response: ServerResponse, name: string) {
    const directory = memoryDirectory(options.home);
    try {
      if (request.method === "GET") {
        const memory = await readMemory(directory, name);
        if (memory) json(response, 200, { memory });
        else json(response, 404, { error: "没有这条记忆" });
      } else if (request.method === "DELETE") {
        if (await deleteMemory(directory, name)) json(response, 200, { deleted: name });
        else json(response, 404, { error: "没有这条记忆" });
      } else if (request.method === "PUT") {
        const body = await readBody(request);
        if (typeof body.description !== "string" || typeof body.body !== "string")
          throw new RequestInputError("须给出一句话说明和正文");
        const type: MemoryType = (await readMemory(directory, name))?.type ?? "user";
        json(response, 200, {
          memory: await writeMemory(directory, { name, type, description: body.description, body: body.body })
        });
      } else json(response, 404, { error: "没有这个接口" });
    } catch (error) {
      if (error instanceof MemoryError) throw new RequestInputError(error.message);
      throw error;
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const device = link.deviceOf(request.socket);
    if (device && !deviceMay(device, request)) {
      json(response, 404, { error: "没有这个接口" });
      return;
    }
    if (
      !device &&
      (await handleComputer(
        computer,
        request,
        response,
        () => readBody(request),
        (code, body) => json(response, code, body)
      ))
    )
      return;
    if (device && isComputerRequest(request.url)) await passToComputer(link, request, response);
    else if (request.method === "GET" && request.url === "/status") json(response, 200, status);
    else if (request.method === "GET" && request.url === "/model") {
      const [model, key] = await Promise.all([readAgentModel(options.home), store.get(MODEL_KEY)]);
      json(response, 200, { model: model ?? null, hasKey: key !== undefined, keyStore: store.kind });
    } else if (request.method === "PUT" && request.url === "/model") {
      const { changes, key } = await modelRequest(request, device !== undefined);
      const model = await changedAgentModel(options.home, changes);
      await saveAgentModel(options.home, store, model, key);
      brain.reload();
      json(response, 200, { model, hasKey: true, keyStore: store.kind });
    } else if (request.method === "GET" && request.url === "/model/thinking") {
      const model = await readAgentModel(options.home);
      json(response, 200, model ? brainThinking(model) : null);
    } else if (request.method === "PUT" && request.url === "/model/thinking") {
      const body = await readBody(request);
      const model = await saveAgentThinking(options.home, parseThinking(body.level));
      await brain.rethink();
      json(response, 200, brainThinking(model));
    } else if (request.method === "POST" && request.url === "/model/list") {
      const { changes, key } = await modelRequest(request, device !== undefined);
      json(response, 200, await listAgentModels(options.home, store, changes, key));
    } else if (request.method === "POST" && request.url === "/model/test") {
      const { changes, key } = await modelRequest(request, device !== undefined);
      json(response, 200, await testAgentModel(store, await changedAgentModel(options.home, changes), key));
    } else if (request.method === "GET" && request.url === "/search") {
      json(response, 200, await searchStatus());
    } else if (request.method === "PUT" && request.url === "/search") {
      await saveAgentSearch(options.home, store, await readBody(request));
      // The brain is given its search services when it starts.
      brain.reload();
      json(response, 200, await searchStatus());
    } else if (request.method === "GET" && request.url === "/profile")
      json(response, 200, await readProfile(options.home));
    else if (request.method === "PUT" && request.url === "/profile") {
      const before = await readProfile(options.home);
      const profile = await saveProfile(options.home, await readBody(request));
      // The brain reads the instructions with its system prompt, once per process.
      if (profile.instructions !== before.instructions) brain.reload();
      json(response, 200, profile);
    } else if (request.method === "GET" && request.url === "/memory")
      json(response, 200, {
        memories: await listMemories(memoryDirectory(options.home)),
        limit: MEMORY_LIMITS.entries
      });
    else if (MEMORY.test(request.url ?? "") && request.method !== "POST")
      await handleMemory(request, response, MEMORY.exec(request.url ?? "")?.[1] ?? "");
    else if (request.method === "POST" && request.url === "/pairing") {
      const [self, host] = await Promise.all([loadSelf(), tailscaleName()]);
      await link.setAddresses("name" in host ? host.addresses : []);
      const offer = pairing.issue(self, host, link.port);
      json(response, 200, { ...offer, qrSvg: svgQr(offer.code) });
    } else if (request.method === "POST" && request.url === "/pairing/answer") {
      const body = await readBody(request);
      if (typeof body.id !== "string" || typeof body.allow !== "boolean")
        throw new RequestInputError("须给出请求的 id 和 allow（true 或 false）");
      json(response, 200, { answered: await link.answer(body.id, body.allow) });
    } else if (request.method === "POST" && request.url === "/devices") {
      // Only this machine reaches this route, and only its owner can open the local
      // channel, so the device is added without a code or a question; it then
      // connects over loopback like any paired device.
      const body = await readBody(request);
      const publicKey =
        typeof body.publicKey === "string" ? Buffer.from(body.publicKey, "base64url") : undefined;
      if (publicKey?.length !== 32 || publicKey.toString("base64url") !== body.publicKey)
        throw new RequestInputError("publicKey 须为 32 字节 X25519 公钥的 base64url");
      let name: string;
      try {
        name = checkDeviceName(body.name);
      } catch (error) {
        if (error instanceof LinkError) throw new RequestInputError(error.message);
        throw error;
      }
      const port = link.port;
      if (port === undefined) {
        json(response, 503, { error: "personal Agent 没能在本机监听设备连接" });
        return;
      }
      // The key first, so a keychain that refuses leaves no device behind.
      const self = await loadSelf();
      const device = await devices.add(publicKey, name);
      link.emit("presence");
      await writePrivate(
        localJoinFile(options.home),
        Buffer.from(JSON.stringify({ publicKey: self.publicKey, port }))
      );
      console.error(`[link] 本机桌面端已接入：${device.name}（${device.id}）`);
      json(response, 200, {
        device: { id: device.id, name: device.name },
        agent: { publicKey: self.publicKey, fingerprint: self.fingerprint },
        port,
        version: options.version
      });
    } else if (request.method === "GET" && request.url === "/devices")
      json(response, 200, {
        devices: deviceViews(),
        request: link.request
      });
    else if (request.method === "GET" && DEVICE_RESOURCES.test(request.url ?? "")) {
      const id = DEVICE_RESOURCES.exec(request.url ?? "")?.[1] ?? "";
      try {
        json(response, 200, await nodes.resources(id));
      } catch (error) {
        if (!(error instanceof LinkError)) throw error;
        json(response, 502, { error: error.message });
      }
    } else if (request.method === "GET" && request.url === "/nodes")
      json(response, 200, { nodes: await nodes.list() });
    else if (request.method === "GET" && request.url === "/jobs") json(response, 200, { jobs: jobs.list() });
    else if (request.method === "POST" && request.url === "/jobs")
      json(response, 200, await jobs.dispatch(await readBody(request)));
    else if (JOB.test(request.url ?? "") && ["GET", "POST"].includes(request.method ?? "")) {
      const [, id = "", what] = JOB.exec(request.url ?? "") ?? [];
      if (request.method === "GET" && !what) json(response, 200, await jobs.read(id));
      else if (request.method === "GET" && what === "reply")
        try {
          json(response, 200, { reply: await jobs.reply(id) });
        } catch (error) {
          if (!(error instanceof LinkError)) throw error;
          json(response, 502, { error: error.message });
        }
      else if (request.method === "POST" && what === "message")
        json(response, 200, await jobs.message(id, await readBody(request)));
      else if (request.method === "POST" && what === "answer")
        json(response, 200, await jobs.answer(id, await readBody(request)));
      else if (request.method === "POST" && what === "stop") json(response, 200, await jobs.stop(id));
      else json(response, 404, { error: "没有这个接口" });
    } else if (request.method === "DELETE" && DEVICE.test(request.url ?? "")) {
      const id = DEVICE.exec(request.url ?? "")?.[1] ?? "";
      if (!(await devices.remove(id))) {
        json(response, 404, { error: "没有这台设备" });
        return;
      }
      link.emit("presence");
      // A device removing itself hears the answer before its link closes.
      json(response, 200, { removed: id });
      // Its links close once the answer is on its way, even if the asker has already gone.
      setImmediate(() => link.disconnect(id));
    } else if (request.method === "GET" && request.url === "/update") json(response, 200, updater.status());
    else if (request.method === "POST" && request.url === "/update/check")
      json(response, 200, await updater.check());
    else if (request.method === "POST" && request.url === "/update/install")
      json(response, 200, await updater.install());
    else if (request.method === "PUT" && request.url === "/update") {
      const body = await readBody(request);
      if (typeof body.auto !== "boolean") throw new RequestInputError("auto 须为 true 或 false");
      json(response, 200, await updater.setAuto(body.auto));
    } else if (request.method === "GET" && request.url === "/brain") json(response, 200, brain.status());
    else if (request.method === "GET" && request.url === "/brain/history")
      json(response, 200, { events: brain.history() });
    else if (request.method === "GET" && request.url === "/brain/events")
      streamEvents(brain, proposals, updater, link, deviceViews, jobs, outputs, response);
    else if (!device && request.method === "POST" && request.url === "/brain/local-reference") {
      const body = await readBody(request);
      if (body.publicKey !== (await loadSelf()).publicKey)
        throw new RequestInputError("Queen 已切换，请重新选择文件");
      json(response, 200, await keepReference(options.home, body.path));
    } else if (request.method === "GET" && request.url?.startsWith("/brain/paths?")) {
      const query = new URL(request.url, "http://agent").searchParams;
      json(response, 200, { files: await queenPaths(options.home, query.get("q") ?? "") });
    } else if (request.method === "GET" && request.url?.startsWith("/brain/preview?")) {
      const query = new URL(request.url, "http://agent").searchParams;
      const input = await queenAttachment(options.home, query.get("path") ?? "");
      const { file, bytes } = input;
      if (query.get("raw") === "1" && ["audio", "video", "image", "archive"].includes(file.kind)) {
        response.writeHead(200, {
          "content-type": file.mimeType,
          ...(file.kind === "archive" ? { "content-disposition": "attachment" } : {}),
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
          "content-length": bytes.length
        });
        response.end(bytes);
      } else {
        const content = await attachmentPreview(input, query);
        json(response, 200, { file, ...content });
      }
    } else if (request.method === "POST" && request.url?.startsWith("/brain/files?")) {
      const query = new URL(request.url, "http://agent").searchParams;
      json(response, 200, await saveUpload(brainPaths(options.home).work, query, request));
    } else if (request.method === "POST" && request.url === "/brain/messages") {
      const body = await readBody(request);
      const files = await attachedFiles(options.home, body.files);
      const text = parseMessageText(body.text, { withFiles: files.length > 0 });
      json(response, 200, brain.send(text, { from: "owner", via: device ? "client" : "terminal" }, files));
    } else if (request.method === "POST" && request.url === "/brain/retry") {
      const body = await readBody(request);
      if (typeof body.id !== "string") throw new RequestInputError("须给出要重试的一轮的 id");
      json(response, 200, brain.retry(body.id, { from: "owner", via: device ? "client" : "terminal" }));
    } else if (request.method === "POST" && request.url === "/brain/stop")
      json(response, 200, await brain.stop());
    else if (request.method === "GET" && request.url === "/proposals")
      json(response, 200, { proposals: proposals.list() });
    else if (request.method === "POST" && request.url === "/proposals")
      json(response, 200, await proposals.propose(await readBody(request)));
    else if (request.method === "POST" && PROPOSAL_ANSWER.test(request.url ?? "")) {
      const id = PROPOSAL_ANSWER.exec(request.url ?? "")?.[1] ?? "";
      const body = await readBody(request);
      if (typeof body.approve !== "boolean") throw new RequestInputError("approve 须为 true 或 false");
      const answer = await proposals.answer(id, body.approve, body.secrets);
      // The brain starts again to see the change before it reads the answer.
      if (answer.changed) brain.reload();
      // The answer stands once applied; a brain that cannot take the message now only misses hearing it.
      let message: string | null = null;
      try {
        message = brain.send(answer.message, { from: "owner", via: "confirmation" }).id;
      } catch (error) {
        console.error(
          `[proposals] 答复已生效，但没能告诉大脑：${error instanceof Error ? error.message : String(error)}`
        );
      }
      json(response, 200, { approved: answer.approved, message });
    } else json(response, 404, { error: "没有这个接口" });
  }
  const serve = (request: IncomingMessage, response: ServerResponse) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof RequestInputError)
        json(response, 400, {
          error: error.message,
          ...(error instanceof ModelFieldError ? { field: error.field } : {})
        });
      else if (response.headersSent) {
        console.error(error);
        response.destroy();
      } else {
        console.error(error);
        json(response, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    });
  };
  // Paired devices' requests arrive on their links and are answered like local ones, within DEVICE_ROUTES.
  const remote = createServer(serve);
  const link = new LinkServer({
    identity: loadSelf,
    devices,
    pairing,
    version: options.version,
    http: remote,
    port: linkPort(process.env)
  });
  const nodes = new Nodes(devices, link);
  const jobs = new NodeJobs(options.home, nodes, brain);
  await jobs.open();
  // A computer that comes back is asked at once what it finished meanwhile.
  link.on("presence", () => jobs.look());
  const deviceViews = () =>
    devices.list().map(({ publicKey: _key, ...shown }) => ({
      ...shown,
      online: link.linkOf(shown.id) !== undefined,
      controllable: controllable(link, shown.id)
    }));
  const server = await listenControl(address, serve);
  await link.setAddresses([]);
  const refreshAddresses = () =>
    tailscaleName()
      .then((host) => link.setAddresses("name" in host ? host.addresses : []))
      .catch((error: unknown) => console.error("[link] 没能更新 Tailscale 地址：", error));
  void refreshAddresses();
  const addressTimer = setInterval(() => void refreshAddresses(), ADDRESS_REFRESH_MS);
  addressTimer.unref();
  // Only the copy that holds the socket clears an earlier update's leftovers and checks for new ones.
  try {
    await updater.open();
  } catch (error) {
    // An update problem must not keep the Agent from running; the log keeps it.
    console.error("[update] 更新模块没能准备好：", error);
  }
  void brain.start();
  jobs.start();
  return {
    status,
    async close() {
      clearInterval(addressTimer);
      link.close();
      remote.closeAllConnections();
      // Open event streams would hold the server open.
      server.closeAllConnections();
      updater.close();
      computer.releaseSessions();
      await Promise.all([
        jobs.close(),
        brain.close().then(() => outputs.close()),
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        })
      ]);
    }
  };
}
