import { randomBytes, randomUUID, type KeyObject } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname as systemHostname } from "node:os";
import { dirname, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AgentClient, LOOPBACK, pairDevice, type AgentAddress, type DeviceSelf } from "./client.js";
import { Computers, computerPort, type ComputerState } from "./computers.js";
import { directories, parseEntries, type Directory } from "./directory.js";
import {
  AGENT_BEFORE_SERVERS,
  checkDeviceName,
  deviceName,
  LINK_VERSION,
  LinkError,
  LinkRefusedError,
  type DeviceKind
} from "./link.js";
import {
  agentHome as defaultAgentHome,
  AgentNotRunningError,
  controlAddress,
  controlExchange,
  localJoinFile
} from "./local.js";
import type { NodeServer } from "./node-server.js";
import { keyFingerprint, privateKeyFromRaw, rawPublicKey } from "./noise.js";
import { parsePairingCode } from "./pairing-code.js";

const MAX_CODE = 4096;
/** How long the Agent on this machine has to say it runs, before the pairing dialog opens. */
const LOCAL_STATUS_MS = 1000;
/** Adding this device may first wait for the owner to let the Agent read its key from the keychain. */
const LOCAL_JOIN_MS = 60_000;

/** How long unpairing waits for the Agent to hear it before the rest is left to the background. */
const LEAVE_MS = 3000;
/** How soon an Agent that has not heard it is tried again; each failure doubles the wait. */
const LEAVE_RETRY_MS = 1000;
const MAX_LEAVE_RETRY_MS = 60_000;
/** How soon the directory is asked for again when Queen stopped telling it and the link still stands. */
const DIRECTORY_RETRY_MS = 5000;

const UNUSABLE = "personal_agent_record_unusable";
/** A record or key that cannot be used again; `reset` sets it aside so the device can pair afresh. */
const unusable = (message: string) =>
  Object.assign(new Error(`${message}，请重置这台设备的配对后重新配对`), { code: UNUSABLE });
/** Whether the pairing kept here can only be made anew, which `reset` prepares. */
export const isUnusable = (error: unknown) => (error as { code?: unknown }).code === UNUSABLE;

/** A channel or file this user may not open, as another user's Agent has. */
const denied = (error: unknown) => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

/** An Agent this device paired with, as the record keeps it. */
export interface PairedAgent {
  publicKey: string;
  fingerprint: string;
  /** Null for an Agent on this machine. */
  host: string | null;
  port: number;
  pairedAt: string;
}

interface PairingRecord {
  version: 1;
  device?: { publicKey: string; fingerprint: string; ciphertext: string };
  agent?: PairedAgent;
  /** Agents still to be told that this device left. */
  leaving?: PairedAgent[];
  /** What the Agent with this public key last said of the owner's computers: this one's name, and the others. */
  directory?: { agent: string; name?: unknown; computers: unknown };
}

/** How the device's key is kept in the record. */
export interface DeviceKeySeal {
  seal(secret: string): Promise<string>;
  /** Undefined when it can never be read again; it fails when it cannot be read now. */
  open(sealed: string): Promise<string | undefined>;
}

export interface PairedDeviceOptions {
  /** The pairing record's file. */
  file: string;
  key: DeviceKeySeal;
  hostname?: () => string;
  /** The Formicand version, which Queen hears with this device's name. */
  version?: string;
  /** Set by a Formicand without a client, which can then only be worked in. */
  kind?: DeviceKind;
  /** Answers what the Agent and the owner's other computers ask this one; without it the device takes no requests. */
  node?: NodeServer;
  /** Where the owner's other computers reach this one; by default the usual port on the tailnet addresses. */
  listen?: { port: number; addresses?: () => string[] };
  /** The data home of the personal Agent on this machine; by default where it keeps it for this user. */
  agentHome?: string;
}

export interface PairingPending {
  expiresAt: string;
  /** The Agent's fingerprint, to compare with the one its owner sees. */
  fingerprint: string;
  host: string | null;
}

/** The owner's computers from where this one stands. */
export interface KnownComputers {
  /** False until the pairing record was read, when there is nothing to go by yet. */
  known: boolean;
  /** This computer's own id in the directory. */
  id: string | null;
  name: string;
  /** The others; none without a Queen, or with one from before directories. */
  others: ComputerState[];
}

export type PairedDevice = ReturnType<typeof createPairedDevice>;

function validRecord(record: unknown): record is PairingRecord {
  const text = (item: unknown) => typeof item === "string" && item.length > 0 && item.length <= 512;
  const value = record as Partial<Record<keyof PairingRecord, unknown>> | null;
  if (value?.version !== 1) return false;
  const device = value.device as Partial<Record<string, unknown>> | undefined;
  if (
    device !== undefined &&
    !(text(device.publicKey) && text(device.fingerprint) && text(device.ciphertext))
  )
    return false;
  const { agent, leaving = [] } = value;
  const validAgent = (item: unknown) => {
    const agent = item as Partial<Record<keyof PairedAgent, unknown>> | null;
    return (
      device !== undefined &&
      agent !== null &&
      text(agent.publicKey) &&
      text(agent.fingerprint) &&
      (agent.host === null || text(agent.host)) &&
      Number.isInteger(agent.port) &&
      Number(agent.port) > 0 &&
      Number(agent.port) < 65536 &&
      text(agent.pairedAt)
    );
  };
  return (agent === undefined || validAgent(agent)) && Array.isArray(leaving) && leaving.every(validAgent);
}

/** A pairing record in which these are the Agents still to be told that this device left. */
const withLeaving = (
  { leaving: _leaving, ...record }: PairingRecord,
  leaving: PairedAgent[]
): PairingRecord => (leaving.length ? { ...record, leaving } : record);
type KeptDirectory = Pick<Directory, "name" | "computers">;
/** What a record keeps of this Agent's directory; what another version wrote and this one cannot read is asked for again. */
function keptDirectory({ directory }: PairingRecord, { publicKey }: PairedAgent): KeptDirectory {
  if (directory?.agent !== publicKey) return { computers: [] };
  try {
    const { name, computers } = directory;
    return {
      ...(name === undefined ? {} : { name: checkDeviceName(name) }),
      computers: parseEntries(computers)
    };
  } catch (error) {
    if (!(error instanceof LinkError)) throw error;
    console.warn("保存的通讯录读不出来，等 Queen 重新发来", error.message);
    return { computers: [] };
  }
}
const without = (agents: PairedAgent[] = [], { publicKey }: PairedAgent) =>
  agents.filter((agent) => agent.publicKey !== publicKey);

/**
 * This device's side of a personal Agent: its key, the Agent it paired with,
 * the link to it, and the owner's other computers by the Agent's directory.
 * The desktop and the server edition each say where the record is and how the
 * key is kept.
 */
export function createPairedDevice({
  file,
  key,
  hostname = systemHostname,
  version,
  kind,
  node,
  listen,
  agentHome
}: PairedDeviceOptions) {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(action: () => Promise<T> | T): Promise<T> => {
    // eslint-disable-next-line no-restricted-syntax -- queue holds the previous operation whose rejection was already returned to its own caller; the queue only orders access
    const next = queue.catch(() => {}).then(action);
    queue = next;
    return next;
  };
  let deviceKey: { privateKey: KeyObject; fingerprint: string } | undefined;
  let client: AgentClient | undefined;
  const peer = new WeakMap<AgentClient, PairedAgent>();
  let pairing: AbortController | undefined;
  /** Why the Agent last ended the link itself, as when it removed this device. */
  let closedReason: string | undefined;
  /** The Agents being told that this device left, by public key. */
  const goodbyes = new Map<string, { first: Promise<boolean>; stop: () => void; over: Promise<void> }>();
  let closed = false;
  /** Whether the record was read, so that `computers` says what it holds. */
  let known = false;
  /** The latest round of telling Queen the port, and of following her directory; one before it ends. */
  let telling: symbol | undefined;
  let following: symbol | undefined;
  const computers = new Computers({
    self: () => introduction(),
    ...(node ? { serve: node.serveWindow } : {}),
    ...(listen ?? { port: computerPort(process.env) })
  });
  computers.on("port", (port) => {
    if (client?.connected) void tellPort(client, port);
  });

  async function read(): Promise<PairingRecord> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1 };
      throw new Error("Queen 的配对记录无法读取", { cause: error });
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw unusable("Queen 的配对记录已损坏");
    }
    if (!validRecord(value)) throw unusable("Queen 的配对记录格式无效");
    return value;
  }

  async function write(value: PairingRecord) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp-${randomUUID()}`;
    try {
      await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** This device's key, made on first use. Runs inside `serial`. */
  async function ensureDevice() {
    if (deviceKey) return deviceKey;
    const record = await read();
    if (record.device) {
      const kept = await key.open(record.device.ciphertext);
      if (kept === undefined) throw unusable("这台设备的密钥已无法解密");
      const privateKey = privateKeyFromRaw(Buffer.from(kept, "base64url"));
      if (keyFingerprint(rawPublicKey(privateKey)) !== record.device.fingerprint)
        throw unusable("这台设备的密钥和配对记录不符");
      deviceKey = { privateKey, fingerprint: record.device.fingerprint };
      return deviceKey;
    }
    const raw = randomBytes(32);
    const privateKey = privateKeyFromRaw(raw);
    const publicKey = rawPublicKey(privateKey);
    record.device = {
      publicKey: publicKey.toString("base64url"),
      fingerprint: keyFingerprint(publicKey),
      ciphertext: await key.seal(raw.toString("base64url"))
    };
    await write(record);
    deviceKey = { privateKey, fingerprint: record.device.fingerprint };
    return deviceKey;
  }

  const localHome = () => agentHome ?? defaultAgentHome(process.env);

  /** Set the record aside and start without one; the answer puts it back. */
  async function setAside(): Promise<() => Promise<void>> {
    pairing?.abort();
    await holdGoodbyes();
    const drop = () => {
      client?.close();
      client = undefined;
      closedReason = undefined;
      deviceKey = undefined;
      computers.clear();
    };
    const aside = `${file}.reset-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    const kept = await serial(async () => {
      drop();
      try {
        await rename(file, aside);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return false;
      }
    });
    return () =>
      serial(async () => {
        drop();
        if (kept) await rename(aside, file);
      });
  }

  /** What the Agent on this machine says about itself, or undefined when it cannot add this device. */
  async function localAgent(): Promise<{ version: string | null; servers: boolean } | undefined> {
    const status = (await localRequest("/status", AbortSignal.timeout(LOCAL_STATUS_MS))) as
      { app?: unknown; features?: unknown; version?: unknown } | undefined;
    // An older Agent has no way to add this device; the dialog asks for a code instead.
    if (
      status?.app !== "formicand-agent" ||
      !Array.isArray(status.features) ||
      !status.features.includes("local-join")
    )
      return undefined;
    return {
      version: typeof status.version === "string" ? status.version : null,
      servers: status.features.includes("servers")
    };
  }

  /**
   * One request to the Agent on this machine through its local channel;
   * undefined when no Agent answers there.
   */
  async function localRequest(
    path: string,
    signal: AbortSignal,
    method: "GET" | "POST" = "GET",
    body?: Record<string, unknown>
  ): Promise<unknown> {
    // What is sent is no secret, and `matchesLocalJoin` tells whose Agent answered.
    const { path: channel } = controlAddress(localHome());
    let answer: { status: number; text: string };
    try {
      answer = await controlExchange({ path: channel }, path, method, body, signal);
    } catch (error) {
      // Not running, or a channel this user may not open (another user's Agent).
      if (error instanceof AgentNotRunningError || denied(error)) return undefined;
      if ((signal.reason as Error | undefined)?.name === "TimeoutError")
        throw new Error("本机的 Queen 没有回应", { cause: error });
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(answer.text);
    } catch {
      throw new Error(`本机的 Queen 返回了无法识别的内容（${String(answer.status)}）`);
    }
    const said = (value as { error?: unknown } | null)?.error;
    if (answer.status !== 200)
      throw new Error(typeof said === "string" ? said : `本机的 Queen 返回 ${String(answer.status)}`);
    return value;
  }

  /**
   * The Agent writes its key and port into its own data home as it adds this
   * device. Another user can create the named pipe first on Windows, but cannot
   * write there, so an answer that differs is not this user's Agent.
   */
  async function matchesLocalJoin(publicKey: unknown, port: unknown) {
    let written: { publicKey?: unknown; port?: unknown } | null | undefined;
    try {
      written = JSON.parse(await readFile(localJoinFile(localHome()), "utf8")) as typeof written;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    return written?.publicKey === publicKey && written?.port === port;
  }

  async function canReference(agent: PairedAgent) {
    if (agent.host !== null) return false;
    try {
      return await matchesLocalJoin(agent.publicKey, agent.port);
    } catch (error) {
      if (!denied(error)) throw error;
      return false;
    }
  }

  /** How this device introduces itself, to its Agent and to the owner's other computers. */
  const introduction = (): Omit<DeviceSelf, "serve"> => ({
    name: deviceName(hostname()),
    ...(version === undefined ? {} : { version }),
    ...(kind === undefined ? {} : { kind })
  });
  /** Its Agent may ask it things as well. */
  const self = (): DeviceSelf => ({ ...introduction(), ...(node ? { serve: node.serve } : {}) });

  const addressOf = (agent: PairedAgent): AgentAddress => ({
    host: agent.host ?? LOOPBACK,
    port: agent.port,
    agentKey: Buffer.from(agent.publicKey, "base64url")
  });

  /** Ask an Agent to remove this device; whether it is gone there. Fails when the Agent cannot be reached. */
  async function removedBy(
    agent: PairedAgent,
    { privateKey, fingerprint }: { privateKey: KeyObject; fingerprint: string },
    signal: AbortSignal
  ) {
    // It only takes its leave, so it answers nothing the Agent may ask.
    const leaving = new AgentClient(addressOf(agent), privateKey, {
      name: deviceName(hostname()),
      ...(kind === undefined ? {} : { kind })
    });
    let stop!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason as Error);
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      signal.throwIfAborted();
      await Promise.race([leaving.connect(), stopped]);
      // Once asked, its answer is waited for: a pairing made after this must not be undone by it.
      const response = await leaving.exchange({
        method: "DELETE",
        path: `/devices/${encodeURIComponent(fingerprint)}`,
        signal: AbortSignal.timeout(LEAVE_MS)
      });
      response.body.resume();
      return response.status < 300 || response.status === 404;
    } catch (error) {
      // An Agent that speaks the same version turns away only a device it does not know.
      if (error instanceof LinkRefusedError && error.version === LINK_VERSION) return true;
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
      leaving.close();
    }
  }

  /**
   * Tell an Agent that this device left, again and again until it has heard and
   * that is written down. `tried` hears how each try went. Only a record or key
   * that can no longer be used ends it, as this device cannot prove itself then.
   */
  async function tell(agent: PairedAgent, signal: AbortSignal, tried: (heard: boolean) => void) {
    for (let wait = LEAVE_RETRY_MS; !signal.aborted; wait = Math.min(wait * 2, MAX_LEAVE_RETRY_MS)) {
      try {
        const key = await serial(ensureDevice);
        // eslint-disable-next-line no-restricted-syntax -- an Agent that is off now is asked again below, until it answers
        if (await removedBy(agent, key, signal).catch(() => false)) {
          await serial(async () => {
            const record = await read();
            await write(withLeaving(record, without(record.leaving, agent)));
          });
          tried(true);
          return;
        }
      } catch (error) {
        if (isUnusable(error)) throw error;
        // The key store may still be locked, or the disk full.
        console.warn("还没能告诉 Queen 这台设备已取消配对，稍后再试", (error as Error).message);
      }
      tried(false);
      // eslint-disable-next-line no-restricted-syntax -- the wait only fails when it is cut short, which ends the loop
      await delay(wait, undefined, { signal, ref: false }).catch(() => {});
    }
  }

  /** Have an Agent told in the background; settles with whether it heard at the first try. */
  function sayGoodbye(agent: PairedAgent): Promise<boolean> {
    const under = goodbyes.get(agent.publicKey);
    if (under) return under.first;
    const controller = new AbortController();
    let tried!: (heard: boolean) => void;
    const first = new Promise<boolean>((resolve) => {
      tried = resolve;
    });
    const over = tell(agent, controller.signal, tried)
      .catch((error: unknown) => console.warn("没法告诉 Queen 这台设备已取消配对", (error as Error).message))
      .finally(() => {
        tried(false);
        goodbyes.delete(agent.publicKey);
      });
    goodbyes.set(agent.publicKey, { first, stop: () => controller.abort(), over });
    return first;
  }

  /** Until this device has paired: it may be with an Agent it was leaving, which must not hear that now. */
  async function holdGoodbyes() {
    const held = [...goodbyes.values()];
    for (const goodbye of held) goodbye.stop();
    await Promise.all(held.map(({ over }) => over));
  }

  /** Tell every Agent that has not heard yet, as after a start or a pairing. */
  async function sayGoodbyes() {
    try {
      const { agent, leaving = [] } = await serial(read);
      // A pairing under way may be with one of them; this is called again when it is over.
      if (closed || pairing) return;
      // An older version may have paired with one of them again.
      for (const left of agent ? without(leaving, agent) : leaving) void sayGoodbye(left);
    } catch (error) {
      console.warn("没能读取要告诉的 Queen", (error as Error).message);
    }
  }

  /** Keep a newly paired Agent, unless forgetting or resetting came in meanwhile. */
  async function keep(
    next: AgentClient,
    agent: PairedAgent,
    privateKey: KeyObject,
    controller: AbortController
  ) {
    try {
      await serial(async () => {
        // Forgetting or resetting while the owner answered wins over the answer.
        controller.signal.throwIfAborted();
        const { agent: before, directory: _before, ...record } = await read();
        // The one paired with until now has this device on its list as well.
        const left = without([...(record.leaving ?? []), ...(before ? [before] : [])], agent);
        await write(withLeaving({ ...record, agent }, left));
      });
    } catch (error) {
      next.close();
      throw error;
    }
    if (closed) next.close();
    else {
      client?.close();
      attach(next, agent, { computers: [] }, privateKey);
    }
    return { fingerprint: agent.fingerprint, version: next.version ?? null };
  }

  function attach(next: AgentClient, agent: PairedAgent, before: KeptDirectory, privateKey: KeyObject) {
    peer.set(next, agent);
    client = next;
    closedReason = undefined;
    known = true;
    const mine = () => client === next;
    next.on("closed", (reason: string) => {
      if (mine()) closedReason = reason;
    });
    next.on("linked", () => void followDirectory(next, agent, privateKey));
    next.on("dropped", () => {
      if (mine()) computers.seen([]);
    });
    next.on("failed", (error) => {
      // An Agent that speaks the same version turns away only a device it does not know: one that
      // was removed, which then has no business with the owner's other computers either.
      if (mine() && error instanceof LinkRefusedError && error.version === LINK_VERSION) {
        computers.clear();
        void keepDirectory(next, agent, { computers: [] });
      }
    });
    computers.adopt({ ...before, online: [] }, privateKey);
    if (next.connected) void followDirectory(next, agent, privateKey);
    // The Agent can only reach this computer while the link is up.
    next.keepConnected();
  }

  /** Tell Queen where the others reach this computer, until she has it: they hear it from her. */
  async function tellPort(to: AgentClient, port: number) {
    const turn = (telling = Symbol("telling"));
    const mine = () => telling === turn && client === to && to.connected && computers.port === port;
    while (mine()) {
      try {
        const response = await to.exchange({
          method: "PUT",
          path: "/computers/self",
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ port }))
        });
        response.body.resume();
        // One from before directories never will.
        if (response.status === 200 || response.status === 404) return;
        console.warn(`Queen 没有记下这台电脑的端口：${String(response.status)}`);
      } catch (error) {
        // A link that dropped is told again once it is back.
        if (mine()) console.warn("没能告诉 Queen 这台电脑的端口", (error as Error).message);
      }
      await delay(DIRECTORY_RETRY_MS, undefined, { ref: false });
    }
  }

  /** Go by what Queen says of the owner's other computers, again whenever that changes, while this link to her is up. */
  async function followDirectory(from: AgentClient, agent: PairedAgent, privateKey: KeyObject) {
    // Another link may be made while this one's directory waits to be asked for again.
    const turn = (following = Symbol("following"));
    const mine = () => following === turn && client === from && from.connected;
    // The network that brought her back, as when Tailscale starts after this app, may have given this
    // computer an address the others are about to use.
    await computers.readdress();
    if (computers.port !== undefined) void tellPort(from, computers.port);
    while (mine()) {
      try {
        const response = await from.exchange({ path: "/computers" });
        if (response.status === 200)
          for await (const directory of directories(response.body)) {
            if (!mine()) return;
            computers.adopt(directory, privateKey);
            await keepDirectory(from, agent, directory);
          }
        else {
          response.body.resume();
          // One from before directories, through which no computer reaches another.
          if (response.status === 404) return;
          console.warn(`Queen 没有给出通讯录：${String(response.status)}`);
        }
      } catch (error) {
        if (mine()) console.warn("读 Queen 的通讯录时出错", (error as Error).message);
      }
      await delay(DIRECTORY_RETRY_MS, undefined, { ref: false });
    }
  }

  /** Write down what Queen said of the computers, for when she is away. */
  async function keepDirectory(
    from: AgentClient,
    { publicKey }: PairedAgent,
    { name, computers: named }: KeptDirectory
  ) {
    try {
      await serial(async () => {
        const record = await read();
        // Unpairing or another Agent came first.
        if (client !== from || record.agent?.publicKey !== publicKey) return;
        const { directory: before, ...rest } = record;
        const directory =
          named.length || name !== undefined
            ? { agent: publicKey, ...(name === undefined ? {} : { name }), computers: named }
            : undefined;
        if (JSON.stringify(before) !== JSON.stringify(directory))
          await write(directory ? { ...rest, directory } : rest);
      });
    } catch (error) {
      console.warn("没能保存 Queen 的通讯录", (error as Error).message);
    }
  }

  /** What another request or `close` left while this one waited for the key. */
  const held = () => ({ client, closed });

  /** The client for the paired Agent, or undefined when there is none. */
  async function current(): Promise<AgentClient | undefined> {
    if (client) return client;
    // In one go: the keychain can keep the key waiting for the owner, and unpairing meanwhile
    // must come either before the record is read or after the link is made, which it then ends.
    return serial(async () => {
      if (held().client || held().closed) return held().client;
      const record = await read();
      const { agent } = record;
      if (!agent) {
        known = true;
        computers.emit("change");
        return undefined;
      }
      const { privateKey } = await ensureDevice();
      if (!held().client && !held().closed)
        attach(
          new AgentClient(addressOf(agent), privateKey, self()),
          agent,
          keptDirectory(record, agent),
          privateKey
        );
      return held().client;
    });
  }

  return {
    /** Connect to the paired Agent, if any, and stay connected so it can reach this computer. */
    async start() {
      await sayGoodbyes();
      await current();
    },

    async status() {
      let record: PairingRecord;
      try {
        record = await serial(read);
      } catch (error) {
        if (!isUnusable(error)) throw error;
        return {
          device: null,
          agent: null,
          pairing: pairing !== undefined,
          problem: (error as Error).message
        };
      }
      return {
        device: record.device ? { fingerprint: record.device.fingerprint } : null,
        agent: record.agent
          ? {
              fingerprint: record.agent.fingerprint,
              host: record.agent.host,
              localReferences: await canReference(record.agent),
              port: record.agent.port,
              pairedAt: record.agent.pairedAt,
              version: client?.version ?? null,
              connected: client?.connected ?? false,
              closed: closedReason ?? null,
              failure: client?.failure ?? null
            }
          : null,
        pairing: pairing !== undefined
      };
    },

    async reference(input: { path?: unknown; fingerprint?: unknown } | undefined) {
      const reached = await current();
      const agent = reached && peer.get(reached);
      if (
        !agent ||
        agent.fingerprint !== input?.fingerprint ||
        typeof input.path !== "string" ||
        !isAbsolute(input.path) ||
        input.path.length > 4096 ||
        input.path.includes("\0") ||
        !(await canReference(agent)) ||
        client !== reached
      )
        throw new Error("当前 Queen 无法引用本机文件");
      const kept = (await localRequest("/brain/local-reference", AbortSignal.timeout(10000), "POST", {
        path: input.path,
        publicKey: agent.publicKey
      })) as { path?: unknown } | undefined;
      if (!kept || client !== reached || !/^references\/[a-f0-9-]{36}$/.test(String(kept.path)))
        throw new Error("Queen 已断开或已切换，请重新选择");
      return kept;
    },

    /** This device's fingerprint, for the owner to compare with what the Agent shows. */
    async identity() {
      const { fingerprint } = await serial(ensureDevice);
      return { fingerprint };
    },

    /**
     * Pair with the Agent a code names. `onPending` hears when the owner is
     * being asked, with the Agent's fingerprint to compare with the one its
     * owner sees.
     */
    async pair(text: unknown, onPending?: (pending: PairingPending) => void) {
      if (typeof text !== "string" || !text.trim() || text.length > MAX_CODE) throw new Error("请粘贴配对码");
      if (pairing) throw new Error("正在配对，请等这一次完成或先取消");
      const controller = new AbortController();
      pairing = controller;
      try {
        const code = parsePairingCode(text);
        const { privateKey } = await serial(ensureDevice);
        await holdGoodbyes();
        const next = await pairDevice({
          code,
          deviceKey: privateKey,
          self: self(),
          onPending: (expiresAt) =>
            onPending?.({ expiresAt, fingerprint: keyFingerprint(code.agentKey), host: code.host ?? null }),
          signal: controller.signal
        });
        const agent = {
          publicKey: code.agentKey.toString("base64url"),
          fingerprint: keyFingerprint(code.agentKey),
          host: code.host ?? null,
          port: code.port,
          pairedAt: new Date().toISOString()
        };
        return await keep(next, agent, privateKey, controller);
      } finally {
        if (pairing === controller) pairing = undefined;
        void sayGoodbyes();
      }
    },

    /** The personal Agent running on this machine for this user, if any. */
    async local() {
      const agent = await localAgent();
      return agent ? { running: true, version: agent.version } : { running: false };
    },

    /**
     * Pair with the Agent on this machine without a code: opening its local
     * channel already shows this is its owner, so it adds this device and
     * gives its key, and the device connects over loopback.
     */
    async pairLocal() {
      if (pairing) throw new Error("正在配对，请等这一次完成或先取消");
      const controller = new AbortController();
      pairing = controller;
      try {
        // One from before servers would add this device as a computer that may do anything.
        if (kind === "server" && (await localAgent())?.servers === false)
          throw new Error(AGENT_BEFORE_SERVERS);
        const { privateKey } = await serial(ensureDevice);
        const introduced = self();
        await holdGoodbyes();
        const answer = (await localRequest(
          "/devices",
          AbortSignal.any([controller.signal, AbortSignal.timeout(LOCAL_JOIN_MS)]),
          "POST",
          {
            publicKey: rawPublicKey(privateKey).toString("base64url"),
            name: introduced.name,
            ...(kind === undefined ? {} : { kind })
          }
        )) as { agent?: { publicKey?: unknown }; port?: unknown } | undefined;
        if (!answer) throw new Error("这台电脑上没有在运行的 Queen");
        const agentKey = Buffer.from(String(answer.agent?.publicKey), "base64url");
        if (
          agentKey.length !== 32 ||
          typeof answer.port !== "number" ||
          !Number.isInteger(answer.port) ||
          answer.port <= 0 ||
          answer.port > 65535
        )
          throw new Error("本机的 Queen 给出的连接信息无效");
        if (!(await matchesLocalJoin(answer.agent?.publicKey, answer.port)))
          throw new Error("本机通道上回应的不是这台电脑上你自己的 Queen");
        const next = new AgentClient({ host: LOOPBACK, port: answer.port, agentKey }, privateKey, introduced);
        const stop = () => next.close();
        controller.signal.addEventListener("abort", stop, { once: true });
        try {
          // The link proves the Agent holds that key before anything is kept.
          await next.connect();
        } catch (error) {
          next.close();
          controller.signal.throwIfAborted();
          throw new Error(`连不上本机的 Queen：${(error as Error).message}`, { cause: error });
        } finally {
          controller.signal.removeEventListener("abort", stop);
        }
        const agent = {
          publicKey: agentKey.toString("base64url"),
          fingerprint: keyFingerprint(agentKey),
          host: null,
          port: answer.port,
          pairedAt: new Date().toISOString()
        };
        return await keep(next, agent, privateKey, controller);
      } finally {
        if (pairing === controller) pairing = undefined;
        void sayGoodbyes();
      }
    },

    cancelPairing() {
      pairing?.abort();
    },

    /**
     * Forget the paired Agent, which is asked to remove this device as well.
     * `removed` is false when it has not heard yet, as when it is off; it is
     * told as soon as it can be reached, also after a restart.
     */
    async forget() {
      pairing?.abort();
      const left = await serial(async () => {
        const { agent, directory: _directory, ...record } = await read();
        if (agent) await write(withLeaving(record, [...without(record.leaving, agent), agent]));
        return agent;
      });
      client?.close();
      client = undefined;
      closedReason = undefined;
      // Also when the key could not be read, and with it who the others are.
      known = true;
      computers.clear();
      if (!left) return { removed: true };
      const removed = await Promise.race([sayGoodbye(left), delay(LEAVE_MS, false, { ref: false })]);
      return { removed };
    },

    /**
     * Start over when the record or the device key can no longer be used. The
     * record is kept beside the new one for recovery; the Agent still lists the
     * old device until its owner removes it.
     */
    async reset() {
      await setAside();
      // Whatever the record held, there is nobody now; a page may still show those it remembers.
      known = true;
      computers.emit("change");
    },

    /** `reset` before pairing anew; when that comes to nothing, the answer puts the old record back. */
    setAside,

    /** The client for the paired Agent and that Agent's fingerprint, or undefined when there is none. */
    async reached() {
      const reached = await current();
      const agent = reached && peer.get(reached);
      return (
        agent && { client: reached, fingerprint: agent.fingerprint, stillCurrent: () => client === reached }
      );
    },

    /** The owner's other computers and how each stands from here. */
    computers: (): KnownComputers => ({
      known,
      id: deviceKey?.fingerprint ?? null,
      name: computers.name ?? introduction().name,
      others: computers.list()
    }),
    /** Hear whenever `computers` may say something else; the answer stops that. */
    onComputers(listener: () => void) {
      computers.on("change", listener);
      return () => computers.off("change", listener);
    },
    /** One request to another of the owner's computers over the direct link to it. */
    askComputer: (id: string, request: Parameters<Computers["exchange"]>[1]) =>
      computers.exchange(id, request),

    close() {
      closed = true;
      pairing?.abort();
      computers.close();
      for (const goodbye of goodbyes.values()) goodbye.stop();
      client?.close();
      client = undefined;
      node?.close();
    }
  };
}
