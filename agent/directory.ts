import type { ServerResponse } from "node:http";
import type { Directory, DirectoryEntry } from "../src/kit/link/directory.js";
import { isLoopback } from "../src/kit/link/listener.js";
import { LOOPBACK } from "../src/kit/link/client.js";
import type { Device, Devices } from "./devices.js";
import type { LinkServer } from "./link-server.js";

/**
 * The owner's other computers as one of them hears of them: who may work in
 * it and, unless it is a server, where to find them. The computers then link
 * to each other; nothing of what they say passes through here.
 */
function directoryFor(asking: Device, from: string, devices: Devices, links: LinkServer): Directory {
  const all = devices.list();
  const name = all.find(({ id }) => id === asking.id)?.name;
  const others = all.filter(({ id }) => id !== asking.id);
  // A server works in no other computer, so it only hears whose links to take.
  if (asking.kind === "server")
    return {
      computers: others
        .filter(({ kind }) => kind === undefined)
        .map(({ id, name, publicKey }) => ({ id, name, publicKey })),
      online: []
    };
  const computers = others.map(({ id, name, publicKey, kind, reach }): DirectoryEntry => {
    // One beside this Queen is found there by its neighbour, and by the others where she is.
    const host = reach && (reach.host ?? (isLoopback(from) ? LOOPBACK : links.host));
    return {
      id,
      name,
      publicKey,
      ...(kind === undefined ? {} : { kind }),
      ...(host === undefined ? {} : { host }),
      ...(reach === undefined ? {} : { port: reach.port })
    };
  });
  return {
    ...(name === undefined ? {} : { name }),
    computers,
    online: others.map(({ id }) => id).filter((id) => links.linkOf(id) !== undefined)
  };
}

/** Tell a device its directory now and whenever it changes, one JSON object per line, until it leaves. */
export function streamDirectory(
  asking: Device,
  from: string,
  devices: Devices,
  links: LinkServer,
  response: ServerResponse
) {
  response.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store"
  });
  let told: string | undefined;
  const tell = () => {
    const line = JSON.stringify(directoryFor(asking, from, devices, links));
    if (line !== told) response.write(`${line}\n`);
    told = line;
  };
  tell();
  links.on("presence", tell);
  response.once("close", () => links.off("presence", tell));
}
