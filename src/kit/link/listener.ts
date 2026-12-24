import type { KeyObject } from "node:crypto";
import { BlockList, createServer, type Server, type Socket } from "node:net";
import { acceptLink, type Arrival, type Hello, type Link, type Welcome } from "./link.js";

/** Connections still in their handshake, overall and from one address, and links open, at most. */
const MAX_HANDSHAKES = 16;
const MAX_HANDSHAKES_PER_PEER = 4;
const MAX_LINKS = 32;
/** One device needs a single link, and has another for a moment while it reconnects or takes its leave. */
const MAX_LINKS_PER_DEVICE = 4;

const LOOPBACKS = new BlockList();
LOOPBACKS.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACKS.addAddress("::1", "ipv6");
const TAILNET = new BlockList();
// Tailscale's address ranges.
TAILNET.addSubnet("100.64.0.0", 10, "ipv4");
TAILNET.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

const listed = (list: BlockList, address: string) =>
  list.check(address, address.includes(":") ? "ipv6" : "ipv4");

export const isLoopback = (address: string) => listed(LOOPBACKS, address);
export const isTailnet = (address: string) => listed(TAILNET, address);

/** A peer address as it is written elsewhere: an IPv4 one also when it came to an IPv6 socket. */
const plainAddress = (address: string) => /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address;

/**
 * Whether a peer address is this machine or on the tailnet. The listeners are
 * bound only to such addresses already; this holds even if one is not.
 */
export function allowedPeer(address: string | undefined): boolean {
  if (!address) return false;
  const plain = plainAddress(address);
  return isLoopback(plain) || isTailnet(plain);
}

/** The port an environment variable names, for tests and a machine where the usual one is taken. */
export function portFrom(env: NodeJS.ProcessEnv, name: string, usual: number): number {
  const value = env[name];
  if (value === undefined || value === "") return usual;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error(`${name} 须为 0 到 65535 的整数：${value}`);
  return port;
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

/** The port belongs to another program, or on Windows is kept from every one. */
const TAKEN = new Set<string | undefined>(["EADDRINUSE", "EACCES"]);
/** How often another port is tried; where every one is refused, it is not the port that is the matter. */
const MAX_PORT_CHANGES = 3;

/** What becomes of one connection. */
export interface LinkVisitor {
  /** Sees who it is and what it said, and picks the answer. */
  decide(arrival: Arrival): Promise<Welcome> | Welcome;
  /** Takes the link of one that was not refused. */
  admit(link: Link, welcome: Welcome, hello: Hello): void;
  /** It went away before there was a link. */
  lost?(): void;
}

/** The open links, each with the device it belongs to and what else is known of it. */
export class OpenLinks<T extends { device: string }> {
  private readonly links = new Map<Link, T>();

  get full(): boolean {
    return this.links.size >= MAX_LINKS;
  }

  /** Keep a link until it closes, then say so. */
  add(link: Link, about: T, closed: () => void) {
    // One that dropped as its handshake ended would not say so again, and take a place for good.
    if (link.closed) return;
    const others = [...this.links].filter(([, { device }]) => device === about.device);
    // Oldest first; those that dropped off the network without a word are among them.
    for (const [old] of others.slice(0, Math.max(0, others.length + 1 - MAX_LINKS_PER_DEVICE))) old.close();
    this.links.set(link, about);
    link.once("close", () => {
      this.links.delete(link);
      closed();
    });
  }

  /** The newest link of a device; undefined while it has none. */
  newest(device: string): { link: Link; about: T } | undefined {
    let newest: { link: Link; about: T } | undefined;
    for (const [link, about] of this.links) if (about.device === device) newest = { link, about };
    return newest;
  }

  /** Close at once every link of the devices that are no longer let in, telling them why. */
  drop(gone: (device: string) => boolean, reason: string) {
    for (const [link, { device }] of [...this.links]) if (gone(device)) link.closeWith(reason);
  }

  close() {
    for (const link of [...this.links.keys()]) link.close();
  }
}

/**
 * Listens for links on loopback and the tailnet addresses it is given, one
 * port for all, and runs each connection's handshake. Who gets in, and what a
 * link is for, is its owner's to say.
 */
export class LinkListener {
  private readonly servers = new Map<string, Server>();
  private boundPort: number | undefined;
  private portChanges = 0;
  private handshakes = 0;
  private readonly peerHandshakes = new Map<string, number>();
  private addressing: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly options: {
      key: () => Promise<KeyObject>;
      port: number;
      /** Take any free port when that one is taken: whoever connects is told the port. */
      anyPort?: boolean;
      /** No more links are wanted now. */
      full: () => boolean;
      /** One connection, from this address. */
      visit: (host: string) => LinkVisitor;
      /** The addresses or the port are others than before. */
      moved?: () => void;
    }
  ) {}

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
    let moved = this.letGo((host) => !wanted.has(host));
    for (;;) {
      const { bound, taken } = await this.listen(wanted);
      moved ||= bound;
      if (this.closed) return;
      // They share one port, so when another program has it at one of them, all of them change.
      if (!taken || !this.options.anyPort || this.portChanges >= MAX_PORT_CHANGES) break;
      this.portChanges += 1;
      this.letGo(() => true);
      this.boundPort = undefined;
    }
    if (moved) this.options.moved?.();
  }

  private letGo(which: (host: string) => boolean): boolean {
    const gone = [...this.servers].filter(([host]) => which(host));
    for (const [host, server] of gone) {
      server.close();
      this.servers.delete(host);
    }
    return gone.length > 0;
  }

  /** Listen on those that are not yet listened on: whether any was added, and whether the port was taken at one. */
  private async listen(wanted: Set<string>): Promise<{ bound: boolean; taken: boolean }> {
    const result = { bound: false, taken: false };
    for (const host of wanted) {
      if (this.closed) return result;
      if (this.servers.has(host)) continue;
      const server = createServer((socket) => this.arrive(socket));
      try {
        // The first listener picks the port (any free one for 0); the rest share it.
        await listenOn(server, host, this.boundPort ?? (this.portChanges ? 0 : this.options.port));
      } catch (error) {
        result.taken ||= TAKEN.has((error as NodeJS.ErrnoException).code);
        console.error(
          `[link] 没能在 ${host} 上监听：${error instanceof Error ? error.message : String(error)}`
        );
        continue;
      }
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- `close` may have come while this one was being bound
      if (this.closed) {
        server.close();
        return result;
      }
      const address = server.address();
      if (typeof address === "object" && address) this.boundPort = address.port;
      this.servers.set(host, server);
      result.bound = true;
    }
    return result;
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
      this.options.full()
    ) {
      socket.destroy();
      return;
    }
    this.handshakes += 1;
    this.peerHandshakes.set(peer, fromPeer + 1);
    const visitor = this.options.visit(plainAddress(peer));
    void this.options
      .key()
      .then((staticKey) => acceptLink(socket, { staticKey, decide: (arrival) => visitor.decide(arrival) }))
      .then((accepted) => {
        if (accepted) visitor.admit(accepted.link, accepted.welcome, accepted.arrival.hello);
        else visitor.lost?.();
      })
      .catch((error: unknown) => {
        socket.destroy();
        visitor.lost?.();
        console.error("[link] 处理连接失败：", error);
      })
      .finally(() => {
        this.handshakes -= 1;
        const left = (this.peerHandshakes.get(peer) ?? 1) - 1;
        if (left > 0) this.peerHandshakes.set(peer, left);
        else this.peerHandshakes.delete(peer);
      });
  }

  /** Listen no more; links already made stay. */
  close() {
    this.closed = true;
    for (const server of this.servers.values()) server.close();
    this.servers.clear();
  }
}
