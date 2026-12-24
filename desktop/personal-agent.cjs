const path = require("node:path");
const { Readable } = require("node:stream");
const { pathToFileURL } = require("node:url");

/** Requests from the main window under this path go to the paired personal Agent. */
const PERSONAL_AGENT_PREFIX = "/personal-agent";
/** Of those, the ones for another of the owner's computers, which go straight to it. */
const COMPUTER = /^\/computers\/([0-9a-f]{4}(?:-[0-9a-f]{4}){3})(\/api\/.+)$/;
const MAX_BODY = 32 * 1024 * 1024;
const REQUEST_HEADERS = [
  "accept",
  "content-type",
  "last-event-id",
  "range",
  "x-formicand-history",
  "x-formicand-detail-revision",
  "x-formicand-read-only"
];
const RESPONSE_HEADERS = ["content-type", "cache-control", "content-disposition", "content-range", "etag"];
function json(status, error, code) {
  return new Response(JSON.stringify({ error, code }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" }
  });
}

/** The system key store as the paired device keeps its key in it. */
function systemKeySeal(storage, linuxKeyring) {
  async function ready() {
    const available = await storage.isEncryptionAvailable();
    // Electron can report working encryption on Linux with a hard-coded fallback key.
    const keyring =
      !linuxKeyring ||
      ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"].includes(storage.getSelectedStorageBackend());
    if (!available || !keyring) throw new Error("系统密钥存储不可用，无法保存这台设备的密钥");
  }
  async function using(action) {
    // A keychain helper that failed earlier stays failed until it is started again.
    await storage.retry?.();
    try {
      await ready();
      return await action();
    } finally {
      await storage.release?.();
    }
  }
  return {
    open: (sealed) =>
      using(async () => {
        try {
          return await storage.decryptString(Buffer.from(sealed, "base64"));
        } catch (error) {
          if (error.code === "keychain_helper_failed")
            throw new Error("系统密钥存储暂时无法读取，请检查系统授权后重试", { cause: error });
          console.warn("这台设备的密钥已无法解密", error.message);
          return undefined;
        }
      }),
    seal: (secret) =>
      using(async () => {
        try {
          return (await storage.encryptString(secret)).toString("base64");
        } catch (error) {
          throw new Error("系统密钥存储无法保存这台设备的密钥，请检查系统授权后重试", { cause: error });
        }
      })
  };
}

/**
 * The desktop's side of a personal Agent: the paired device of
 * src/kit/link/paired-device.ts with its key kept by the system key store, and
 * the main window's requests passed over its links, to Queen or to another of
 * the owner's computers. The page never sees the key.
 */
function createPersonalAgentHost({
  userData,
  appRoot,
  storage,
  linuxKeyring = false,
  hostname,
  version,
  /** The backend that answers Queen and the other computers, with this window's session; without it the device takes no requests. */
  getBackend,
  /** Hears how the owner's other computers stand, whenever that may have changed. */
  onComputers = () => {},
  listen,
  agentHome
}) {
  const load = (name) => import(pathToFileURL(path.join(appRoot, "dist/src/kit/link", name)).href);
  let paired;
  let making;
  let closed = false;
  /** The capability package is ESM, so the device is made when it is first needed. */
  async function make() {
    const [{ createPairedDevice }, { createNodeServer }] = await Promise.all([
      load("paired-device.js"),
      load("node-server.js")
    ]);
    paired = createPairedDevice({
      file: path.join(userData, "personal-agent.json"),
      key: systemKeySeal(storage, linuxKeyring),
      hostname,
      version,
      node: getBackend && createNodeServer({ getBackend }),
      listen,
      agentHome
    });
    paired.onComputers(() => onComputers(paired.computers()));
    if (closed) paired.close();
    return paired;
  }
  const device = () => (making ??= make());
  const passed =
    (name) =>
    async (...args) =>
      (await device())[name](...args);

  return {
    start: passed("start"),
    status: passed("status"),
    reference: passed("reference"),
    identity: passed("identity"),
    pair: passed("pair"),
    local: passed("local"),
    pairLocal: passed("pairLocal"),
    cancelPairing: passed("cancelPairing"),
    forget: passed("forget"),
    reset: passed("reset"),
    computers: passed("computers"),

    /** Pass one request from the main window to the Agent or another computer, streaming the answer back. */
    async forward(request, url) {
      const target = url.pathname.slice(PERSONAL_AGENT_PREFIX.length) + url.search;
      if (!target.startsWith("/")) return json(404, "没有这个接口");
      const [, computer, asked] = COMPUTER.exec(target) ?? [];
      let reached;
      if (!computer) {
        try {
          reached = await (await device()).reached();
        } catch (error) {
          return json(502, error.message);
        }
        if (!reached) return json(409, "还没有配对 Queen");
        const expected = request.headers.get("x-formicand-agent");
        if (expected !== null && expected !== reached.fingerprint)
          return json(409, "Queen 已切换，请重新选择文件");
      }
      let body;
      if (request.method !== "GET" && request.method !== "HEAD") {
        if (Number(request.headers.get("content-length")) > MAX_BODY) return json(413, "请求内容太大");
        body = Buffer.from(await request.arrayBuffer());
        if (body.length > MAX_BODY) return json(413, "请求内容太大");
      }
      if (reached && !reached.stillCurrent()) return json(409, "Queen 已切换，请重新选择文件");
      const headers = {};
      for (const name of REQUEST_HEADERS) {
        const value = request.headers.get(name);
        if (value !== null) headers[name] = value;
      }
      const message = {
        method: request.method,
        path: asked ?? target,
        headers,
        body,
        signal: request.signal
      };
      let response;
      try {
        response = await (computer
          ? (await device()).askComputer(computer, message)
          : reached.client.exchange(message));
      } catch (error) {
        if (error.code === "computer_offline") return json(502, error.message, error.code);
        // It went out and no answer came: whoever asked cannot tell whether it was carried out.
        return json(
          502,
          `${computer ? "连不上这台电脑" : "连不上 Queen"}：${error.message}`,
          computer ? "computer_unreachable" : undefined
        );
      }
      // The answer shares the window's origin, so it is never a document that could run.
      const answer = new Headers({
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox"
      });
      for (const name of RESPONSE_HEADERS) {
        const value = response.headers[name];
        if (typeof value === "string") answer.set(name, value);
      }
      if (response.status < 200 || response.status > 599) {
        response.body.destroy();
        return json(502, `对方回了无效的状态码 ${String(response.status)}`);
      }
      if (request.method === "HEAD" || [204, 205, 304].includes(response.status)) {
        response.body.resume();
        return new Response(null, { status: response.status, headers: answer });
      }
      return new Response(Readable.toWeb(response.body), { status: response.status, headers: answer });
    },

    close() {
      closed = true;
      paired?.close();
    }
  };
}

/**
 * The protocol handler's route to the personal Agent: only a request carrying
 * the main window's capability gets through.
 */
function personalAgentRoute({ verify, forward }) {
  return (request, url) => {
    if (url.pathname !== PERSONAL_AGENT_PREFIX && !url.pathname.startsWith(`${PERSONAL_AGENT_PREFIX}/`))
      return undefined;
    if (!verify(request)) return new Response(null, { status: 403 });
    return forward(request, url);
  };
}

module.exports = { createPersonalAgentHost, personalAgentRoute, PERSONAL_AGENT_PREFIX };
