import type { IncomingMessage, ServerResponse } from "node:http";
import { parseToolImageQuery, sendToolImage } from "../src/kit/tool-image.js";
import { attachmentPreview } from "../src/kit/attachments/preview.js";
import type { ComputerUse } from "../src/kit/computer/computer-use.js";
import { isLoopback } from "../src/kit/link/listener.js";
import { checkDeviceName, LinkError } from "../src/kit/link/link.js";
import { localJoinFile } from "../src/kit/link/local.js";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { attachedFiles, keepReference, queenAttachment, queenPaths } from "./brain/attachments.js";
import { parseChoice, parseMessageText } from "./brain/incoming.js";
import { brainPaths } from "./brain/launch.js";
import { saveUpload } from "./brain/uploads.js";
import { handleComputer } from "./computer.js";
import type { Device, Devices } from "./devices.js";
import { streamDirectory } from "./directory.js";
import type { AgentIdentity } from "./identity.js";
import { ModelFieldError } from "./model.js";
import type { Nodes } from "./nodes.js";
import type { PairingCodes } from "./pairing.js";
import { svgQr } from "./qr.js";
import { writePrivate } from "./secrets.js";
import type { AgentStatus } from "./service.js";
import { streamEvents, type EventSources } from "./service-events.js";
import { settingsAnswer, type SettingsHome } from "./settings.js";
import { tailscaleName } from "./tailscale.js";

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

/** A device's name from a request, which says what is wrong with one that will not do. */
function givenName(raw: unknown): string {
  try {
    return checkDeviceName(raw);
  } catch (error) {
    if (error instanceof LinkError) throw new RequestInputError(error.message);
    throw error;
  }
}

const PROPOSAL_ANSWER = /^\/proposals\/(\d+)\/answer$/;
const DEVICE = /^\/devices\/([0-9a-f]{4}(?:-[0-9a-f]{4}){3})$/;
const DEVICE_NAME = /^\/devices\/([0-9a-f]{4}(?:-[0-9a-f]{4}){3})\/name$/;
const DEVICE_RESOURCES = /^\/devices\/([0-9a-f]{4}(?:-[0-9a-f]{4}){3})\/resources$/;
const MEMORY = /^\/memory\/([^/?]+)$/;
/** The owner's other computers, as the asking one links to them itself; and where that one is reached. */
const DIRECTORY = /^\/computers$/;
const REACH = /^\/computers\/self$/;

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
  ["GET", /^\/brain\/tool-image\?/],
  ["POST", /^\/brain\/retry$/],
  ["POST", /^\/brain\/stop$/],
  ["GET", /^\/proposals$/],
  ["POST", PROPOSAL_ANSWER],
  ["GET", /^\/devices$/],
  ["GET", DIRECTORY],
  ["PUT", REACH],
  ["GET", DEVICE_RESOURCES],
  // Sending, answering and stopping are the brain's; the owner does these in the conversation itself.
  ["GET", /^\/jobs\/[^/?]+\/reply$/],
  // Every computer with a client is the owner's, so any of them may name or remove any other, as on this machine.
  ["PUT", DEVICE_NAME],
  ["DELETE", DEVICE]
];

/**
 * Whether a paired device may ask this. A server is worked in and given work;
 * all it may ask is whether the versions match, who may work in it, and to be
 * removed itself.
 */
function deviceMay(device: Device, request: IncomingMessage): boolean {
  if (device.kind === "server")
    return (
      (request.method === "GET" && (request.url === "/status" || DIRECTORY.test(request.url ?? ""))) ||
      (request.method === "PUT" && REACH.test(request.url ?? "")) ||
      (request.method === "DELETE" && request.url === `/devices/${device.id}`)
    );
  return DEVICE_ROUTES.some(([method, path]) => request.method === method && path.test(request.url ?? ""));
}

/** The running service's parts, which the routes act on. */
export interface ServiceParts extends EventSources {
  status: AgentStatus;
  loadSelf: () => Promise<AgentIdentity>;
  settings: SettingsHome;
  pairing: PairingCodes;
  devices: Devices;
  nodes: Nodes;
  computer: ComputerUse;
}

interface Ask {
  request: IncomingMessage;
  response: ServerResponse;
  /** The device asking, and where its link comes from; undefined for this machine. */
  sender: ReturnType<ServiceParts["link"]["senderOf"]>;
  /** What the path names, such as a device's id. */
  id: string;
  query: URLSearchParams;
  body(): Promise<Record<string, unknown>>;
  reply(status: number, body: unknown): void;
}

type Route = (at: ServiceParts, ask: Ask) => Promise<void> | void;

/** Answer with what came over a link to another computer, or say that it could not be reached. */
async function replyFromLink({ reply }: Ask, read: () => Promise<unknown>) {
  try {
    reply(200, await read());
  } catch (error) {
    if (!(error instanceof LinkError)) throw error;
    reply(502, { error: error.message });
  }
}

/** Who a message in the conversation comes from. */
const owner = ({ sender }: Ask) => ({ from: "owner", via: sender ? "client" : "terminal" }) as const;

/**
 * Only this machine reaches this route, and only its owner can open the local
 * channel, so the device is added without a code or a question; it then
 * connects over loopback like any paired device.
 */
const addLocalDevice: Route = async ({ status, link, loadSelf, devices }, { body: read, reply }) => {
  const body = await read();
  const publicKey = typeof body.publicKey === "string" ? Buffer.from(body.publicKey, "base64url") : undefined;
  if (publicKey?.length !== 32 || publicKey.toString("base64url") !== body.publicKey)
    throw new RequestInputError("publicKey 须为 32 字节 X25519 公钥的 base64url");
  const name = givenName(body.name);
  // A device this Queen cannot hold to what it is must not become one that may do anything.
  if (body.kind !== undefined && body.kind !== "server")
    throw new RequestInputError("不认识这种设备，请升级 Queen");
  const port = link.port;
  if (port === undefined) return reply(503, { error: "Queen 没能在本机监听设备连接" });
  // The key first, so a keychain that refuses leaves no device behind.
  const self = await loadSelf();
  const device = await devices.add(publicKey, name, body.kind);
  link.emit("presence");
  await writePrivate(
    localJoinFile(status.home),
    Buffer.from(JSON.stringify({ publicKey: self.publicKey, port }))
  );
  console.error(`[link] 本机桌面端已接入：${device.name}（${device.id}）`);
  reply(200, {
    device: { id: device.id, name: device.name },
    agent: { publicKey: self.publicKey, fingerprint: self.fingerprint },
    port,
    version: status.version
  });
};

const renameDevice: Route = async ({ devices, link, jobs }, { id, body, reply }) => {
  const { name } = await body();
  // An empty name gives it back its own.
  const device = await devices.rename(id, name === "" ? undefined : givenName(name));
  if (!device) return reply(404, { error: "没有这台设备" });
  link.emit("presence");
  await jobs.renamed(id, device.name);
  reply(200, { device: { id, name: device.name } });
};

const removeDevice: Route = async ({ devices, link }, { id, reply }) => {
  if (!(await devices.remove(id))) return reply(404, { error: "没有这台设备" });
  link.emit("presence");
  // A device removing itself hears the answer before its link closes.
  reply(200, { removed: id });
  // Its links close once the answer is on its way, even if the asker has already gone.
  setImmediate(() => link.disconnect(id));
};

/** Where the asking computer is reached, so the owner's others can link to it themselves. */
const reachComputer: Route = async ({ devices, link }, { sender, body, reply }) => {
  if (!sender) return reply(404, { error: "没有这个接口" });
  const { port } = await body();
  if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535)
    throw new RequestInputError("port 须为 1 到 65535 的整数");
  // The address is the one its link comes from; a computer beside this one has none of its own.
  const host = isLoopback(sender.host) ? null : sender.host;
  if (await devices.reachedAt(sender.device.id, { host, port })) link.emit("presence");
  reply(200, {});
};

const previewFile: Route = async ({ status }, { query, response, reply }) => {
  const input = await queenAttachment(status.home, query.get("path") ?? "");
  const { file, bytes } = input;
  if (query.get("raw") !== "1" || !["audio", "video", "image", "archive"].includes(file.kind))
    return reply(200, { file, ...(await attachmentPreview(input, query)) });
  response.writeHead(200, {
    "content-type": file.mimeType,
    ...(file.kind === "archive" ? { "content-disposition": "attachment" } : {}),
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "content-length": bytes.length
  });
  response.end(bytes);
};

const sendMessage: Route = async ({ status, brain }, ask) => {
  const body = await ask.body();
  const files = await attachedFiles(status.home, body.files);
  const text = parseMessageText(body.text, { withFiles: files.length > 0 });
  if (body.choice !== undefined && (!ask.sender || files.length))
    throw new RequestInputError("选择记录须由配对客户端随文字消息提交");
  const choice = body.choice === undefined ? undefined : parseChoice(body.choice);
  ask.reply(200, brain.send(text, { ...owner(ask), choice }, files));
};

const answerProposal: Route = async ({ proposals, brain }, { id, body: read, reply }) => {
  const body = await read();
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
  reply(200, { approved: answer.approved, message });
};

/** Every route but the settings and the brain's computer tools, which answer in their own modules. */
const ROUTES: [string, string | RegExp, Route][] = [
  ["GET", "/status", ({ status }, { reply }) => reply(200, status)],
  [
    "POST",
    "/pairing",
    async ({ loadSelf, link, pairing }, { reply }) => {
      const [self, host] = await Promise.all([loadSelf(), tailscaleName()]);
      await link.setAddresses("name" in host ? host.addresses : []);
      const offer = pairing.issue(self, host, link.port);
      reply(200, { ...offer, qrSvg: svgQr(offer.code) });
    }
  ],
  [
    "POST",
    "/pairing/answer",
    async ({ link }, { body: read, reply }) => {
      const body = await read();
      if (typeof body.id !== "string" || typeof body.allow !== "boolean")
        throw new RequestInputError("须给出请求的 id 和 allow（true 或 false）");
      reply(200, { answered: await link.answer(body.id, body.allow) });
    }
  ],
  [
    "GET",
    "/link",
    ({ link }, { reply }) => reply(200, { port: link.port ?? null, addresses: link.addresses })
  ],
  [
    "GET",
    "/devices",
    ({ deviceViews, link }, { reply }) => reply(200, { devices: deviceViews(), request: link.request })
  ],
  ["POST", "/devices", addLocalDevice],
  ["PUT", DEVICE_NAME, renameDevice],
  ["DELETE", DEVICE, removeDevice],
  ["GET", DEVICE_RESOURCES, ({ nodes }, ask) => replyFromLink(ask, () => nodes.resources(ask.id))],
  [
    "GET",
    DIRECTORY,
    ({ devices, link }, { sender, response, reply }) =>
      sender
        ? streamDirectory(sender.device, sender.host, devices, link, response)
        : reply(404, { error: "没有这个接口" })
  ],
  ["PUT", REACH, reachComputer],
  ["GET", "/nodes", async ({ nodes }, { reply }) => reply(200, { nodes: await nodes.list() })],
  ["GET", "/jobs", ({ jobs }, { reply }) => reply(200, { jobs: jobs.list() })],
  ["POST", "/jobs", async ({ jobs }, { body, reply }) => reply(200, await jobs.dispatch(await body()))],
  ["GET", /^\/jobs\/([^/?]+)$/, async ({ jobs }, { id, reply }) => reply(200, await jobs.read(id))],
  [
    "GET",
    /^\/jobs\/([^/?]+)\/reply$/,
    ({ jobs }, ask) => replyFromLink(ask, async () => ({ reply: await jobs.reply(ask.id) }))
  ],
  [
    "POST",
    /^\/jobs\/([^/?]+)\/message$/,
    async ({ jobs }, { id, body, reply }) => reply(200, await jobs.message(id, await body()))
  ],
  [
    "POST",
    /^\/jobs\/([^/?]+)\/answer$/,
    async ({ jobs }, { id, body, reply }) => reply(200, await jobs.answer(id, await body()))
  ],
  ["POST", /^\/jobs\/([^/?]+)\/stop$/, async ({ jobs }, { id, reply }) => reply(200, await jobs.stop(id))],
  ["GET", "/update", ({ updater }, { reply }) => reply(200, updater.status())],
  ["POST", "/update/check", async ({ updater }, { reply }) => reply(200, await updater.check())],
  ["POST", "/update/install", async ({ updater }, { reply }) => reply(200, await updater.install())],
  [
    "PUT",
    "/update",
    async ({ updater }, { body, reply }) => {
      const { auto } = await body();
      if (typeof auto !== "boolean") throw new RequestInputError("auto 须为 true 或 false");
      reply(200, await updater.setAuto(auto));
    }
  ],
  ["GET", "/brain", ({ brain }, { reply }) => reply(200, brain.status())],
  ["GET", "/brain/history", ({ brain }, { reply }) => reply(200, { events: brain.history() })],
  ["GET", "/brain/events", (at, { response }) => streamEvents(at, response)],
  [
    "POST",
    "/brain/local-reference",
    async ({ status, loadSelf }, { sender, body: read, reply }) => {
      if (sender) return reply(404, { error: "没有这个接口" });
      const body = await read();
      if (body.publicKey !== (await loadSelf()).publicKey)
        throw new RequestInputError("Queen 已切换，请重新选择文件");
      reply(200, await keepReference(status.home, body.path));
    }
  ],
  [
    "GET",
    /^\/brain\/paths\?/,
    async ({ status }, { query, reply }) =>
      reply(200, { files: await queenPaths(status.home, query.get("q") ?? "") })
  ],
  ["GET", /^\/brain\/preview\?/, previewFile],
  [
    "GET",
    /^\/brain\/tool-image\?/,
    ({ brain }, { query, reply, response }) => {
      const image = brain.toolImage(parseToolImageQuery(query));
      if (!image) return reply(404, { error: "未找到这次工具调用的图片" });
      sendToolImage(response, image);
    }
  ],
  [
    "POST",
    /^\/brain\/files\?/,
    async ({ status }, { query, request, reply }) =>
      reply(200, await saveUpload(brainPaths(status.home).work, query, request))
  ],
  ["POST", "/brain/messages", sendMessage],
  [
    "POST",
    "/brain/retry",
    async ({ brain }, ask) => {
      const { id } = await ask.body();
      if (typeof id !== "string") throw new RequestInputError("须给出要重试的一轮的 id");
      ask.reply(200, brain.retry(id, owner(ask)));
    }
  ],
  ["POST", "/brain/stop", async ({ brain }, { reply }) => reply(200, await brain.stop())],
  ["GET", "/proposals", ({ proposals }, { reply }) => reply(200, { proposals: proposals.list() })],
  [
    "POST",
    "/proposals",
    async ({ proposals }, { body, reply }) => reply(200, await proposals.propose(await body()))
  ],
  ["POST", PROPOSAL_ANSWER, answerProposal]
];

async function handle(at: ServiceParts, request: IncomingMessage, response: ServerResponse) {
  const sender = at.link.senderOf(request.socket);
  const path = request.url ?? "";
  const reply = (status: number, body: unknown) => json(response, status, body);
  const body = () => readBody(request);
  if (sender && !deviceMay(sender.device, request)) return reply(404, { error: "没有这个接口" });
  if (!sender && (await handleComputer(at.computer, request, response, body, reply))) return;
  // Nothing is awaited on the way to the other routes: a stream may have ended its request already.
  const settled = settingsAnswer(at.settings, {
    method: request.method ?? "",
    path,
    body,
    fromDevice: sender !== undefined
  });
  if (settled) {
    const answer = await settled;
    return reply(answer.status, answer.body);
  }
  for (const [method, pattern, run] of ROUTES) {
    if (request.method !== method) continue;
    const match = typeof pattern === "string" ? path === pattern && [] : pattern.exec(path);
    if (!match) continue;
    const query = new URL(path, "http://agent").searchParams;
    return run(at, { request, response, sender, id: match[1] ?? "", query, body, reply });
  }
  reply(404, { error: "没有这个接口" });
}

/** Answers this machine's requests and those of paired devices, within DEVICE_ROUTES. */
export function serviceHandler(at: ServiceParts) {
  return (request: IncomingMessage, response: ServerResponse) => {
    handle(at, request, response).catch((error: unknown) => {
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
}
