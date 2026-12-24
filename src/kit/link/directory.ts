import type { Readable } from "node:stream";
import { checkDeviceName, LinkError, type DeviceKind } from "./link.js";
import { allowedPeer } from "./listener.js";
import { keyFingerprint } from "./noise.js";

/** More than the names, keys and addresses of any number of computers one owner has. */
const MAX_LINE = 1024 * 1024;

/** One of the owner's computers, as Queen's directory names it to another. */
export interface DirectoryEntry {
  /** The fingerprint of its key. */
  id: string;
  name: string;
  /** The raw X25519 public key, base64url, which it proves on every link. */
  publicKey: string;
  kind?: DeviceKind;
  /** Where it answers the other computers; a server is told nobody's. */
  host?: string;
  /** Absent for a Formicand that does not answer them, as one from before direct links. */
  port?: number;
}

/**
 * What Queen tells a paired computer of the others: who they are, which is
 * also who may work in it, and which of them are connected to her now.
 */
export interface Directory {
  /** What the owner calls the computer it is told to; a Queen from before names does not say. */
  name?: string;
  computers: DirectoryEntry[];
  online: string[];
}

function parseEntry(value: unknown): DirectoryEntry | undefined {
  const { id, name, publicKey, kind, host, port } = (value ?? {}) as Record<string, unknown>;
  const key = typeof publicKey === "string" ? Buffer.from(publicKey, "base64url") : undefined;
  if (key?.length !== 32 || keyFingerprint(key) !== id) throw new LinkError("通讯录里的公钥和指纹不符");
  // A kind this version does not know may be one that must not work in this computer.
  if (kind !== undefined && kind !== "server") return undefined;
  if (host !== undefined && !(typeof host === "string" && allowedPeer(host)))
    throw new LinkError("通讯录里的地址不在本机或 Tailscale 网段");
  if (port !== undefined && !(Number.isInteger(port) && Number(port) > 0 && Number(port) < 65536))
    throw new LinkError("通讯录里的端口不对");
  return {
    id,
    name: checkDeviceName(name),
    publicKey: key.toString("base64url"),
    ...(kind === undefined ? {} : { kind }),
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port: Number(port) })
  };
}

/** The computers of a directory, from Queen or as kept; throws a LinkError when they are not that. */
export function parseEntries(value: unknown): DirectoryEntry[] {
  if (!Array.isArray(value)) throw new LinkError("通讯录的格式不对");
  return value.map(parseEntry).filter((entry) => entry !== undefined);
}

function parseDirectory(line: string): Directory {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) throw new LinkError("通讯录不是 JSON");
    throw error;
  }
  const { name, computers, online } = (value ?? {}) as Record<string, unknown>;
  if (!Array.isArray(online) || !online.every((id) => typeof id === "string"))
    throw new LinkError("通讯录的格式不对");
  return {
    ...(name === undefined ? {} : { name: checkDeviceName(name) }),
    computers: parseEntries(computers),
    online
  };
}

/** Each directory as Queen sends it: whole, one JSON object per line, again whenever it changes. */
export async function* directories(body: Readable): AsyncGenerator<Directory> {
  let buffered = "";
  body.setEncoding("utf8");
  for await (const chunk of body as AsyncIterable<string>) {
    buffered += chunk;
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      yield parseDirectory(line);
    }
    if (buffered.length > MAX_LINE) throw new LinkError("通讯录太长");
  }
}
