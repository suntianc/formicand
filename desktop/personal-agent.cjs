const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { randomBytes, randomUUID } = require("node:crypto");
const { Readable } = require("node:stream");
const { setTimeout: delay } = require("node:timers/promises");
const { pathToFileURL } = require("node:url");

/** Requests from the main window under this path go to the paired personal Agent. */
const PERSONAL_AGENT_PREFIX = "/personal-agent";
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
const MAX_CODE = 4096;
/** How long the Agent on this machine has to say it runs, before the pairing dialog opens. */
const LOCAL_STATUS_MS = 1000;
/** Adding this device may first wait for the owner to let the Agent read its key from the keychain. */
const LOCAL_JOIN_MS = 60_000;

/** How long unpairing waits for the Agent to hear it before the rest is left to the background. */
const LEAVE_MS = 3000;
/** How soon an Agent that has not heard it is tried again; each failure doubles the wait. */
const LEAVE_RETRY_MS = 1000;
const MAX_LEAVE_RETRY_MS = 60_000;

const UNUSABLE = "personal_agent_record_unusable";
/** A record or key that cannot be used again; `reset` sets it aside so the device can pair afresh. */
const unusable = (message) =>
  Object.assign(new Error(`${message}，请重置这台设备的配对后重新配对`), { code: UNUSABLE });

function json(status, error, code) {
  return new Response(JSON.stringify({ error, code }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" }
  });
}

function validRecord(value) {
  const text = (item) => typeof item === "string" && item.length > 0 && item.length <= 512;
  if (value?.version !== 1) return false;
  if (
    value.device !== undefined &&
    !(text(value.device.publicKey) && text(value.device.fingerprint) && text(value.device.ciphertext))
  )
    return false;
  const { agent, leaving = [] } = value;
  const validAgent = (agent) =>
    value.device !== undefined &&
    text(agent?.publicKey) &&
    text(agent.fingerprint) &&
    (agent.host === null || text(agent.host)) &&
    Number.isInteger(agent.port) &&
    agent.port > 0 &&
    agent.port < 65536 &&
    text(agent.pairedAt);
  return (agent === undefined || validAgent(agent)) && Array.isArray(leaving) && leaving.every(validAgent);
}

/** A pairing record in which these are the Agents still to be told that this device left. */
const withLeaving = ({ leaving: _leaving, ...record }, leaving) =>
  leaving.length ? { ...record, leaving } : record;
const without = (agents = [], { publicKey }) => agents.filter((agent) => agent.publicKey !== publicKey);

/**
 * The desktop's side of a personal Agent: this device's key, kept encrypted by
 * the system key store; the Agent it paired with; and the link that carries the
 * main window's requests to it. The page never sees the key.
 */
function createPersonalAgentHost({
  userData,
  appRoot,
  storage,
  linuxKeyring = false,
  hostname = os.hostname,
  /** The Formicand version, which Queen hears with this device's name. */
  version,
  /** Answers what the Agent asks this computer (see agent-node.cjs); without it the device takes no requests. */
  node,
  /** The data home of the personal Agent on this machine; by default where it keeps it for this user. */
  agentHome
}) {
  const file = path.join(userData, "personal-agent.json");
  let modules;
  const kit = async () => {
    if (!modules) {
      const load = (name) => import(pathToFileURL(path.join(appRoot, "dist/src/kit/link", name)).href);
      const loaded = await Promise.all(
        ["client.js", "link.js", "local.js", "noise.js", "pairing-code.js"].map(load)
      );
      modules = Object.assign({}, ...loaded);
    }
    return modules;
  };
  let queue = Promise.resolve();
  const serial = (action) => {
    // eslint-disable-next-line no-restricted-syntax -- queue holds the previous operation whose rejection was already returned to its own caller; the queue only orders access
    const next = queue.catch(() => {}).then(action);
    queue = next;
    return next;
  };
  let deviceKey;
  let client;
  const peer = new WeakMap();
  let pairing;
  /** Why the Agent last ended the link itself, as when it removed this device. */
  let closedReason;
  /** The Agents being told that this device left, by public key. */
  const goodbyes = new Map();
  let closed = false;

  async function read() {
    let raw;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { version: 1 };
      throw new Error("personal Agent 的配对记录无法读取", { cause: error });
    }
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      throw unusable("personal Agent 的配对记录已损坏");
    }
    if (!validRecord(value)) throw unusable("personal Agent 的配对记录格式无效");
    return value;
  }

  async function write(value) {
    await fs.mkdir(userData, { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp-${randomUUID()}`;
    try {
      await fs.writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  async function encryptionAvailable() {
    const available = await storage.isEncryptionAvailable();
    // Electron can report working encryption on Linux with a hard-coded fallback key.
    const keyring =
      !linuxKeyring ||
      ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"].includes(storage.getSelectedStorageBackend());
    if (!available || !keyring) throw new Error("系统密钥存储不可用，无法保存这台设备的密钥");
  }

  /** This device's key, made on first use. Runs inside `serial`. */
  async function ensureDevice() {
    if (deviceKey) return deviceKey;
    const k = await kit();
    const record = await read();
    // A keychain helper that failed earlier stays failed until it is started again.
    await storage.retry?.();
    if (record.device) {
      let raw;
      try {
        await encryptionAvailable();
        try {
          raw = Buffer.from(
            await storage.decryptString(Buffer.from(record.device.ciphertext, "base64")),
            "base64url"
          );
        } catch (error) {
          if (error.code === "keychain_helper_failed")
            throw new Error("系统密钥存储暂时无法读取，请检查系统授权后重试", { cause: error });
          throw unusable("这台设备的密钥已无法解密");
        }
      } finally {
        await storage.release?.();
      }
      const privateKey = k.privateKeyFromRaw(raw);
      if (k.keyFingerprint(k.rawPublicKey(privateKey)) !== record.device.fingerprint)
        throw unusable("这台设备的密钥和配对记录不符");
      deviceKey = { privateKey, fingerprint: record.device.fingerprint };
      return deviceKey;
    }
    const raw = randomBytes(32);
    const privateKey = k.privateKeyFromRaw(raw);
    const publicKey = k.rawPublicKey(privateKey);
    let ciphertext;
    try {
      await encryptionAvailable();
      try {
        ciphertext = (await storage.encryptString(raw.toString("base64url"))).toString("base64");
      } catch (error) {
        throw new Error("系统密钥存储无法保存这台设备的密钥，请检查系统授权后重试", { cause: error });
      }
    } finally {
      await storage.release?.();
    }
    record.device = {
      publicKey: publicKey.toString("base64url"),
      fingerprint: k.keyFingerprint(publicKey),
      ciphertext
    };
    await write(record);
    deviceKey = { privateKey, fingerprint: record.device.fingerprint };
    return deviceKey;
  }

  async function localHome() {
    return agentHome ?? (await kit()).agentHome(process.env);
  }

  /**
   * One request to the Agent on this machine through its local channel, which
   * only this user can open; undefined when no Agent answers there.
   */
  async function localRequest(path, signal, method = "GET", body) {
    const k = await kit();
    const address = k.controlAddress(await localHome());
    let answer;
    try {
      answer = await k.controlExchange(address, path, method, body, signal);
    } catch (error) {
      // Not running, or a channel this user may not open (another user's Agent).
      if (error instanceof k.AgentNotRunningError || ["EACCES", "EPERM"].includes(error.code))
        return undefined;
      if (signal.reason?.name === "TimeoutError")
        throw new Error("本机的 personal Agent 没有回应", { cause: error });
      throw error;
    }
    let value;
    try {
      value = JSON.parse(answer.text);
    } catch {
      throw new Error(`本机的 personal Agent 返回了无法识别的内容（${String(answer.status)}）`);
    }
    if (answer.status !== 200)
      throw new Error(
        typeof value?.error === "string" ? value.error : `本机的 personal Agent 返回 ${String(answer.status)}`
      );
    return value;
  }

  /**
   * The Agent writes its key and port into its own data home as it adds this
   * device. Another user can create the named pipe first on Windows, but cannot
   * write there, so an answer that differs is not this user's Agent.
   */
  async function matchesLocalJoin(publicKey, port) {
    const k = await kit();
    let written;
    try {
      written = JSON.parse(await fs.readFile(k.localJoinFile(await localHome()), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    return written?.publicKey === publicKey && written?.port === port;
  }

  async function canReference(agent) {
    if (!agent || agent.host !== null) return false;
    try {
      return await matchesLocalJoin(agent.publicKey, agent.port);
    } catch (error) {
      if (!["EACCES", "EPERM"].includes(error.code)) throw error;
      return false;
    }
  }

  /** How this device introduces itself to an Agent. */
  const self = async () => ({
    name: (await kit()).deviceName(hostname()),
    ...(version === undefined ? {} : { version }),
    ...(node ? { serve: node.serve } : {})
  });

  const addressOf = (agent, k) => ({
    host: agent.host ?? k.LOOPBACK,
    port: agent.port,
    agentKey: Buffer.from(agent.publicKey, "base64url")
  });

  /** Ask an Agent to remove this device; whether it is gone there. Fails when the Agent cannot be reached. */
  async function removedBy(agent, { privateKey, fingerprint }, signal) {
    const k = await kit();
    // It only takes its leave, so it answers nothing the Agent may ask.
    const leaving = new k.AgentClient(addressOf(agent, k), privateKey, { name: k.deviceName(hostname()) });
    const stopped = new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    try {
      signal.throwIfAborted();
      await Promise.race([leaving.connect(), stopped]);
      // Once asked, its answer is waited for: a pairing made after this must not be undone by it.
      const response = await leaving.exchange({
        method: "DELETE",
        path: `/devices/${encodeURIComponent(fingerprint)}`,
        signal: AbortSignal.timeout(LEAVE_MS)
      });
      response.body.resume();
      return response.status < 300 || response.status === 404;
    } catch (error) {
      // An Agent that speaks the same version turns away only a device it does not know.
      if (error instanceof k.LinkRefusedError && error.version === k.LINK_VERSION) return true;
      throw error;
    } finally {
      leaving.close();
    }
  }

  /**
   * Tell an Agent that this device left, again and again until it has heard and
   * that is written down. `tried` hears how each try went. Only a record or key
   * that can no longer be used ends it, as this device cannot prove itself then.
   */
  async function tell(agent, signal, tried) {
    for (let wait = LEAVE_RETRY_MS; !signal.aborted; wait = Math.min(wait * 2, MAX_LEAVE_RETRY_MS)) {
      try {
        const key = await serial(ensureDevice);
        // eslint-disable-next-line no-restricted-syntax -- an Agent that is off now is asked again below, until it answers
        if (await removedBy(agent, key, signal).catch(() => false)) {
          await serial(async () => {
            const record = await read();
            await write(withLeaving(record, without(record.leaving, agent)));
          });
          tried(true);
          return;
        }
      } catch (error) {
        if (error.code === UNUSABLE) throw error;
        // The key store may still be locked, or the disk full.
        console.warn("还没能告诉 Queen 这台设备已取消配对，稍后再试", error.message);
      }
      tried(false);
      // eslint-disable-next-line no-restricted-syntax -- the wait only fails when it is cut short, which ends the loop
      await delay(wait, undefined, { signal, ref: false }).catch(() => {});
    }
  }

  /** Have an Agent told in the background; settles with whether it heard at the first try. */
  function sayGoodbye(agent) {
    const under = goodbyes.get(agent.publicKey);
    if (under) return under.first;
    const controller = new AbortController();
    const { promise: first, resolve: tried } = Promise.withResolvers();
    const goodbye = { first, stop: () => controller.abort() };
    goodbyes.set(agent.publicKey, goodbye);
    goodbye.over = tell(agent, controller.signal, tried)
      .catch((error) => console.warn("没法告诉 Queen 这台设备已取消配对", error.message))
      .finally(() => {
        tried(false);
        goodbyes.delete(agent.publicKey);
      });
    return first;
  }

  /** Until this device has paired: it may be with an Agent it was leaving, which must not hear that now. */
  async function holdGoodbyes() {
    const held = [...goodbyes.values()];
    for (const goodbye of held) goodbye.stop();
    await Promise.all(held.map(({ over }) => over));
  }

  /** Tell every Agent that has not heard yet, as after a start or a pairing. */
  async function sayGoodbyes() {
    try {
      const { agent, leaving = [] } = await serial(read);
      // A pairing under way may be with one of them; this is called again when it is over.
      if (closed || pairing) return;
      // An older version may have paired with one of them again.
      for (const left of agent ? without(leaving, agent) : leaving) void sayGoodbye(left);
    } catch (error) {
      console.warn("没能读取要告诉的 Queen", error.message);
    }
  }

  /** Keep a newly paired Agent, unless forgetting or resetting came in meanwhile. */
  async function keep(next, agent, controller) {
    try {
      await serial(async () => {
        // Forgetting or resetting while the owner answered wins over the answer.
        controller.signal.throwIfAborted();
        const { agent: before, ...record } = await read();
        // The one paired with until now has this device on its list as well.
        const left = without([...(record.leaving ?? []), ...(before ? [before] : [])], agent);
        await write(withLeaving({ ...record, agent }, left));
      });
    } catch (error) {
      next.close();
      throw error;
    }
    client?.close();
    attach(next, agent);
    return { fingerprint: agent.fingerprint, version: next.version ?? null };
  }

  function attach(next, agent) {
    peer.set(next, agent);
    client = next;
    closedReason = undefined;
    next.on("closed", (reason) => {
      if (client === next) closedReason = reason;
    });
    // The Agent can only reach this computer while the link is up.
    next.keepConnected();
  }

  /** The client for the paired Agent, or undefined when there is none. */
  async function current() {
    if (client) return client;
    const record = await serial(read);
    if (!record.agent) return undefined;
    const k = await kit();
    const { privateKey } = await serial(ensureDevice);
    const introduced = await self();
    if (!client) {
      attach(new k.AgentClient(addressOf(record.agent, k), privateKey, introduced), record.agent);
    }
    return client;
  }

  return {
    /** Connect to the paired Agent, if any, and stay connected so it can reach this computer. */
    async start() {
      await sayGoodbyes();
      await current();
    },

    async status() {
      let record;
      try {
        record = await serial(read);
      } catch (error) {
        if (error.code !== UNUSABLE) throw error;
        return { device: null, agent: null, pairing: pairing !== undefined, problem: error.message };
      }
      return {
        device: record.device ? { fingerprint: record.device.fingerprint } : null,
        agent: record.agent
          ? {
              fingerprint: record.agent.fingerprint,
              host: record.agent.host,
              localReferences: await canReference(record.agent),
              port: record.agent.port,
              pairedAt: record.agent.pairedAt,
              version: client?.version ?? null,
              connected: client?.connected ?? false,
              closed: closedReason ?? null
            }
          : null,
        pairing: pairing !== undefined
      };
    },

    async reference(input) {
      const reached = await current();
      const agent = reached && peer.get(reached);
      if (
        !agent ||
        agent.fingerprint !== input?.fingerprint ||
        typeof input.path !== "string" ||
        !path.isAbsolute(input.path) ||
        input.path.length > 4096 ||
        input.path.includes("\0") ||
        !(await canReference(agent)) ||
        client !== reached
      )
        throw new Error("当前 Queen 无法引用本机文件");
      const kept = await localRequest("/brain/local-reference", AbortSignal.timeout(10000), "POST", {
        path: input.path,
        publicKey: agent.publicKey
      });
      if (!kept || client !== reached || !/^references\/[a-f0-9-]{36}$/.test(kept.path))
        throw new Error("Queen 已断开或已切换，请重新选择");
      return kept;
    },

    /** This device's fingerprint, for the owner to compare with what the Agent shows. */
    async identity() {
      const { fingerprint } = await serial(ensureDevice);
      return { fingerprint };
    },

    /**
     * Pair with the Agent a code names. `onPending` hears when the owner is
     * being asked, with the Agent's fingerprint to compare with the one its
     * owner sees.
     */
    async pair(text, onPending) {
      if (typeof text !== "string" || !text.trim() || text.length > MAX_CODE) throw new Error("请粘贴配对码");
      if (pairing) throw new Error("正在配对，请等这一次完成或先取消");
      const controller = new AbortController();
      pairing = controller;
      try {
        const k = await kit();
        const code = k.parsePairingCode(text);
        const { privateKey } = await serial(ensureDevice);
        await holdGoodbyes();
        const next = await k.pairDevice({
          code,
          deviceKey: privateKey,
          self: await self(),
          onPending: (expiresAt) =>
            onPending?.({ expiresAt, fingerprint: k.keyFingerprint(code.agentKey), host: code.host ?? null }),
          signal: controller.signal
        });
        const agent = {
          publicKey: code.agentKey.toString("base64url"),
          fingerprint: k.keyFingerprint(code.agentKey),
          host: code.host ?? null,
          port: code.port,
          pairedAt: new Date().toISOString()
        };
        return await keep(next, agent, controller);
      } finally {
        if (pairing === controller) pairing = undefined;
        void sayGoodbyes();
      }
    },

    /** The personal Agent running on this machine for this user, if any. */
    async local() {
      const status = await localRequest("/status", AbortSignal.timeout(LOCAL_STATUS_MS));
      // An older Agent has no way to add this device; the dialog asks for a code instead.
      if (status?.app !== "formicand-agent" || !status.features?.includes?.("local-join"))
        return { running: false };
      return { running: true, version: typeof status.version === "string" ? status.version : null };
    },

    /**
     * Pair with the Agent on this machine without a code: opening its local
     * channel already shows this is its owner, so it adds this device and
     * gives its key, and the device connects over loopback.
     */
    async pairLocal() {
      if (pairing) throw new Error("正在配对，请等这一次完成或先取消");
      const controller = new AbortController();
      pairing = controller;
      try {
        const k = await kit();
        const { privateKey } = await serial(ensureDevice);
        const introduced = await self();
        await holdGoodbyes();
        const answer = await localRequest(
          "/devices",
          AbortSignal.any([controller.signal, AbortSignal.timeout(LOCAL_JOIN_MS)]),
          "POST",
          { publicKey: k.rawPublicKey(privateKey).toString("base64url"), name: introduced.name }
        );
        if (!answer) throw new Error("这台电脑上没有在运行的 personal Agent");
        const agentKey = Buffer.from(String(answer.agent?.publicKey), "base64url");
        if (
          agentKey.length !== 32 ||
          !Number.isInteger(answer.port) ||
          answer.port <= 0 ||
          answer.port > 65535
        )
          throw new Error("本机的 personal Agent 给出的连接信息无效");
        if (!(await matchesLocalJoin(answer.agent.publicKey, answer.port)))
          throw new Error("本机通道上回应的不是这台电脑上你自己的 personal Agent");
        const next = new k.AgentClient(
          { host: k.LOOPBACK, port: answer.port, agentKey },
          privateKey,
          introduced
        );
        const stop = () => next.close();
        controller.signal.addEventListener("abort", stop, { once: true });
        try {
          // The link proves the Agent holds that key before anything is kept.
          await next.connect();
        } catch (error) {
          next.close();
          controller.signal.throwIfAborted();
          throw new Error(`连不上本机的 personal Agent：${error.message}`, { cause: error });
        } finally {
          controller.signal.removeEventListener("abort", stop);
        }
        const agent = {
          publicKey: agentKey.toString("base64url"),
          fingerprint: k.keyFingerprint(agentKey),
          host: null,
          port: answer.port,
          pairedAt: new Date().toISOString()
        };
        return await keep(next, agent, controller);
      } finally {
        if (pairing === controller) pairing = undefined;
        void sayGoodbyes();
      }
    },

    cancelPairing() {
      pairing?.abort();
    },

    /**
     * Forget the paired Agent, which is asked to remove this device as well.
     * `removed` is false when it has not heard yet, as when it is off; it is
     * told as soon as it can be reached, also after a restart.
     */
    async forget() {
      pairing?.abort();
      const left = await serial(async () => {
        const { agent, ...record } = await read();
        if (agent) await write(withLeaving(record, [...without(record.leaving, agent), agent]));
        return agent;
      });
      client?.close();
      client = undefined;
      closedReason = undefined;
      if (!left) return { removed: true };
      const removed = await Promise.race([sayGoodbye(left), delay(LEAVE_MS, false, { ref: false })]);
      return { removed };
    },

    /**
     * Start over when the record or the device key can no longer be used. The
     * record is kept beside the new one for recovery; the Agent still lists the
     * old device until its owner removes it.
     */
    async reset() {
      pairing?.abort();
      await holdGoodbyes();
      client?.close();
      client = undefined;
      closedReason = undefined;
      await serial(async () => {
        deviceKey = undefined;
        try {
          await fs.rename(file, `${file}.reset-${new Date().toISOString().replace(/[:.]/g, "-")}`);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      });
    },

    /** Pass one request from the main window to the Agent, streaming the answer back. */
    async forward(request, url) {
      const target = url.pathname.slice(PERSONAL_AGENT_PREFIX.length) + url.search;
      if (!target.startsWith("/")) return json(404, "没有这个接口");
      let reached;
      try {
        reached = await current();
      } catch (error) {
        return json(502, error.message);
      }
      if (!reached) return json(409, "还没有配对 personal Agent");
      const expected = request.headers.get("x-formicand-agent");
      if (expected !== null && expected !== peer.get(reached)?.fingerprint)
        return json(409, "Queen 已切换，请重新选择文件");
      let body;
      if (request.method !== "GET" && request.method !== "HEAD") {
        if (Number(request.headers.get("content-length")) > MAX_BODY) return json(413, "请求内容太大");
        body = Buffer.from(await request.arrayBuffer());
        if (body.length > MAX_BODY) return json(413, "请求内容太大");
      }
      if (client !== reached) return json(409, "Queen 已切换，请重新选择文件");
      const headers = {};
      for (const name of REQUEST_HEADERS) {
        const value = request.headers.get(name);
        if (value !== null) headers[name] = value;
      }
      let response;
      try {
        response = await reached.exchange({
          method: request.method,
          path: target,
          headers,
          body,
          signal: request.signal
        });
      } catch (error) {
        // It went out and no answer came: whoever asked cannot tell whether it was carried out.
        return json(502, `连不上 personal Agent：${error.message}`, "computer_unreachable");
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
        return json(502, `personal Agent 回了无效的状态码 ${String(response.status)}`);
      }
      if (request.method === "HEAD" || [204, 205, 304].includes(response.status)) {
        response.body.resume();
        return new Response(null, { status: response.status, headers: answer });
      }
      return new Response(Readable.toWeb(response.body), { status: response.status, headers: answer });
    },

    close() {
      closed = true;
      pairing?.abort();
      for (const goodbye of goodbyes.values()) goodbye.stop();
      client?.close();
      client = undefined;
      node?.close();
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
