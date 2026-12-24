import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fixtureFetch } from "../test/fixtures/backend-credentials.mjs";
import { AGENT_API, AGENT_FEATURES } from "../dist/src/kit/link/api.js";

/** This window's own computer in a fixture Queen's list. */
export const HERE = "aaaa-0000-0000-0001";
export const OFFICE = "bbbb-0000-0000-0002";
export const HOME = "cccc-0000-0000-0003";
export const STUDIO = "dddd-0000-0000-0004";

/**
 * A page whose computer is paired with a Queen that knows more of them.
 *
 * Queen, the desktop host and its links are played by a local server: her
 * event stream names the devices, the host says which computers it reaches,
 * and `/computers/<id>/api/…` goes to that computer's real backend, streamed
 * both ways as the host does. The page is the product's own.
 */
export async function pairComputers(
  page,
  {
    name = "MacBook Pro",
    others,
    features = AGENT_FEATURES,
    /** What she holds: the conversation so far, the jobs she sent and the files she made. */
    history = [],
    jobs = [],
    outputs = [],
    /** What Maestro last said in a job, by its id. */
    replies = {}
  }
) {
  let ownName = name;
  const computers = new Map(others.map((computer) => [computer.id, { online: true, ...computer }]));
  const streams = new Set();
  let reachable = true;
  const devices = () => [
    { id: HERE, name: ownName, online: true, pairedAt: "2026-12-20T08:00:00.000Z" },
    ...[...computers.values()].map(({ id, name: label, online }) => ({
      id,
      name: label,
      online,
      pairedAt: "2026-12-20T09:00:00.000Z"
    }))
  ];
  /** What the desktop host says of them; one that is online but not `controllable` is too old. */
  const reached = () => ({
    known: true,
    id: HERE,
    name: ownName,
    others: [...computers.values()].map(({ id, name: label, online, controllable = online, problem }) => ({
      id,
      name: label,
      online,
      controllable,
      ...(online && !controllable ? { problem: problem ?? "outdated" } : {})
    }))
  });
  const say = (stream, event) => stream.write(`${JSON.stringify(event)}\n`);
  const json = (outgoing, value, status = 200) => {
    outgoing.writeHead(status, { "content-type": "application/json" });
    outgoing.end(JSON.stringify(value));
  };

  async function answer(incoming, outgoing) {
    const url = new URL(incoming.url, "http://127.0.0.1");
    const path = url.pathname.slice("/personal-agent".length);
    const [, id, api] = /^\/computers\/([^/]+)(\/api\/.+)$/.exec(path) ?? [];
    // What is asked of another computer does not pass through her.
    if (!reachable && !id) return json(outgoing, { error: "连不上 Queen" }, 502);
    if (path === "/status")
      return json(outgoing, { api: AGENT_API, version: "0.1.0", features: [...features] });
    if (path === "/brain/events") {
      outgoing.writeHead(200, { "content-type": "application/x-ndjson" });
      streams.add(outgoing);
      outgoing.on("close", () => streams.delete(outgoing));
      say(outgoing, { type: "state", state: "ready", busy: false });
      say(outgoing, { type: "jobs", jobs });
      say(outgoing, { type: "outputs", outputs });
      return say(outgoing, { type: "devices", devices: devices() });
    }
    if (path === "/brain/history") return json(outgoing, { events: history });
    const job = /^\/jobs\/([^/]+)\/reply$/.exec(path)?.[1];
    if (job) return json(outgoing, { reply: await replies[job] });
    if (path === "/brain/preview")
      return json(outgoing, { type: "text", text: `读到 ${url.searchParams.get("path")}`, lines: 1 });
    if (path === "/profile") return json(outgoing, { avatar: "queen", instructions: "" });
    if (path === "/devices") return json(outgoing, { devices: devices() });
    if (path === "/search") return json(outgoing, { enabled: false, services: [] });
    if (path === "/memory") return json(outgoing, { limit: 80, memories: [] });
    if (path === "/model") return json(outgoing, { model: null });
    if (path === "/model/thinking") return json(outgoing, { level: "medium", levels: ["medium"] });
    if (path === "/proposals") return json(outgoing, { proposals: [] });
    const renamed = /^\/devices\/([^/]+)\/name$/.exec(path)?.[1];
    if (renamed && incoming.method === "PUT") {
      const { name: to } = JSON.parse(Buffer.concat(await incoming.toArray()).toString());
      if (renamed === HERE) ownName = to;
      else computers.get(renamed).name = to;
      announce();
      return json(outgoing, { device: { id: renamed, name: to } });
    }
    const measured = /^\/devices\/([^/]+)\/resources$/.exec(path);
    if (measured) return json(outgoing, { system: computers.get(measured[1])?.system ?? "macos" });
    if (!id) return json(outgoing, { error: "没有这个地址" }, 404);
    const computer = computers.get(id);
    if (!computer?.online) return json(outgoing, { error: "这台电脑不在线", code: "computer_offline" }, 502);
    if (computer.trouble === "silent") return;
    if (computer.trouble === "lost")
      return json(outgoing, { error: "连不上这台电脑", code: "computer_unreachable" }, 502);
    const headers = Object.fromEntries(
      Object.entries(incoming.headers).filter(([header]) =>
        /^(accept|content-type|if-none-match|last-event-id|x-formicand-(?!desktop-nonce|token|agent))/.test(
          header
        )
      )
    );
    const stopped = new AbortController();
    outgoing.on("close", () => stopped.abort());
    const response = await fixtureFetch(`${computer.dashboard.base}${api}${url.search}`, {
      method: incoming.method,
      headers,
      signal: stopped.signal,
      ...(["GET", "HEAD"].includes(incoming.method) ? {} : { body: Readable.toWeb(incoming), duplex: "half" })
    });
    outgoing.writeHead(
      response.status,
      Object.fromEntries(
        [...response.headers].filter(
          ([header]) =>
            !/^(content-encoding|content-length|connection|keep-alive|transfer-encoding)$/.test(header)
        )
      )
    );
    if (!response.body) return outgoing.end();
    await pipeline(Readable.fromWeb(response.body), outgoing);
  }

  const server = createServer((incoming, outgoing) => {
    answer(incoming, outgoing).catch((error) => {
      // The page dropping a request it no longer wants is not a failure.
      if (!incoming.destroyed && !outgoing.destroyed) console.error("[fixture queen]", error);
      outgoing.destroy();
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  // Chromium asks before a page reaches a loopback port; the desktop's protocol handler needs no such step.
  await page.context().grantPermissions(["local-network-access"]);
  await page.route("**/personal-agent/**", (route) => {
    const url = new URL(route.request().url());
    return route.continue({ url: `http://127.0.0.1:${port}${url.pathname}${url.search}` });
  });
  await page.exposeFunction("fixtureComputers", reached);
  await page.addInitScript((fingerprint) => {
    window.notices = [];
    window.formicandDesktop = {
      ...window.formicandDesktop,
      notify: async (notice) => Boolean(window.notices.push(notice)),
      setAttention: async ({ count }) => void (window.badge = count),
      onOpenTask: (handler) => (window.openNotice = handler),
      openProjectDirectory: async () => "opened",
      chooseAttachmentReferences: async () => [],
      referenceAttachment: async () => {
        throw new Error("only this computer's backend can read a file where it is");
      },
      personalAgent: {
        status: async () => ({
          agent: { fingerprint: "queen", host: "100.64.0.9", connected: true },
          device: { fingerprint }
        }),
        onPairing: () => () => {},
        onComputers: (handler) => {
          window.computersMoved = () => window.fixtureComputers().then(handler);
          void window.computersMoved();
          return () => {};
        }
      }
    };
  }, HERE);
  const announce = () => {
    for (const stream of streams) say(stream, { type: "devices", devices: devices() });
    // A page being left hears nothing, and the next one asks for itself.
    page.evaluate(() => window.computersMoved?.()).catch(() => {});
  };
  return {
    /**
     * Change how a computer stands, and tell the page. `trouble` is how
     * asking it goes wrong: `silent` never answers, `lost` breaks off on the way.
     */
    set(id, patch) {
      computers.set(id, { ...computers.get(id), ...patch });
      announce();
    },
    /** An event of hers, as it happens. */
    say(event) {
      for (const stream of streams) say(stream, event);
    },
    remove(id) {
      computers.delete(id);
      announce();
    },
    /** Queen herself goes away, or comes back; the computers stay linked. */
    reach(value) {
      reachable = value;
      if (!value) for (const stream of streams) stream.destroy();
    },
    close() {
      server.closeAllConnections();
      server.close();
    }
  };
}
