import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject
} from "node:crypto";
import type { SecretStore } from "./secrets.js";

export const IDENTITY_KEY = "identity-key";

/**
 * The personal Agent's long-term X25519 key. Devices pin its public key when
 * they pair, and the encrypted handshake (Noise) proves this Agent holds the
 * private one. Only the secret store keeps the private key.
 */
export interface AgentIdentity {
  privateKey: KeyObject;
  /** The raw 32-byte public key, base64url. */
  publicKey: string;
  /** The start of the public key's SHA-256, for a person to compare by eye. */
  fingerprint: string;
}

function identityOf(privateKey: KeyObject): AgentIdentity {
  const raw = createPublicKey(privateKey).export({ format: "jwk" }).x;
  if (!raw) throw new Error("X25519 公钥缺少 x");
  const digest = createHash("sha256").update(Buffer.from(raw, "base64url")).digest("hex");
  return {
    privateKey,
    publicKey: raw,
    fingerprint: [0, 4, 8, 12].map((start) => digest.slice(start, start + 4)).join("-")
  };
}

/** The saved identity, created and saved on first use. */
export async function loadIdentity(store: SecretStore): Promise<AgentIdentity> {
  const saved = await store.get(IDENTITY_KEY);
  if (saved !== undefined) {
    const privateKey = createPrivateKey({ key: Buffer.from(saved, "base64"), format: "der", type: "pkcs8" });
    if (privateKey.asymmetricKeyType !== "x25519") throw new Error("保存的身份密钥不是 X25519");
    return identityOf(privateKey);
  }
  const { privateKey } = generateKeyPairSync("x25519");
  await store.set(IDENTITY_KEY, privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"));
  return identityOf(privateKey);
}
