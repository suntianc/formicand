import type { KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import { connect, type Socket } from "node:net";
import { Duplex } from "node:stream";
import {
  Initiator,
  MAX_MESSAGE,
  MAX_PLAINTEXT,
  NoiseError,
  Responder,
  type CipherState,
  type Transport
} from "./noise.js";

/**
 * The encrypted link between a paired device and the personal Agent: a TCP
 * connection, a Noise IK handshake, then streams multiplexed over it. Each
 * stream carries one HTTP exchange, so the Agent answers a device with the
 * same handlers its local control socket uses.
 *
 * On the wire every message is a 2-byte big-endian length and that many bytes,
 * as the Noise spec suggests. After the handshake each message decrypts to a
 * frame: a type byte, a 4-byte stream id, and data.
 */
export const LINK_VERSION = 1;
const PROLOGUE = Buffer.from(`formicand-agent-link/${String(LINK_VERSION)}`);

const OPEN = 1;
const DATA = 2;
const END = 3;
const RESET = 4;
const CONTROL = 5;
/** Lets the other side send that many bytes more on a stream. */
const WINDOW = 6;
const PING = 7;
const PONG = 8;
const HEADER = 5;
const MAX_DATA = MAX_PLAINTEXT - HEADER;
/** Streams one link may have open at once. */
export const MAX_STREAMS = 64;
/** How long a device waits for the Agent's answer, which may need a disk write first. */
export const HANDSHAKE_MS = 10_000;
/** How long the Agent waits for a connection's first message: a stranger holds a slot no longer. */
export const FIRST_MESSAGE_MS = 5_000;
/** Data a stream may hold unread before the link is dropped: a side without flow control sends without asking. */
export const MAX_STREAM_BUFFER = 4 * 1024 * 1024;
/** With flow control, what a stream may have on its way or unread; its sender waits for more room. */
export const STREAM_WINDOW = 1024 * 1024;
/** With flow control, a side that says nothing for this long is asked whether it is there, and dropped after the third time. */
const PING_MS = 15_000;
const MAX_PINGS = 2;
/** How long a closing side lets its last words reach the other before it drops the socket. */
const CLOSE_GRACE_MS = 1_000;
/** Socket failures that only mean the other side went away. */
const DROPPED = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNABORTED", "ERR_STREAM_DESTROYED"]);
const MAX_NAME = 64;
const MAX_TOKEN = 64;

export class LinkError extends Error {}

/** The Agent turned this device away; `version` is the link version it speaks. */
export class LinkRefusedError extends LinkError {
  constructor(
    message: string,
    readonly version: number
  ) {
    super(message);
  }
}

/**
 * A device without a client of its own, as a Formicand installed on a server:
 * the owner's other computers work in it and the Agent sends it work, while it
 * may reach neither them nor the Agent. Any other device has no kind.
 */
export type DeviceKind = "server";

/** What a server says to an Agent that would take it for a computer that may work in all the others. */
export const AGENT_BEFORE_SERVERS = "这个 Queen 的版本太旧，还不能接入服务器，请先升级 Queen";

/** What a device says in the first handshake message. */
export interface Hello {
  v: number;
  /** The device's name, shown to the owner when it asks to pair. */
  name: string;
  /** The token from a pairing code, when the device is not paired yet. */
  token?: string;
  /** The Formicand version on the device. */
  version?: string;
  /** The version of the node routes it answers (`NODE_API`); absent when it takes no requests. */
  node?: number;
  /** It keeps to stream windows and answers pings; the link uses them when both sides say so. */
  flow?: true;
  /** Set by a server, which the Agent then holds to what a server may do. */
  kind?: DeviceKind;
}

/** The Agent's answer in the second handshake message; `kind` is what it holds the device to. */
export type Welcome =
  | { v: number; state: "ready"; version: string; flow?: true; kind?: DeviceKind }
  | { v: number; state: "pending"; expiresAt: string; version?: string; flow?: true; kind?: DeviceKind }
  | { v: number; state: "refused"; reason: string };

/** Messages on the link itself rather than in a stream. */
export type Control = { type: "paired" } | { type: "closed"; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(data: Buffer, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(data.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new LinkError(`${what}不是 JSON`);
    throw error;
  }
  if (!isRecord(value)) throw new LinkError(`${what}须为 JSON 对象`);
  return value;
}

// Control characters would let a name forge lines in the window or the terminal.
// Bidi and zero-width marks would let a name read differently from what it is; the
// zero-width joiner stays, as emoji such as 👨‍💻 in a phone's name are made with it.
const CONTROL_CHARACTERS =
  /[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;

/** A device's name as it gave it, trimmed; one the owner could be misled by is refused. */
export function checkDeviceName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || Array.from(name).length > MAX_NAME || CONTROL_CHARACTERS.test(name))
    throw new LinkError(`设备名须为 1 到 ${String(MAX_NAME)} 个字，不含控制字符`);
  return name;
}

export function parseHello(data: Buffer): Hello {
  const value = parseJson(data, "设备的问候");
  if (typeof value.v !== "number") throw new LinkError("设备没有说协议版本");
  const name = checkDeviceName(value.name);
  if (value.token !== undefined && (typeof value.token !== "string" || value.token.length > MAX_TOKEN))
    throw new LinkError("配对口令格式不对");
  if (
    value.version !== undefined &&
    (typeof value.version !== "string" || !/^[0-9A-Za-z.+-]{1,64}$/.test(value.version))
  )
    throw new LinkError("设备的版本号格式不对");
  if (value.node !== undefined && !Number.isSafeInteger(value.node))
    throw new LinkError("设备的节点接口版本格式不对");
  // A kind this Agent does not know may have to be held to something it does not know either.
  if (value.kind !== undefined && value.kind !== "server")
    throw new LinkError("Queen 不认识这种设备，请先升级它");
  return {
    v: value.v,
    name,
    ...(value.token === undefined ? {} : { token: value.token }),
    ...(value.version === undefined ? {} : { version: value.version }),
    ...(value.node === undefined ? {} : { node: value.node as number }),
    ...(value.flow === true ? { flow: true } : {}),
    ...(value.kind === undefined ? {} : { kind: value.kind })
  };
}

/** A name a device can say in its hello: whatever the Agent would refuse is taken out. */
export function deviceName(raw: string, fallback = "Formicand"): string {
  const cleaned = raw.replace(new RegExp(CONTROL_CHARACTERS.source, "g"), "").replace(/\s+/g, " ").trim();
  return Array.from(cleaned).slice(0, MAX_NAME).join("").trim() || fallback;
}

export function parseWelcome(data: Buffer): Welcome {
  const value = parseJson(data, "Queen 的回复");
  if (typeof value.v !== "number") throw new LinkError("Queen 没有说协议版本");
  const said = {
    ...(value.flow === true ? { flow: true as const } : {}),
    ...(value.kind === "server" ? { kind: "server" as const } : {})
  };
  if (value.state === "ready" && typeof value.version === "string")
    return { v: value.v, state: "ready", version: value.version, ...said };
  if (value.state === "pending" && typeof value.expiresAt === "string")
    return {
      v: value.v,
      state: "pending",
      expiresAt: value.expiresAt,
      ...(typeof value.version === "string" ? { version: value.version } : {}),
      ...said
    };
  if (value.state === "refused" && typeof value.reason === "string")
    return { v: value.v, state: "refused", reason: value.reason };
  throw new LinkError("Queen 的回复格式不对");
}

function parseControl(data: Buffer): Control {
  const value = parseJson(data, "连接消息");
  if (value.type === "paired") return { type: "paired" };
  if (value.type === "closed" && typeof value.reason === "string")
    return { type: "closed", reason: value.reason };
  throw new LinkError("连接消息格式不对");
}

/** Splits a byte stream into length-prefixed messages. */
class MessageReader {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const messages: Buffer[] = [];
    while (this.buffer.length >= 2) {
      const length = this.buffer.readUInt16BE(0);
      if (this.buffer.length < 2 + length) break;
      messages.push(this.buffer.subarray(2, 2 + length));
      this.buffer = this.buffer.subarray(2 + length);
    }
    return messages;
  }
}

function framed(message: Buffer): Buffer {
  if (message.length > MAX_MESSAGE) throw new LinkError("消息太长");
  const head = Buffer.alloc(2);
  head.writeUInt16BE(message.length);
  return Buffer.concat([head, message]);
}

/** The next whole message on a socket before the link takes it over, within `timeout`. */
function readOneMessage(
  socket: Socket,
  reader: MessageReader,
  timeout: number
): Promise<{ message: Buffer; rest: Buffer[] }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      finish();
      reject(new LinkError("握手超时"));
    }, timeout);
    const onData = (chunk: Buffer) => {
      const messages = reader.push(chunk);
      if (messages.length === 0) return;
      const [message, ...rest] = messages;
      finish();
      socket.pause();
      resolve({ message, rest });
    };
    const onEnd = () => {
      finish();
      reject(new LinkError("对方在握手时断开了"));
    };
    const onError = (error: Error) => {
      finish();
      reject(error);
    };
    function finish() {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
      socket.off("error", onError);
    }
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    socket.once("error", onError);
    socket.resume();
  });
}

/** One stream of a link, usable wherever Node takes a socket. */
export class LinkStream extends Duplex {
  private sentEnd = false;
  private gotEnd = false;
  private reset = false;
  /** What this side may still send, and what waits for more room. */
  private credit = STREAM_WINDOW;
  private waiting: (() => void) | undefined;
  /** Bytes that arrived and were not yet given back as room to send. */
  private owed = 0;

  constructor(
    private readonly link: Link,
    readonly id: number
  ) {
    super({ allowHalfOpen: true });
  }

  // HTTP code calls these on sockets; a stream has no TCP options to set.
  setNoDelay() {
    return this;
  }
  setKeepAlive() {
    return this;
  }
  setTimeout() {
    return this;
  }

  override _read() {
    // Data is pushed as frames arrive; what reading does is make room for more.
  }

  override read(size?: number): unknown {
    const data: unknown = super.read(size);
    this.giveBack();
    return data;
  }

  /** Tell the sender how much was read since it last heard, once that is worth a frame. */
  private giveBack() {
    const read = this.owed - this.readableLength;
    if (!this.link.flow || this.gotEnd || this.destroyed || read < STREAM_WINDOW / 4) return;
    this.owed -= read;
    const room = Buffer.alloc(4);
    room.writeUInt32BE(read);
    this.link.sendFrames([[WINDOW, this.id, room]], () => {});
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    // One piece at a time, each once the socket took the last, so a large answer leaves room for other streams.
    const next = (at: number) => {
      if (at >= chunk.length || this.destroyed) {
        callback();
        return;
      }
      if (this.link.flow && this.credit === 0) {
        this.waiting = () => next(at);
        return;
      }
      const size = this.link.flow ? Math.min(MAX_DATA, this.credit) : MAX_DATA;
      const piece = chunk.subarray(at, at + size);
      this.credit -= piece.length;
      this.link.sendFrames([[DATA, this.id, piece]], (error) => {
        if (error) callback(error);
        else next(at + piece.length);
      });
    };
    next(0);
  }

  override _final(callback: (error?: Error | null) => void) {
    this.sentEnd = true;
    this.link.sendFrames([[END, this.id, Buffer.alloc(0)]], callback);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    // A stream torn down before both sides ended tells the other side to drop it too.
    if (!this.reset && !(this.sentEnd && this.gotEnd) && !this.link.closed)
      this.link.sendFrames([[RESET, this.id, Buffer.alloc(0)]], () => {});
    this.link.forget(this.id);
    this.proceed();
    callback(error);
  }

  private proceed() {
    const { waiting } = this;
    this.waiting = undefined;
    waiting?.();
  }

  /** @internal */
  receive(type: number, data: Buffer) {
    if (type === DATA) {
      this.owed += data.length;
      this.push(data);
      // Without flow control a device reads what it asked for at its own pace; anything else that piles up is cut off.
      const asked = !this.link.flow && this.link.opener && this.id % 2 === 1;
      if (!asked && this.readableLength > MAX_STREAM_BUFFER)
        this.link.close(new LinkError("对方发来的数据积压太多，连接已断开"));
      else this.giveBack();
    } else if (type === WINDOW) {
      if (data.length !== 4) return;
      this.credit += data.readUInt32BE(0);
      this.proceed();
    } else if (type === END) {
      this.gotEnd = true;
      this.push(null);
    } else if (type === RESET) {
      this.reset = true;
      this.destroy(new LinkError("对方中止了这个请求"));
    }
  }
}

/**
 * A finished handshake's connection. Either side opens streams, and the other
 * hears them as "stream" events; a side that does not listen refuses them.
 * "control" carries link messages and "close" fires once, with the reason when
 * there is one.
 */
export class Link extends EventEmitter<{
  stream: [LinkStream];
  control: [Control];
  close: [Error | undefined];
}> {
  private readonly streams = new Map<number, LinkStream>();
  private nextId: number;
  private readonly send: CipherState;
  private readonly receive: CipherState;
  closed = false;
  /** When the other side last showed it is there: it sent something, or took what had been waiting to go. */
  private heardAt = Date.now();
  private pings = 0;
  private pinging: NodeJS.Timeout | undefined;
  /** The other side's static public key. */
  readonly remoteStatic: Buffer;

  constructor(
    private readonly socket: Socket,
    transport: Transport,
    readonly opener: boolean,
    reader: MessageReader,
    pending: Buffer[],
    /** Both sides keep to stream windows and answer pings. */
    readonly flow = false
  ) {
    super();
    this.send = transport.send;
    this.receive = transport.receive;
    this.remoteStatic = transport.remoteStatic;
    // The device opens odd ids, so ids from the two sides never meet.
    this.nextId = opener ? 1 : 2;
    // A socket that dropped while the handshake finished would never say so again.
    if (socket.destroyed) {
      this.closed = true;
      return;
    }
    socket.setKeepAlive(true, 30_000);
    // Every stream with data to send waits for the same socket.
    socket.setMaxListeners(MAX_STREAMS + 10);
    socket.on("data", (chunk: Buffer) => {
      this.heard();
      for (const message of reader.push(chunk)) this.onMessage(message);
    });
    socket.on("drain", () => this.heard());
    socket.on("error", (error) => this.close(error));
    socket.on("close", () => this.close());
    if (flow) {
      // Counted rather than timed, so a computer that slept asks first when it wakes.
      this.pinging = setInterval(() => this.checkThere(), PING_MS);
      this.pinging.unref();
    }
    // Whoever gets this link attaches its listeners first, so nothing that came with the handshake is missed.
    setImmediate(() => {
      for (const message of pending) this.onMessage(message);
      socket.resume();
    });
  }

  private heard() {
    this.heardAt = Date.now();
    this.pings = 0;
  }

  /** A computer that slept or left the network does not say so: ask, and give the link up when nothing comes. */
  private checkThere() {
    if (this.quietMs < PING_MS) return;
    if (this.pings >= MAX_PINGS) this.close(new LinkError("对方没有回应，连接已断开"));
    else {
      this.pings += 1;
      this.sendFrames([[PING, 0, Buffer.alloc(0)]], () => {});
    }
  }

  private onMessage(message: Buffer) {
    if (this.closed) return;
    let frame: Buffer;
    try {
      frame = this.receive.decrypt(message);
    } catch (error) {
      this.close(error instanceof Error ? error : new LinkError(String(error)));
      return;
    }
    if (frame.length < HEADER) {
      this.close(new LinkError("收到的帧太短"));
      return;
    }
    const type = frame[0];
    const id = frame.readUInt32BE(1);
    const data = frame.subarray(HEADER);
    if (type === CONTROL) {
      let control: Control;
      try {
        control = parseControl(data);
      } catch (error) {
        this.close(error instanceof Error ? error : new LinkError(String(error)));
        return;
      }
      this.emit("control", control);
      return;
    }
    if (type === PING) {
      this.sendFrames([[PONG, 0, Buffer.alloc(0)]], () => {});
      return;
    }
    if (type === OPEN) {
      // Only the other side's ids, never one in use, only so many at once, and only when someone answers.
      if (
        id % 2 !== (this.opener ? 0 : 1) ||
        this.streams.has(id) ||
        this.streams.size >= MAX_STREAMS ||
        this.listenerCount("stream") === 0
      ) {
        this.sendFrames([[RESET, id, Buffer.alloc(0)]], () => {});
        return;
      }
      const stream = new LinkStream(this, id);
      this.streams.set(id, stream);
      this.emit("stream", stream);
      return;
    }
    // Frames for a stream already gone are late and dropped.
    this.streams.get(id)?.receive(type, data);
  }

  /** @internal Encrypt and send frames in order; the callback runs once the socket took them. */
  sendFrames(frames: [number, number, Buffer][], callback: (error?: Error | null) => void) {
    if (this.closed) {
      callback(new LinkError("连接已断开"));
      return;
    }
    let ok = true;
    for (const [type, id, data] of frames) {
      const frame = Buffer.alloc(HEADER + data.length);
      frame[0] = type;
      frame.writeUInt32BE(id, 1);
      data.copy(frame, HEADER);
      ok = this.socket.write(framed(this.send.encrypt(frame)));
    }
    if (ok) callback();
    else this.socket.once("drain", () => callback());
  }

  /** How long the other side has shown no sign of being there. A computer that sleeps leaves the link looking open. */
  get quietMs(): number {
    return Date.now() - this.heardAt;
  }

  /** @internal */
  forget(id: number) {
    this.streams.delete(id);
  }

  /** A new stream to the other side. */
  openStream(): LinkStream {
    if (this.closed) throw new LinkError("连接已断开");
    if (this.streams.size >= MAX_STREAMS) throw new LinkError("同时进行的请求太多");
    const id = this.nextId;
    this.nextId += 2;
    const stream = new LinkStream(this, id);
    this.streams.set(id, stream);
    this.sendFrames([[OPEN, id, Buffer.alloc(0)]], () => {});
    return stream;
  }

  control(message: Control) {
    this.sendFrames([[CONTROL, 0, Buffer.from(JSON.stringify(message))]], () => {});
  }

  /** Tell the other side why, then close, giving what was already sent time to arrive. */
  closeWith(reason: string) {
    if (this.closed) return;
    this.control({ type: "closed", reason });
    this.close(new LinkError(reason), true);
  }

  close(error?: Error, graceful = false) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pinging);
    for (const stream of this.streams.values()) stream.destroy(error ?? new LinkError("连接已断开"));
    this.streams.clear();
    if (graceful) endSoon(this.socket);
    else this.socket.destroy();
    this.emit("close", error);
  }
}

/** End a socket and drop it shortly after, whether or not the other side closes its half. */
function endSoon(socket: Socket, last?: Buffer) {
  if (last) socket.end(last);
  else socket.end();
  setTimeout(() => socket.destroy(), CLOSE_GRACE_MS).unref();
}

/** The Agent's side of a new connection: who it is, what it asked, and how to answer. */
export interface Arrival {
  remoteStatic: Buffer;
  hello: Hello;
}

/**
 * Run the Agent's half of the handshake on an accepted socket. `decide` sees
 * the device's key and hello and picks the welcome; a refused device gets the
 * reason and the socket closes. Anything that fails the handshake closes the
 * socket with no answer, so a stranger learns nothing.
 */
export async function acceptLink(
  socket: Socket,
  options: { staticKey: KeyObject; decide: (arrival: Arrival) => Promise<Welcome> | Welcome }
): Promise<{ link: Link; arrival: Arrival; welcome: Welcome } | undefined> {
  const reader = new MessageReader();
  try {
    const { message, rest } = await readOneMessage(socket, reader, FIRST_MESSAGE_MS);
    if (rest.length) throw new LinkError("握手完成前不能发数据");
    const responder = new Responder({ prologue: PROLOGUE, staticKey: options.staticKey });
    const first = responder.readFirst(message);
    let arrival: Arrival | undefined;
    let welcome: Welcome;
    try {
      arrival = { remoteStatic: first.remoteStatic, hello: parseHello(first.payload) };
      welcome = await options.decide(arrival);
    } catch (error) {
      // The device proved it knows this Agent's key, so it hears what was wrong with its hello.
      if (arrival || !(error instanceof LinkError)) throw error;
      welcome = { v: LINK_VERSION, state: "refused", reason: error.message };
    }
    // The device may have left while the answer was being decided.
    if (socket.destroyed) return undefined;
    const flow = arrival?.hello.flow === true;
    if (flow && welcome.state !== "refused") welcome = { ...welcome, flow };
    const { message: reply, transport } = responder.writeSecond(Buffer.from(JSON.stringify(welcome)));
    if (welcome.state === "refused") {
      endSoon(socket, framed(reply));
      return undefined;
    }
    socket.write(framed(reply));
    if (!arrival) return undefined;
    return { link: new Link(socket, transport, false, reader, [], flow), arrival, welcome };
  } catch (error) {
    socket.destroy();
    if (error instanceof LinkError || error instanceof NoiseError) return undefined;
    // A socket that dropped mid-handshake is no fault of ours either.
    if (DROPPED.has((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

/** Connect to an Agent and run the device's half of the handshake. */
export async function dialLink(options: {
  host: string;
  port: number;
  /** The Agent's raw public key, from the pairing code. */
  agentKey: Buffer;
  deviceKey: KeyObject;
  hello: Omit<Hello, "v">;
  /** Gives the dial up; once it came to a link, that is closed instead. */
  signal?: AbortSignal;
}): Promise<{ link: Link; welcome: Welcome & { state: "ready" | "pending" } }> {
  const { host, port, signal } = options;
  const socket = connect({ host, port, ...(signal ? { signal } : {}) });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new LinkError(`连不上 ${options.host}:${String(options.port)}：超时`));
    }, HANDSHAKE_MS);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.off("error", onError);
      resolve();
    });
    const onError = (error: Error) => {
      clearTimeout(timer);
      reject(
        new LinkError(`连不上 ${options.host}:${String(options.port)}：${error.message}`, { cause: error })
      );
    };
    socket.once("error", onError);
  });
  const reader = new MessageReader();
  try {
    const initiator = new Initiator({
      prologue: PROLOGUE,
      staticKey: options.deviceKey,
      remoteStatic: options.agentKey
    });
    socket.write(
      framed(
        initiator.writeFirst(
          Buffer.from(JSON.stringify({ v: LINK_VERSION, flow: true, ...options.hello } satisfies Hello))
        )
      )
    );
    let answer: { message: Buffer; rest: Buffer[] };
    try {
      answer = await readOneMessage(socket, reader, HANDSHAKE_MS);
    } catch (error) {
      // An Agent that cannot read the first message closes without a word: its key is not the one in the code.
      if (error instanceof LinkError && error.message === "对方在握手时断开了")
        throw new LinkError("对方没有接受握手：配对码里的公钥和这台 Queen 不符", { cause: error });
      throw error;
    }
    const { payload, transport } = initiator.readSecond(answer.message);
    const welcome = parseWelcome(payload);
    if (welcome.state === "refused") throw new LinkRefusedError(welcome.reason, welcome.v);
    // An Agent from before servers would take this one for a computer that may work in all the others.
    if (options.hello.kind !== undefined && welcome.kind !== options.hello.kind)
      throw new LinkError(AGENT_BEFORE_SERVERS);
    const link = new Link(socket, transport, true, reader, answer.rest, welcome.flow === true);
    if (link.closed) throw new LinkError("连接在握手刚完成时断开了");
    return { link, welcome };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
