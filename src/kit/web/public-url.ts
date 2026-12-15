import { isIP } from "node:net";

/** A public HTTP(S) address with no credentials; anything on this machine or a private network is refused. */
export function validatePublicUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("visit url must be a valid absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("visit only supports http and https URLs");
  if (url.username || url.password) throw new Error("visit does not allow URL credentials");
  if (isPrivateHost(url.hostname)) throw new Error("visit refuses localhost/private-network URLs");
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
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice(7);
    if (isIP(mapped) === 4) return isPrivateHost(mapped);
    const groups = mapped.split(":").map((part) => Number.parseInt(part, 16));
    if (groups.length === 2)
      return isPrivateHost(`${groups[0] >> 8}.${groups[0] & 255}.${groups[1] >> 8}.${groups[1] & 255}`);
  }
  const first = Number.parseInt(host.split(":")[0], 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}
