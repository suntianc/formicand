import type { KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import type { OutgoingHttpHeaders } from "node:http";
import { linkExchange, type LinkResponse } from "./http.js";
import { dialLink, LinkError, type Control, type Link } from "./link.js";
import type { PairingCode } from "./pairing-code.js";

/** Where an Agent without a tailnet name is reached: the same machine. */
export const LOOPBACK = "127.0.0.1";

export interface AgentAddress {
  host: string;
  port: number;
  /** The Agent's raw public key, pinned at pairing. */
  agentKey: Buffer;
}

export function codeAddress(code: PairingCode): AgentAddress {
  return { host: code.host ?? LOOPBACK, port: code.port, agentKey: code.agentKey };
}

/**
 * A paired device's way to its Agent. A request dials when there is no link,
 * one dial at a time. "closed" carries the Agent's reason when it ends the link
 * itself, as when this device is removed.
 */
export class AgentClient extends EventEmitter<{ closed: [string] }> {
  private link: Link | undefined;
  private dialing: Promise<Link> | undefined;
  private ended = false;
  /** The Agent's version, from the last handshake that said it. */
  version: string | undefined;

  constructor(
    readonly address: AgentAddress,
    private readonly deviceKey: KeyObject,
    private readonly name: string,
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
    link.on("control", (message: Control) => {
      if (message.type === "closed") this.emit("closed", message.reason);
    });
    link.once("close", () => {
      if (this.link === link) this.link = undefined;
    });
  }

  connect(): Promise<Link> {
    if (this.ended) return Promise.reject(new LinkError("连接已关闭"));
    if (this.link) return Promise.resolve(this.link);
    this.dialing ??= dialLink({ ...this.address, deviceKey: this.deviceKey, hello: { name: this.name } })
      .then(({ link, welcome }) => {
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
      .finally(() => {
        this.dialing = undefined;
      });
    return this.dialing;
  }

  async exchange(options: {
    method?: string;
    path: string;
    headers?: OutgoingHttpHeaders;
    body?: Buffer;
  }): Promise<LinkResponse> {
    return linkExchange(await this.connect(), options);
  }

  close() {
    this.ended = true;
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
  name: string;
  onPending?: (expiresAt: string) => void;
  signal?: AbortSignal;
}): Promise<AgentClient> {
  const address = codeAddress(options.code);
  options.signal?.throwIfAborted();
  const { link, welcome } = await dialLink({
    ...address,
    deviceKey: options.deviceKey,
    hello: { name: options.name, token: options.code.token }
  });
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
  const client = new AgentClient(address, options.deviceKey, options.name, link);
  if (welcome.state === "ready") client.version = welcome.version;
  return client;
}
