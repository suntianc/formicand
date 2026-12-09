import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AgentIdentity } from "./identity.js";
import type { TailscaleName } from "./tailscale.js";

export const PAIRING_MINUTES = 5;

function safeEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** What `pair` and the pairing window show. */
export interface PairingOffer {
  /** The pairing code a device scans or pastes. */
  code: string;
  fingerprint: string;
  expiresAt: string;
  /** The tailnet name inside the code, or why there is none. */
  host: TailscaleName;
}

/**
 * Pairing codes. A code carries the Agent's public key, for the device to pin;
 * a token valid a few minutes, which proves the device saw this code; and the
 * machine's tailnet name, where the device finds the Agent. A new code
 * replaces the previous one, and a token is good for one pairing.
 */
export class PairingCodes {
  private current: { token: string; expires: number } | undefined;

  /** A new code; `port` is where devices connect, absent when the Agent could not listen. */
  issue(
    identity: AgentIdentity,
    host: TailscaleName,
    port: number | undefined,
    now = Date.now()
  ): PairingOffer {
    const token = randomBytes(16).toString("base64url");
    const expires = now + PAIRING_MINUTES * 60_000;
    this.current = { token, expires };
    const code = new URL("formicand-agent://pair");
    code.searchParams.set("v", "1");
    code.searchParams.set("k", identity.publicKey);
    code.searchParams.set("t", token);
    if ("name" in host) code.searchParams.set("h", host.name);
    if (port !== undefined) code.searchParams.set("p", String(port));
    return {
      code: code.href,
      fingerprint: identity.fingerprint,
      expiresAt: new Date(expires).toISOString(),
      host
    };
  }

  /** Whether a device brought the current token in time; a token is used up by its first success. */
  accept(token: string, now = Date.now()): boolean {
    if (!this.current || now >= this.current.expires || !safeEqual(token, this.current.token)) return false;
    this.current = undefined;
    return true;
  }
}
