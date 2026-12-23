import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Server as HttpServer } from "node:http";
import { BlockList, createServer, type Server, type Socket } from "node:net";
import {
  acceptLink,
  LINK_VERSION,
  type Arrival,
  type DeviceKind,
  type Hello,
  type Link,
  type Welcome
} from "../src/kit/link/link.js";
import { keyFingerprint } from "../src/kit/link/noise.js";
import type { Device, Devices } from "./devices.js";
import type { AgentIdentity } from "./identity.js";
import type { PairingCodes } from "./pairing.js";

/** The port paired devices connect to, on loopback and the machine's tailnet addresses. */
export const LINK_PORT = 47821;
/** How long the owner has to allow a device that brought a valid pairing code. */
export const APPROVAL_MS = 2 * 60_000;
/** Connections still in their handshake, overall and from one address, and links open, at most. */
const MAX_HANDSHAKES = 16;
const MAX_HANDSHAKES_PER_PEER = 4;
const MAX_LINKS = 32;
/** One device needs a single link, and has another for a moment while it reconnects or takes its leave. */
const MAX_LINKS_PER_DEVICE = 4;

/** The port from FORMICAND_AGENT_LINK_PORT, for tests and a machine where the usual one is taken. */
export function linkPort(env: NodeJS.ProcessEnv): number {
  const value = env.FORMICAND_AGENT_LINK_PORT;
  if (value === undefined || value === "") return LINK_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error(`FORMICAND_AGENT_LINK_PORT 须为 0 到 65535 的整数：${value}`);
  return port;
}

const PEERS = new BlockList();
PEERS.addSubnet("127.0.0.0", 8, "ipv4");
PEERS.addAddress("::1", "ipv6");
// Tailscale's address ranges.
PEERS.addSubnet("100.64.0.0", 10, "ipv4");
PEERS.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

/**
 * Whether a peer address is this machine or on the tailnet. The listeners are
 * bound only to such addresses already; this holds even if one is not.
 */
export function allowedPeer(address: string | undefined): boolean {
  if (!address) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1]) return PEERS.check(mapped[1], "ipv4");
  return PEERS.check(address, address.includes(":") ? "ipv6" : "ipv4");
}

/** A device waiting for the owner to allow it. */
export interface PairingRequest {
  id: string;
  name: string;
  fingerprint: string;
  expiresAt: string;
  /** What it asks to be let in as. */
  kind?: DeviceKind;
}

const kindOf = ({ kind }: { kind?: DeviceKind }) => (kind === undefined ? {} : { kind });

/** What is known of an open link: the device it belongs to and what that said in its hello. */
interface DeviceLink {
  device: string;
  hello: Hello;
}

function listenOn(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/**
 * Accepts paired devices. A device the Agent knows gets in at once; one with a
 * valid pairing code waits until the owner allows it on this machine; anyone
 * else is turned away. A link's requests go to `http`, which answers them as
 * coming from `deviceOf(request.socket)`.
 */
export class LinkServer extends EventEmitter<{ request: [PairingRequest | null]; presence: [] }> {
  private readonly servers = new Map<string, Server>();
  private boundPort: number | undefined;
  private handshakes = 0;
  private readonly peerHandshakes = new Map<string, number>();
  private addressing: Promise<void> = Promise.resolve();
  private readonly links = new Map<Link, DeviceLink>();
  private readonly socketDevices = new WeakMap<object, Device>();
  private waiting:
    | { request: PairingRequest; publicKey: Buffer; hello: Hello; link?: Link; timer: NodeJS.Timeout }
    | undefined;
  private closing = false;

  constructor(
    private readonly options: {
      identity: () => Promise<AgentIdentity>;
      devices: Devices;
      pairing: PairingCodes;
      version: string;
      http: HttpServer;
      port: number;
    }
  ) {
    super();
  }

  /** The port the listeners share, once the first is bound. */
  get port(): number | undefined {
    return this.boundPort;
  }

  /** The addresses it listens on now. */
  get addresses(): string[] {
    return [...this.servers.keys()];
  }

  /** Listen on loopback and these addresses; addresses no longer named are let go. Calls run one at a time. */
  setAddresses(addresses: string[]): Promise<void> {
    const run = this.addressing.then(() => this.bind(addresses));
    this.addressing = run;
    return run;
  }

  private async bind(addresses: string[]) {
    const wanted = new Set(["127.0.0.1", ...addresses]);
    for (const [host, server] of this.servers)
      if (!wanted.has(host)) {
        server.close();
        this.servers.delete(host);
      }
    for (const host of wanted) {
      if (this.servers.has(host)) continue;
      const server = createServer((socket) => this.arrive(socket));
      try {
        // The first listener picks the port (any free one for 0); the rest share it.
        await listenOn(server, host, this.boundPort ?? this.options.port);
      } catch (error) {
        console.error(
          `[link] 没能在 ${host} 上监听：${error instanceof Error ? error.message : String(error)}`
        );
        continue;
      }
      const address = server.address();
      if (typeof address === "object" && address) this.boundPort = address.port;
      this.servers.set(host, server);
    }
  }

  private arrive(socket: Socket) {
    socket.on("error", () => {
      // Errors end the socket; acceptLink and the link report what matters.
    });
    const peer = socket.remoteAddress;
    const fromPeer = this.peerHandshakes.get(peer ?? "") ?? 0;
    if (
      !peer ||
      !allowedPeer(peer) ||
      this.handshakes >= MAX_HANDSHAKES ||
      fromPeer >= MAX_HANDSHAKES_PER_PEER ||
      this.links.size >= MAX_LINKS
    ) {
      socket.destroy();
      return;
    }
    this.handshakes += 1;
    this.peerHandshakes.set(peer, fromPeer + 1);
    // The request this connection started, if any, so a device that leaves before it is answered withdraws it.
    let asked: string | undefined;
    void this.options
      .identity()
      .then((identity) =>
        acceptLink(socket, {
          staticKey: identity.privateKey,
          decide: async (arrival) => {
            const welcome = await this.decide(arrival);
            if (welcome.state === "pending") asked = this.waiting?.request.id;
            return welcome;
          }
        })
      )
      .then((accepted) => {
        if (accepted) this.admit(accepted.link, accepted.welcome, accepted.arrival.hello);
        else if (asked) void this.settle(asked, false);
      })
      .catch((error: unknown) => {
        socket.destroy();
        if (asked) void this.settle(asked, false);
        console.error("[link] 处理连接失败：", error);
      })
      .finally(() => {
        this.handshakes -= 1;
        const left = (this.peerHandshakes.get(peer) ?? 1) - 1;
        if (left > 0) this.peerHandshakes.set(peer, left);
        else this.peerHandshakes.delete(peer);
      });
  }

  private refuse(reason: string): Welcome {
    return { v: LINK_VERSION, state: "refused", reason };
  }

  private async decide({ remoteStatic, hello }: Arrival): Promise<Welcome> {
    if (hello.v !== LINK_VERSION)
      return this.refuse(
        `协议版本不一致（设备 ${String(hello.v)}，Queen ${String(LINK_VERSION)}），请把两边升级到最新版本`
      );
    const known = this.options.devices.byKey(remoteStatic);
    if (known) {
      await this.options.devices.seen(known.id);
      return { v: LINK_VERSION, state: "ready", version: this.options.version, ...kindOf(known) };
    }
    if (hello.token === undefined) return this.refuse("这台设备没有配对，或已被移除，请用新的配对码重新配对");
    if (this.waiting) return this.refuse("另一台设备正在等待确认，请稍后再试");
    if (!this.options.pairing.accept(hello.token))
      return this.refuse("配对码不对、已用过或已过期，请在 Queen 上生成新的配对码");
    const request: PairingRequest = {
      id: randomUUID(),
      name: hello.name,
      fingerprint: keyFingerprint(remoteStatic),
      expiresAt: new Date(Date.now() + APPROVAL_MS).toISOString(),
      ...kindOf(hello)
    };
    const timer = setTimeout(
      () => void this.settle(request.id, false, "等待确认超时，请重新配对"),
      APPROVAL_MS
    );
    this.waiting = { request, publicKey: Buffer.from(remoteStatic), hello, timer };
    this.emit("request", request);
    return {
      v: LINK_VERSION,
      state: "pending",
      expiresAt: request.expiresAt,
      version: this.options.version,
      ...kindOf(hello)
    };
  }

  private admit(link: Link, welcome: Welcome, hello: Hello) {
    const device = this.options.devices.byKey(link.remoteStatic);
    if (link.closed) {
      if (welcome.state === "pending" && this.waiting?.publicKey.equals(link.remoteStatic))
        void this.settle(this.waiting.request.id, false);
      return;
    }
    if (welcome.state === "ready" && device) {
      this.open(link, device, hello);
      return;
    }
    const waiting = this.waiting;
    if (!waiting?.publicKey.equals(link.remoteStatic)) {
      link.closeWith("配对请求已失效");
      return;
    }
    waiting.link = link;
    // Nothing is answered before the owner allows it.
    const refuse = (stream: { destroy(): void }) => stream.destroy();
    link.on("stream", refuse);
    link.once("close", () => {
      link.off("stream", refuse);
      // A device that leaves while waiting withdraws its request.
      if (this.waiting === waiting) void this.settle(waiting.request.id, false);
    });
  }

  private open(link: Link, device: Device, hello: Hello) {
    if (link.closed) return;
    if (this.closing) {
      link.close();
      return;
    }
    const others = [...this.links].filter(([, open]) => open.device === device.id).map(([open]) => open);
    // Oldest first; those that dropped off the network without a word are among them.
    for (const old of others.slice(0, Math.max(0, others.length + 1 - MAX_LINKS_PER_DEVICE))) old.close();
    this.links.set(link, { device: device.id, hello });
    link.on("stream", (stream) => {
      this.socketDevices.set(stream, device);
      this.options.http.emit("connection", stream);
    });
    link.once("close", () => {
      this.links.delete(link);
      if (this.closing) return;
      // The device was here until now, however long ago it connected.
      this.options.devices
        .seen(device.id)
        .catch((error: unknown) => console.error("[link] 没能记下设备的最后在线时间：", error))
        .finally(() => this.emit("presence"));
    });
    this.emit("presence");
  }

  /** The newest open link of a device and what it said about itself; undefined while it is offline. */
  linkOf(id: string): { link: Link; hello: Hello } | undefined {
    let newest: { link: Link; hello: Hello } | undefined;
    for (const [link, { device, hello }] of this.links) if (device === id) newest = { link, hello };
    return newest;
  }

  /** The device a request on a link came from; undefined for a local one. */
  deviceOf(socket: object): Device | undefined {
    return this.socketDevices.get(socket);
  }

  /** The request waiting for the owner, if any. */
  get request(): PairingRequest | null {
    return this.waiting ? { ...this.waiting.request } : null;
  }

  /** The owner's answer; false when that request is no longer waiting. */
  async answer(id: string, allow: boolean): Promise<boolean> {
    if (this.waiting?.request.id !== id) return false;
    await this.settle(id, allow, allow ? undefined : "Queen 拒绝了这次配对");
    return true;
  }

  private async settle(id: string, allow: boolean, reason?: string) {
    const waiting = this.waiting;
    if (waiting?.request.id !== id) return;
    this.waiting = undefined;
    clearTimeout(waiting.timer);
    this.emit("request", null);
    const link = waiting.link;
    if (!allow || !link || link.closed) {
      if (link && !link.closed) link.closeWith(reason ?? "配对没有完成");
      return;
    }
    const device = await this.options.devices.add(
      waiting.publicKey,
      waiting.request.name,
      waiting.request.kind
    );
    link.removeAllListeners("stream");
    this.open(link, device, waiting.hello);
    link.control({ type: "paired" });
  }

  /** Close every link of a removed device at once. */
  disconnect(id: string) {
    for (const [link, { device }] of this.links) if (device === id) link.closeWith("这台设备已被移除");
  }

  close() {
    this.closing = true;
    if (this.waiting) {
      clearTimeout(this.waiting.timer);
      this.waiting = undefined;
    }
    for (const link of this.links.keys()) link.close();
    for (const server of this.servers.values()) server.close();
    this.servers.clear();
  }
}
