import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";
import { formatPairingCode } from "../src/kit/link/pairing-code.js";
import type { AgentIdentity } from "./identity.js";
import type { TailscaleName } from "./tailscale.js";

export const PAIRING_MINUTES = 5;

function safeEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Where a code sends devices: the machine's tailnet IPv4 address, which every
 * client resolves, as some do not resolve tailnet names; the name only when
 * Tailscale gave no IPv4 address.
 */
export function pairingHost(host: TailscaleName): string | undefined {
  if (!("name" in host)) return undefined;
  return host.addresses.find((address) => isIPv4(address)) ?? host.name;
}

/** What `pair` and the pairing window show. */
export interface PairingOffer {
  /** The pairing code a device scans or pastes. */
  code: string;
  fingerprint: string;
  expiresAt: string;
  /** The tailnet name and addresses, or why there are none. */
  host: TailscaleName;
  /** The address inside the code, absent when Tailscale gave none. */
  address?: string;
}

/**
 * Pairing codes. A code carries the Agent's public key, for the device to pin;
 * a token valid a few minutes, which proves the device saw this code; and the
 * machine's tailnet address, where the device finds the Agent. A new code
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
    const address = pairingHost(host);
    return {
      code: formatPairingCode({
        publicKey: identity.publicKey,
        token,
        ...(address === undefined ? {} : { host: address }),
        ...(port === undefined ? {} : { port })
      }),
      fingerprint: identity.fingerprint,
      expiresAt: new Date(expires).toISOString(),
      host,
      ...(address === undefined ? {} : { address })
    };
  }

  /** Whether a device brought the current token in time; a token is used up by its first success. */
  accept(token: string, now = Date.now()): boolean {
    if (!this.current || now >= this.current.expires || !safeEqual(token, this.current.token)) return false;
    this.current = undefined;
    return true;
  }
}
