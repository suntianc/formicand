import { isIP } from "node:net";

export const PRIVATE_ADDRESS = "visit refuses localhost/private-network URLs";

/** An address that must never be read, here or by a search service on this computer's behalf. */
export class RefusedAddressError extends Error {}

/** A public HTTP(S) address with no credentials; anything on this machine or a private network is refused. */
export function validatePublicUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new RefusedAddressError("visit url must be a valid absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new RefusedAddressError("visit only supports http and https URLs");
  if (url.username || url.password) throw new RefusedAddressError("visit does not allow URL credentials");
  if (isPrivateHost(url.hostname)) throw new RefusedAddressError(PRIVATE_ADDRESS);
  return url.toString();
}

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/[[\]]/g, "").replace(/\.$/, "");
  if (
    ["localhost", "localhost.localdomain", "0.0.0.0", "::", "::1"].includes(host) ||
    host.endsWith(".localhost")
  )
    return true;
  const parts = host.split(".").map(Number);
  if (isIP(host) === 4) {
    const [a, b] = parts;
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (isIP(host) !== 6) return false;
  const groups = ipv6Groups(host);
  const embedded = (high: number, low: number) =>
    isPrivateHost(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  // IPv4 inside IPv6: compatible (::a.b.c.d, also :: and ::1) and mapped (::ffff:a.b.c.d).
  if (groups.slice(0, 5).every((group) => group === 0) && (groups[5] === 0 || groups[5] === 0xffff))
    return embedded(groups[6], groups[7]);
  // NAT64: the well-known prefix carries an IPv4 address; 64:ff9b:1::/48 is for local use.
  if (groups[0] === 0x64 && groups[1] === 0xff9b)
    return groups.slice(2, 6).some((group) => group !== 0) || embedded(groups[6], groups[7]);
  // 6to4 carries the IPv4 address of its relay.
  if (groups[0] === 0x2002) return embedded(groups[1], groups[2]);
  const first = groups[0];
  return (
    (first & 0xfe00) === 0xfc00 || // unique local
    (first & 0xffc0) === 0xfe80 || // link local
    (first & 0xffc0) === 0xfec0 || // site local, retired but still routed on some networks
    (first & 0xff00) === 0xff00 // multicast
  );
}

/** The eight 16-bit groups of an IPv6 address, with a dotted IPv4 tail and `::` expanded. */
function ipv6Groups(host: string): number[] {
  const address = host.replace(/%.*$/, "");
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  const text = dotted
    ? `${address.slice(0, dotted.index)}${((Number(dotted[1]) << 8) | Number(dotted[2])).toString(16)}:${((Number(dotted[3]) << 8) | Number(dotted[4])).toString(16)}`
    : address;
  const [head, tail = ""] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const gap = text.includes("::") ? Array<string>(8 - left.length - right.length).fill("0") : [];
  return [...left, ...gap, ...right].map((group) => Number.parseInt(group, 16));
}
