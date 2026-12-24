import type { KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import type { OutgoingHttpHeaders } from "node:http";
import type { Duplex, Readable } from "node:stream";
import { NODE_API } from "./api.js";
import { linkExchange, type LinkResponse } from "./http.js";
import { dialLink, LinkError, type Control, type DeviceKind, type Hello, type Link } from "./link.js";
import type { PairingCode } from "./pairing-code.js";

/** How soon a dropped link is dialed again; each failure doubles the wait. */
const REDIAL_MS = 1000;
const MAX_REDIAL_MS = 60_000;

/** Where an Agent without a tailnet name is reached: the same machine. */
export const LOOPBACK = "127.0.0.1";

export interface AgentAddress {
  host: string;
  port: number;
  /** The Agent's raw public key, pinned at pairing. */
  agentKey: Buffer;
}

/** What a device tells the other side about itself. */
export interface DeviceSelf {
  name: string;
  /** The Formicand version. */
  version?: string;
  /** Answers each stream the Agent opens; a device without it takes no requests. */
  serve?: (stream: Duplex) => void;
  /** Set by a Formicand without a client, which can then only be worked in. */
  kind?: DeviceKind;
}

function helloOf({ name, version, serve, kind }: DeviceSelf): Omit<Hello, "v"> {
  return {
    name,
    ...(version === undefined ? {} : { version }),
    ...(serve ? { node: NODE_API } : {}),
    ...(kind === undefined ? {} : { kind })
  };
}

/** Attached right after the handshake, as the Agent may ask as soon as it knows the device. */
function answerOn(link: Link, { serve }: DeviceSelf) {
  if (serve) link.on("stream", serve);
}

export function codeAddress(code: PairingCode): AgentAddress {
  return { host: code.host ?? LOOPBACK, port: code.port, agentKey: code.agentKey };
}

/**
 * A paired device's way to its Agent, or to another of its owner's computers.
 * A request dials when there is no link, one dial at a time; after
 * `keepConnected` a dropped link is dialed again by itself, so the Agent can
 * reach this device. "linked", "dropped" and "failed" follow the link as it
 * comes and goes and each dial that came to nothing; "closed" carries the
 * other side's reason when it ends the link itself, as when this device is
 * removed.
 */
export class AgentClient extends EventEmitter<{
  linked: [];
  dropped: [];
  failed: [Error];
  closed: [string];
}> {
  private link: Link | undefined;
  private dialing: Promise<Link> | undefined;
  private ended = false;
  private kept = false;
  private redialing: NodeJS.Timeout | undefined;
  private wait = REDIAL_MS;
  /** The Agent's version, from the last handshake that said it. */
  version: string | undefined;
  /** Why the last dial failed, until one succeeds. */
  failure: string | undefined;

  constructor(
    readonly address: AgentAddress,
    private readonly deviceKey: KeyObject,
    private readonly self: DeviceSelf,
    link?: Link
  ) {
    super();
    if (link) this.adopt(link);
  }

  get connected(): boolean {
    return this.link !== undefined;
  }

  private adopt(link: Link) {
    this.link = link;
    this.failure = undefined;
    this.wait = REDIAL_MS;
    clearTimeout(this.redialing);
    link.on("control", (message: Control) => {
      if (message.type === "closed") this.emit("closed", message.reason);
    });
    link.once("close", () => {
      if (this.link !== link) return;
      this.link = undefined;
      if (this.kept) this.redial();
      this.emit("dropped");
    });
    this.emit("linked");
  }

  /** Stay connected until `close`: dial now, and again whenever the link drops. */
  keepConnected() {
    if (this.kept) return;
    this.kept = true;
    if (!this.link) this.dialAgain();
  }

  /** Dial now rather than when the wait is over, as the other side is known to be back. */
  dialNow() {
    if (!this.kept || this.link || this.ended) return;
    this.wait = REDIAL_MS;
    this.dialAgain();
  }

  private redial() {
    if (this.ended) return;
    clearTimeout(this.redialing);
    this.redialing = setTimeout(() => this.dialAgain(), this.wait);
    this.redialing.unref();
    this.wait = Math.min(this.wait * 2, MAX_REDIAL_MS);
  }

  private dialAgain() {
    // eslint-disable-next-line no-restricted-syntax -- an Agent that is off or refuses this device may take it later, and a request made meanwhile hears why
    this.connect().catch(() => this.redial());
  }

  connect(): Promise<Link> {
    if (this.ended) return Promise.reject(new LinkError("连接已关闭"));
    if (this.link) return Promise.resolve(this.link);
    this.dialing ??= dialLink({ ...this.address, deviceKey: this.deviceKey, hello: helloOf(this.self) })
      .then(({ link, welcome }) => {
        answerOn(link, this.self);
        if (this.ended) {
          link.close();
          throw new LinkError("连接已关闭");
        }
        // Without a token the Agent answers a device it knows, or refuses it.
        if (welcome.state !== "ready") {
          link.close();
          throw new LinkError("这台设备还在等待配对确认");
        }
        this.version = welcome.version;
        this.adopt(link);
        return link;
      })
      .catch((error: unknown) => {
        const failure = error instanceof Error ? error : new LinkError(String(error));
        this.failure = failure.message;
        if (!this.ended) this.emit("failed", failure);
        throw error;
      })
      .finally(() => {
        this.dialing = undefined;
      });
    return this.dialing;
  }

  async exchange(options: {
    method?: string;
    path: string;
    headers?: OutgoingHttpHeaders;
    body?: Buffer | Readable;
    signal?: AbortSignal;
  }): Promise<LinkResponse> {
    return linkExchange(await this.connect(), options);
  }

  close() {
    this.ended = true;
    clearTimeout(this.redialing);
    this.link?.close();
    this.link = undefined;
  }
}

/**
 * Pair with the Agent a code names. The Agent asks its owner first: `onPending`
 * hears when the question is up, and the promise settles with the answer.
 */
export async function pairDevice(options: {
  code: PairingCode;
  deviceKey: KeyObject;
  self: DeviceSelf;
  onPending?: (expiresAt: string) => void;
  signal?: AbortSignal;
}): Promise<AgentClient> {
  const address = codeAddress(options.code);
  options.signal?.throwIfAborted();
  const { link, welcome } = await dialLink({
    ...address,
    deviceKey: options.deviceKey,
    hello: { ...helloOf(options.self), token: options.code.token }
  });
  answerOn(link, options.self);
  if (options.signal?.aborted) {
    link.close();
    throw new LinkError("已取消配对");
  }
  if (welcome.state === "pending") {
    options.onPending?.(welcome.expiresAt);
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => {
        link.off("control", onControl);
        link.off("close", onClose);
        options.signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onControl = (message: Control) => {
        if (message.type === "paired") done();
        else done(new LinkError(message.reason));
      };
      const onClose = (error: Error | undefined) =>
        done(new LinkError("配对没有完成：连接断开了", { cause: error }));
      const onAbort = () => {
        done(new LinkError("已取消配对"));
        link.close();
      };
      link.on("control", onControl);
      link.once("close", onClose);
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  const client = new AgentClient(address, options.deviceKey, options.self, link);
  client.version = welcome.version;
  return client;
}
