import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  type KeyObject
} from "node:crypto";

/**
 * Noise_IK_25519_AESGCM_SHA256 (https://noiseprotocol.org/noise.html), built
 * on node:crypto alone. Electron's BoringSSL has neither ChaCha20-Poly1305 nor
 * BLAKE2, so the AES-GCM and SHA-256 choices are the ones both the desktop
 * host and the personal Agent's own Node can run.
 *
 * IK: the device knows the Agent's static key from the pairing code; it sends
 * its own static key encrypted in the first message, so an onlooker on the
 * network cannot tell which device is connecting.
 */
export const PROTOCOL_NAME = "Noise_IK_25519_AESGCM_SHA256";

/** Noise caps every message, handshake or transport, at this many bytes. */
export const MAX_MESSAGE = 65535;
const KEY = 32;
const TAG = 16;
/** The largest plaintext one transport message can carry. */
export const MAX_PLAINTEXT = MAX_MESSAGE - TAG;

const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export class NoiseError extends Error {}

/** An X25519 private key from its raw 32 bytes. */
export function privateKeyFromRaw(raw: Uint8Array): KeyObject {
  if (raw.length !== KEY) throw new NoiseError("X25519 私钥须为 32 字节");
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
}

/** The raw 32 bytes of an X25519 key's public half. */
export function rawPublicKey(key: KeyObject): Buffer {
  if (key.asymmetricKeyType !== "x25519") throw new NoiseError("密钥不是 X25519");
  return createPublicKey(key).export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length);
}

/** The start of a raw public key's SHA-256, grouped for a person to compare by eye. */
export function keyFingerprint(raw: Uint8Array): string {
  const digest = createHash("sha256").update(raw).digest("hex");
  return [0, 4, 8, 12].map((start) => digest.slice(start, start + 4)).join("-");
}

function dh(privateKey: KeyObject, raw: Buffer): Buffer {
  if (raw.length !== KEY) throw new NoiseError("对方的公钥长度不对");
  const publicKey = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
  try {
    return diffieHellman({ privateKey, publicKey });
  } catch (error) {
    // A low-order point gives an all-zero secret, which OpenSSL refuses: the peer sent a bad key.
    throw new NoiseError("对方的公钥不可用", { cause: error });
  }
}

const sha256 = (...parts: Buffer[]) => createHash("sha256").update(Buffer.concat(parts)).digest();
const hmac = (key: Buffer, ...parts: Buffer[]) =>
  createHmac("sha256", key).update(Buffer.concat(parts)).digest();

/** Noise's HKDF with two outputs. */
function hkdf(chainingKey: Buffer, input: Buffer): [Buffer, Buffer] {
  const temp = hmac(chainingKey, input);
  const first = hmac(temp, Buffer.from([1]));
  return [first, hmac(temp, first, Buffer.from([2]))];
}

/**
 * One direction's key and nonce. The nonce counts up from zero and is never
 * reused; a cipher that has used every nonce refuses to go on rather than wrap.
 */
export class CipherState {
  private nonce = 0n;
  constructor(private readonly key: Buffer) {}

  private nextNonce(): Buffer {
    // 2^64-1 is reserved by Noise.
    if (this.nonce >= 0xffffffffffffffffn) throw new NoiseError("这条连接的加密计数已用完");
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(this.nonce, 4);
    this.nonce += 1n;
    return iv;
  }

  encrypt(plaintext: Buffer, ad: Buffer = Buffer.alloc(0)): Buffer {
    const cipher = createCipheriv("aes-256-gcm", this.key, this.nextNonce());
    cipher.setAAD(ad);
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }

  decrypt(ciphertext: Buffer, ad: Buffer = Buffer.alloc(0)): Buffer {
    if (ciphertext.length < TAG) throw new NoiseError("密文太短");
    // The nonce is spent even when the message is bad: the link closes on any failure anyway.
    const decipher = createDecipheriv("aes-256-gcm", this.key, this.nextNonce());
    decipher.setAAD(ad);
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG));
    try {
      return Buffer.concat([
        decipher.update(ciphertext.subarray(0, ciphertext.length - TAG)),
        decipher.final()
      ]);
    } catch (error) {
      throw new NoiseError("消息解不开：密钥不对或内容被改过", { cause: error });
    }
  }
}

/** What a finished handshake gives each side. */
export interface Transport {
  send: CipherState;
  receive: CipherState;
  /** The handshake hash, the same on both sides; it names this session. */
  hash: Buffer;
  /** The other side's static public key. */
  remoteStatic: Buffer;
}

interface HandshakeOptions {
  prologue: Buffer;
  /** This side's static private key. */
  staticKey: KeyObject;
  /** A fixed ephemeral key, only for checking against published test vectors. */
  ephemeralKey?: KeyObject;
}

/**
 * The IK handshake: two messages, `-> e, es, s, ss` then `<- e, ee, se`. Each
 * object runs one handshake once, in order; any failure leaves it unusable.
 */
abstract class Handshake {
  private h: Buffer;
  private ck: Buffer;
  private cipher: CipherState | undefined;
  protected readonly s: KeyObject;
  protected readonly sPublic: Buffer;
  protected readonly e: KeyObject;
  private readonly ePublic: Buffer;
  private step = 0;

  constructor(options: HandshakeOptions) {
    this.h = Buffer.alloc(32);
    Buffer.from(PROTOCOL_NAME).copy(this.h);
    this.ck = this.h;
    this.s = options.staticKey;
    this.sPublic = rawPublicKey(options.staticKey);
    this.e = options.ephemeralKey ?? generateKeyPairSync("x25519").privateKey;
    this.ePublic = rawPublicKey(this.e);
    this.mixHash(options.prologue);
  }

  protected mixHash(data: Buffer) {
    this.h = sha256(this.h, data);
  }

  protected mixKey(input: Buffer) {
    const [ck, key] = hkdf(this.ck, input);
    this.ck = ck;
    this.cipher = new CipherState(key);
  }

  protected encryptAndHash(plaintext: Buffer): Buffer {
    const out = this.cipher ? this.cipher.encrypt(plaintext, this.h) : plaintext;
    this.mixHash(out);
    return out;
  }

  protected decryptAndHash(ciphertext: Buffer): Buffer {
    const out = this.cipher ? this.cipher.decrypt(ciphertext, this.h) : ciphertext;
    this.mixHash(ciphertext);
    return out;
  }

  /** The `e` token on the writing side. */
  protected writeEphemeral(): Buffer {
    this.mixHash(this.ePublic);
    return this.ePublic;
  }

  /** Enter a step once; a step that throws leaves the handshake unusable. */
  protected enter(expected: number) {
    if (this.step !== expected) throw new NoiseError("握手步骤顺序不对");
    this.step = -1;
  }

  protected finished(next: number) {
    this.step = next;
  }

  protected split(initiator: boolean, remoteStatic: Buffer): Transport {
    const [first, second] = hkdf(this.ck, Buffer.alloc(0));
    return {
      send: new CipherState(initiator ? first : second),
      receive: new CipherState(initiator ? second : first),
      hash: this.h,
      remoteStatic
    };
  }
}

/** The device's side: it knows the Agent's static key before it starts. */
export class Initiator extends Handshake {
  private readonly rs: Buffer;

  constructor(options: HandshakeOptions & { remoteStatic: Buffer }) {
    super(options);
    if (options.remoteStatic.length !== KEY) throw new NoiseError("对方的公钥长度不对");
    this.rs = options.remoteStatic;
    this.mixHash(this.rs);
  }

  /** `-> e, es, s, ss` with the payload. */
  writeFirst(payload: Buffer): Buffer {
    this.enter(0);
    const e = this.writeEphemeral();
    this.mixKey(dh(this.e, this.rs));
    const s = this.encryptAndHash(this.sPublic);
    this.mixKey(dh(this.s, this.rs));
    const out = Buffer.concat([e, s, this.encryptAndHash(payload)]);
    this.finished(1);
    return out;
  }

  /** `<- e, ee, se`: the reply's payload and the session keys. */
  readSecond(message: Buffer): { payload: Buffer; transport: Transport } {
    this.enter(1);
    if (message.length < KEY + TAG) throw new NoiseError("握手回复太短");
    const re = message.subarray(0, KEY);
    this.mixHash(re);
    this.mixKey(dh(this.e, re));
    this.mixKey(dh(this.s, re));
    const payload = this.decryptAndHash(message.subarray(KEY));
    return { payload, transport: this.split(true, this.rs) };
  }
}

/** The Agent's side: it learns who is connecting from the first message. */
export class Responder extends Handshake {
  private peer: { re: Buffer; rs: Buffer } | undefined;

  constructor(options: HandshakeOptions) {
    super(options);
    this.mixHash(this.sPublic);
  }

  /** `-> e, es, s, ss`: the device's static key and its payload. */
  readFirst(message: Buffer): { remoteStatic: Buffer; payload: Buffer } {
    this.enter(0);
    if (message.length < KEY + KEY + TAG + TAG) throw new NoiseError("握手消息太短");
    const re = message.subarray(0, KEY);
    this.mixHash(re);
    this.mixKey(dh(this.s, re));
    const rs = this.decryptAndHash(message.subarray(KEY, KEY + KEY + TAG));
    this.mixKey(dh(this.s, rs));
    const payload = this.decryptAndHash(message.subarray(KEY + KEY + TAG));
    this.peer = { re, rs };
    this.finished(1);
    return { remoteStatic: rs, payload };
  }

  /** `<- e, ee, se` with the payload, and the session keys. */
  writeSecond(payload: Buffer): { message: Buffer; transport: Transport } {
    this.enter(1);
    if (!this.peer) throw new NoiseError("握手步骤顺序不对");
    const { re, rs } = this.peer;
    const e = this.writeEphemeral();
    this.mixKey(dh(this.e, re));
    this.mixKey(dh(this.e, rs));
    const message = Buffer.concat([e, this.encryptAndHash(payload)]);
    return { message, transport: this.split(false, rs) };
  }
}
