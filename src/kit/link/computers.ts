import type { KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import { networkInterfaces } from "node:os";
import type { Duplex } from "node:stream";
import { AgentClient, type DeviceSelf } from "./client.js";
import type { Directory, DirectoryEntry } from "./directory.js";
import type { LinkResponse } from "./http.js";
import { LINK_VERSION, LinkError, type Arrival, type Welcome } from "./link.js";
import { isTailnet, LinkListener, OpenLinks, portFrom } from "./listener.js";

/**
 * The port the owner's other computers connect to, on loopback and this
 * machine's tailnet addresses. When it is taken, as by a second Formicand
 * here, any free one does: Queen's directory names the port of each.
 */
const COMPUTER_PORT = 47822;
export const computerPort = (env: NodeJS.ProcessEnv) =>
  portFrom(env, "FORMICAND_COMPUTER_PORT", COMPUTER_PORT);

/** How often the tailnet addresses are looked at again, as Tailscale may come up later. */
const ADDRESS_REFRESH_MS = 30_000;

/**
 * This machine's tailnet addresses. Carriers and clouds use Tailscale's IPv4
 * range as well, for networks of many machines; Tailscale's own address
 * stands alone.
 */
export const tailnetAddresses = (interfaces = networkInterfaces()) =>
  Object.values(interfaces)
    .flatMap((addresses) => addresses ?? [])
    .filter(
      ({ address, family, netmask }) =>
        isTailnet(address) && (family === "IPv6" || netmask === "255.255.255.255")
    )
    .map(({ address }) => address);

/** Another of the owner's computers, as this one can reach it. */
export interface ComputerState {
  id: string;
  name: string;
  /** Linked to this computer, or at least connected to Queen. */
  online: boolean;
  /** Linked to this computer, so the owner can work in it from here. */
  controllable: boolean;
  /** Why one that is online cannot be worked in: its Formicand is too old, or something in between blocks it. */
  problem?: "outdated" | "unreachable";
}

/** There is no link to that computer, so nothing was sent. */
export class ComputerAwayError extends LinkError {
  readonly code = "computer_offline";
}

/**
 * The owner's other computers, each linked to directly. Queen's directory
 * says who they are and where; it is kept here, so they find each other while
 * she is away. This computer dials every one that answers, and answers those
 * the directory names. A server is only worked in: it dials nobody, and
 * nobody lets it in.
 */
export class Computers extends EventEmitter<{ change: []; port: [number] }> {
  private entries: DirectoryEntry[] = [];
  /** What the owner calls this computer, once Queen has said. */
  name: string | undefined;
  private online = new Set<string>();
  private key: KeyObject | undefined;
  /** This computer's links to the others, by their id. */
  private readonly ways = new Map<string, AgentClient>();
  /** The others' links to this computer. */
  private readonly visitors = new OpenLinks<{ device: string }>();
  private listener: LinkListener | undefined;
  private refreshing: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly options: {
      /** How this computer introduces itself; it answers nothing on the links it made. */
      self: () => Omit<DeviceSelf, "serve">;
      /** Takes each stream another computer opens; without it none is let in. */
      serve?: (stream: Duplex) => void;
      port: number;
      addresses?: () => string[];
    }
  ) {
    super();
  }

  /** The port the others reach this computer at, while it answers them. */
  get port(): number | undefined {
    return this.listener?.port;
  }

  list(): ComputerState[] {
    if (this.server) return [];
    return this.entries.map(({ id, name, port }) => {
      const client = this.ways.get(id);
      if (client?.connected) return { id, name, online: true, controllable: true };
      const seen = { id, name, online: this.online.has(id), controllable: false };
      if (!seen.online) return seen;
      if (port === undefined) return { ...seen, problem: "outdated" };
      // Until the first dial has come to something there is nothing to say of it.
      return client?.failure === undefined ? { ...seen, online: false } : { ...seen, problem: "unreachable" };
    });
  }

  /** Go by this directory from now on: whoever it no longer names is cut off at once. */
  adopt({ name, computers, online }: Directory, key: KeyObject) {
    if (this.closed) return;
    this.name = name;
    this.entries = computers;
    this.key = key;
    this.visitors.drop((id) => !this.guests().some((guest) => guest.id === id), "这台设备已被移除");
    this.dial(key);
    this.listen();
    this.seen(online);
  }

  /** Which of them Queen has a link to now; none while she cannot be asked. */
  seen(online: string[]) {
    const back = online.filter((id) => !this.online.has(id));
    this.online = new Set(online);
    for (const id of back) this.ways.get(id)?.dialAfresh();
    this.emit("change");
  }

  /** Know nobody: this computer has no Queen, or she removed it. */
  clear() {
    this.name = undefined;
    this.entries = [];
    this.online.clear();
    this.key = undefined;
    for (const id of [...this.ways.keys()]) this.leave(id);
    this.visitors.drop(() => true, "这台电脑已取消配对");
    this.listen();
    this.emit("change");
  }

  /** One request to another computer, as its own window would make it. */
  exchange(id: string, request: Parameters<AgentClient["exchange"]>[0]): Promise<LinkResponse> {
    const client = this.ways.get(id);
    if (client?.connected) return client.exchange(request);
    client?.dialNow();
    return Promise.reject(new ComputerAwayError("这台电脑不在线"));
  }

  private get server(): boolean {
    return this.options.self().kind === "server";
  }

  /** Those that may work in this computer. */
  private guests(): DirectoryEntry[] {
    return this.entries.filter(({ kind }) => kind !== "server");
  }

  private leave(id: string) {
    const way = this.ways.get(id);
    this.ways.delete(id);
    way?.close();
  }

  private dial(key: KeyObject) {
    const wanted = new Map(this.server ? [] : this.entries.map((entry) => [entry.id, entry]));
    for (const id of [...this.ways.keys()]) if (!wanted.has(id)) this.leave(id);
    for (const [id, { host, port, publicKey }] of wanted) {
      if (host === undefined || port === undefined) continue;
      const known = this.ways.get(id);
      if (known) {
        if (!known.isAt(host, port)) known.dialAfresh(host, port);
        continue;
      }
      const agentKey = Buffer.from(publicKey, "base64url");
      const client = new AgentClient({ host, port, agentKey }, key, this.options.self());
      for (const event of ["linked", "dropped", "failed"] as const)
        client.on(event, () => {
          if (this.ways.get(id) === client) this.emit("change");
        });
      this.ways.set(id, client);
      client.keepConnected();
    }
  }

  /** Answer the others only while there is one that may come, so a single computer opens no port. */
  private listen() {
    const { serve, port } = this.options;
    const wanted = !this.closed && serve !== undefined && this.guests().length > 0;
    if (!wanted) {
      clearInterval(this.refreshing);
      this.listener?.close();
      this.listener = undefined;
      return;
    }
    if (this.listener) return;
    const listener = new LinkListener({
      key: () => (this.key ? Promise.resolve(this.key) : Promise.reject(new LinkError("这台电脑没有配对"))),
      port,
      anyPort: true,
      full: () => this.visitors.full,
      visit: () => ({
        decide: (arrival) => this.decide(arrival),
        admit: (link) => {
          const guest = this.closed ? undefined : this.guestOf(link.remoteStatic);
          // It may have been removed while its handshake ended.
          if (!guest) {
            link.closeWith("这台设备已被移除");
            return;
          }
          link.on("stream", serve);
          this.visitors.add(link, { device: guest.id }, () => undefined);
        }
      }),
      moved: () => {
        if (this.listener === listener && listener.port !== undefined) this.emit("port", listener.port);
      }
    });
    this.listener = listener;
    void this.readdress();
    this.refreshing = setInterval(() => void this.readdress(), ADDRESS_REFRESH_MS);
    this.refreshing.unref();
  }

  /** Look at this machine's tailnet addresses again, and listen on what they are now. */
  readdress(): Promise<void> {
    const { addresses = tailnetAddresses } = this.options;
    return this.listener?.setAddresses(addresses()) ?? Promise.resolve();
  }

  private guestOf(publicKey: Buffer): DirectoryEntry | undefined {
    const key = publicKey.toString("base64url");
    return this.guests().find((guest) => guest.publicKey === key);
  }

  private decide({ remoteStatic, hello }: Arrival): Welcome {
    const refuse = (reason: string): Welcome => ({ v: LINK_VERSION, state: "refused", reason });
    if (hello.v !== LINK_VERSION) return refuse("两台电脑的 Formicand 版本不一致，请都升级到最新版本");
    if (!this.guestOf(remoteStatic)) return refuse("那台电脑还没有从 Queen 听说这台电脑，或这台电脑已被移除");
    return { v: LINK_VERSION, state: "ready", version: this.options.self().version ?? "" };
  }

  close() {
    this.closed = true;
    for (const id of [...this.ways.keys()]) this.leave(id);
    this.visitors.close();
    this.listen();
  }
}
