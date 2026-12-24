import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Server as HttpServer } from "node:http";
import {
  LINK_VERSION,
  type Arrival,
  type DeviceKind,
  type Hello,
  type Link,
  type Welcome
} from "../src/kit/link/link.js";
import { isLoopback, LinkListener, OpenLinks, portFrom } from "../src/kit/link/listener.js";
import { keyFingerprint } from "../src/kit/link/noise.js";
import type { Device, Devices } from "./devices.js";
import type { AgentIdentity } from "./identity.js";
import type { PairingCodes } from "./pairing.js";

/** The port paired devices connect to, on loopback and the machine's tailnet addresses. */
export const LINK_PORT = 47821;
export const linkPort = (env: NodeJS.ProcessEnv) => portFrom(env, "FORMICAND_AGENT_LINK_PORT", LINK_PORT);
/** How long the owner has to allow a device that brought a valid pairing code. */
export const APPROVAL_MS = 2 * 60_000;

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

/** What is known of an open link: the device it belongs to, what that said in its hello and where it came from. */
interface DeviceLink {
  device: string;
  hello: Hello;
  host: string;
}

/**
 * Accepts paired devices. A device the Agent knows gets in at once; one with a
 * valid pairing code waits until the owner allows it on this machine; anyone
 * else is turned away. A link's requests go to `http`, which answers them as
 * coming from `deviceOf(request.socket)`.
 */
export class LinkServer extends EventEmitter<{ request: [PairingRequest | null]; presence: [] }> {
  private readonly listener: LinkListener;
  private readonly links = new OpenLinks<DeviceLink>();
  private readonly socketDevices = new WeakMap<object, { device: Device; host: string }>();
  private waiting:
    | {
        request: PairingRequest;
        publicKey: Buffer;
        hello: Hello;
        host: string;
        link?: Link;
        timer: NodeJS.Timeout;
      }
    | undefined;
  private closing = false;
  /** Where other computers find this machine, once it was on a tailnet. */
  host: string | undefined;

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
    // Every device that follows the directory or the events listens here.
    this.setMaxListeners(0);
    this.listener = new LinkListener({
      key: async () => (await options.identity()).privateKey,
      port: options.port,
      full: () => this.links.full,
      visit: (host) => {
        // The request this connection started, if any, so a device that leaves before it is answered withdraws it.
        let asked: string | undefined;
        return {
          decide: async (arrival) => {
            const welcome = await this.decide(arrival, host);
            if (welcome.state === "pending") asked = this.waiting?.request.id;
            return welcome;
          },
          admit: (link, welcome, hello) => this.admit(link, welcome, hello, host),
          lost: () => {
            if (asked) void this.settle(asked, false);
          }
        };
      },
      // The devices beside this machine are found at its address. Not being told it, as when Tailscale
      // does not answer once, does not mean that it has another.
      moved: () => {
        const [ipv4, ipv6] = [false, true].map((six) =>
          this.addresses.find((address) => !isLoopback(address) && address.includes(":") === six)
        );
        this.host = ipv4 ?? ipv6 ?? this.host;
        if (!this.closing) this.emit("presence");
      }
    });
  }

  /** The port the listeners share, once the first is bound. */
  get port(): number | undefined {
    return this.listener.port;
  }

  /** The addresses it listens on now. */
  get addresses(): string[] {
    return this.listener.addresses;
  }

  /** Listen on loopback and these addresses; addresses no longer named are let go. Calls run one at a time. */
  setAddresses(addresses: string[]): Promise<void> {
    return this.listener.setAddresses(addresses);
  }

  private refuse(reason: string): Welcome {
    return { v: LINK_VERSION, state: "refused", reason };
  }

  private async decide({ remoteStatic, hello }: Arrival, host: string): Promise<Welcome> {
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
    this.waiting = { request, publicKey: Buffer.from(remoteStatic), hello, host, timer };
    this.emit("request", request);
    return {
      v: LINK_VERSION,
      state: "pending",
      expiresAt: request.expiresAt,
      version: this.options.version,
      ...kindOf(hello)
    };
  }

  private admit(link: Link, welcome: Welcome, hello: Hello, host: string) {
    const device = this.options.devices.byKey(link.remoteStatic);
    if (link.closed) {
      if (welcome.state === "pending" && this.waiting?.publicKey.equals(link.remoteStatic))
        void this.settle(this.waiting.request.id, false);
      return;
    }
    if (welcome.state === "ready" && device) {
      this.open(link, device, hello, host);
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

  private open(link: Link, device: Device, hello: Hello, host: string) {
    if (link.closed) return;
    if (this.closing) {
      link.close();
      return;
    }
    link.on("stream", (stream) => {
      this.socketDevices.set(stream, { device, host });
      this.options.http.emit("connection", stream);
    });
    this.links.add(link, { device: device.id, hello, host }, () => {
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
    const newest = this.links.newest(id);
    return newest && { link: newest.link, hello: newest.about.hello };
  }

  /** The device a request on a link came from and the address it has; undefined for a local one. */
  senderOf(socket: object): { device: Device; host: string } | undefined {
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
    this.open(link, device, waiting.hello, waiting.host);
    link.control({ type: "paired" });
  }

  /** Close every link of a removed device at once. */
  disconnect(id: string) {
    this.links.drop((device) => device === id, "这台设备已被移除");
  }

  close() {
    this.closing = true;
    if (this.waiting) {
      clearTimeout(this.waiting.timer);
      this.waiting = undefined;
    }
    this.links.close();
    this.listener.close();
  }
}
