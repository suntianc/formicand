import { LinkError } from "./link.js";

/**
 * A pairing code: `formicand-agent://pair?v=1&k=…&t=…&h=…&p=…`. It carries the
 * Agent's public key for the device to pin, a short-lived token that proves the
 * device saw the code, where to reach the Agent, and the port it listens on.
 * Without a host the Agent is on this machine.
 */
export interface PairingCode {
  agentKey: Buffer;
  token: string;
  /** The Agent's tailnet address (or name), absent when the Agent had none and is reached on loopback. */
  host?: string;
  port: number;
}

const VERSION = "1";
const MAX_TOKEN = 64;
const HOST =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

export function formatPairingCode(options: {
  /** The Agent's raw public key, base64url. */
  publicKey: string;
  token: string;
  host?: string;
  port?: number;
}): string {
  const code = new URL("formicand-agent://pair");
  code.searchParams.set("v", VERSION);
  code.searchParams.set("k", options.publicKey);
  code.searchParams.set("t", options.token);
  if (options.host !== undefined) code.searchParams.set("h", options.host);
  if (options.port !== undefined) code.searchParams.set("p", String(options.port));
  return code.href;
}

export function parsePairingCode(text: string): PairingCode {
  let code: URL;
  try {
    code = new URL(text.trim());
  } catch (error) {
    if (error instanceof TypeError) throw new LinkError("这不是 personal Agent 的配对码");
    throw error;
  }
  if (code.protocol !== "formicand-agent:" || code.host !== "pair")
    throw new LinkError("这不是 personal Agent 的配对码");
  if (code.searchParams.get("v") !== VERSION)
    throw new LinkError("配对码的版本和这个 Formicand 不一致，请把两边升级到最新版本");
  const key = code.searchParams.get("k") ?? "";
  const agentKey = Buffer.from(key, "base64url");
  if (agentKey.length !== 32 || agentKey.toString("base64url") !== key)
    throw new LinkError("配对码里的公钥不完整，请重新复制");
  const token = code.searchParams.get("t") ?? "";
  if (!token || token.length > MAX_TOKEN) throw new LinkError("配对码里的口令不完整，请重新复制");
  const host = code.searchParams.get("h");
  if (host !== null && !HOST.test(host)) throw new LinkError("配对码里的机器名格式不对");
  const port = Number(code.searchParams.get("p"));
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new LinkError("配对码里没有端口：personal Agent 生成它时没在监听，请重启 personal Agent 后再生成");
  return { agentKey, token, ...(host === null ? {} : { host }), port };
}
