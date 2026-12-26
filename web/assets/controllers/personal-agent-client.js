/**
 * The page's way to the paired personal Agent. Pairing and the device key
 * stay with the desktop host behind `formicandDesktop.personalAgent`; the
 * Agent's own routes are asked at `/personal-agent/…` on this page's origin,
 * carrying the window's nonce, and the host forwards them over the link.
 */
export const PERSONAL_AGENT_PREFIX = "/personal-agent";

/**
 * The version of the Agent's routes this page speaks; equal to `AGENT_API` in
 * src/kit/link/api.ts. An Agent on another version is only asked `/status`
 * and `/update`, which keep their shape, so the older side can be upgraded.
 */
export const CLIENT_API = 1;

/**
 * Which side has to be upgraded before this page can work with the Agent:
 * "agent" when it is older than this page, "client" when it is newer, null
 * when they match.
 */
export function upgradeNeeded(agentStatus) {
  const api = agentStatus?.api;
  if (api === CLIENT_API) return null;
  return typeof api === "number" && api > CLIENT_API ? "client" : "agent";
}

/** Whether the Agent offers a feature (see `AGENT_FEATURES` in src/kit/link/api.ts). */
export function agentOffers(agentStatus, feature) {
  return Array.isArray(agentStatus?.features) && agentStatus.features.includes(feature);
}

/** The most of a file one upload request carries; equal to the Agent's `UPLOAD_CHUNK_BYTES`. */
export const UPLOAD_CHUNK_BYTES = 1024 * 1024;
/** The largest file the Agent takes; equal to its `MAX_UPLOAD_BYTES`. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

const IPC_PREFIX = /^Error invoking remote method '[^']+': (?:Error: )?/;

/** An Agent or host refusal, with the status a caller can act on. */
export class PersonalAgentError extends Error {
  constructor(message, { status, field } = {}) {
    super(message);
    this.name = "PersonalAgentError";
    this.status = status;
    this.field = field;
  }
}

async function host(call) {
  try {
    return await call();
  } catch (error) {
    throw new PersonalAgentError(String(error?.message ?? error).replace(IPC_PREFIX, ""));
  }
}

/** Throw the refusal a reply carries: the Agent's or the host's reason, else its status. */
async function refused(response) {
  const text = await response.text();
  let value = null;
  try {
    value = JSON.parse(text);
    // eslint-disable-next-line no-restricted-syntax -- a refusal that is not JSON is reported by its status
  } catch {
    value = null;
  }
  throw new PersonalAgentError(
    typeof value?.error === "string" ? value.error : `Queen 返回了 ${response.status}`,
    { status: response.status, field: value?.field }
  );
}

export function createPersonalAgentClient({
  bridge = window.formicandDesktop?.personalAgent,
  nonce = window.formicandDesktop?.transportNonce,
  fetchImpl = (...args) => fetch(...args)
} = {}) {
  let fingerprint;
  const headers = (extra = {}, target = fingerprint) => ({
    "x-formicand-desktop-nonce": nonce,
    ...(target ? { "x-formicand-agent": target } : {}),
    ...extra
  });

  async function request(path, { method = "GET", body, signal } = {}) {
    const response = await fetchImpl(`${PERSONAL_AGENT_PREFIX}${path}`, {
      method,
      headers: headers(body === undefined ? {} : { "content-type": "application/json" }),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal
    });
    if (!response.ok) await refused(response);
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  /**
   * Hand the Agent one file for a message to carry, in pieces of at most
   * `UPLOAD_CHUNK_BYTES` (the link drops a request whose body piles up);
   * answers where it was kept. `onProgress` hears the bytes sent so far.
   */
  async function upload(file, { signal, onProgress = () => {} } = {}) {
    const target = fingerprint;
    let kept = null;
    for (let offset = 0; offset === 0 || offset < file.size; offset += UPLOAD_CHUNK_BYTES) {
      signal?.throwIfAborted();
      if (target !== fingerprint) throw new PersonalAgentError("Queen 已切换，请重新选择文件");
      const query = kept
        ? `path=${encodeURIComponent(kept.path)}&offset=${offset}`
        : `name=${encodeURIComponent(file.name)}`;
      const response = await fetchImpl(`${PERSONAL_AGENT_PREFIX}/brain/files?${query}`, {
        method: "POST",
        headers: headers({ "content-type": "application/octet-stream" }, target),
        body: file.slice(offset, offset + UPLOAD_CHUNK_BYTES),
        signal
      });
      if (!response.ok) await refused(response);
      kept = await response.json();
      signal?.throwIfAborted();
      if (target !== fingerprint) throw new PersonalAgentError("Queen 已切换，请重新选择文件");
      onProgress(kept.size);
    }
    return kept;
  }

  /**
   * Follow the brain's event stream, one JSON event per line, until it ends
   * or `signal` aborts. Resolves when the stream closes; a refused stream
   * rejects with the Agent's reason.
   */
  async function follow(onEvent, { signal } = {}) {
    const response = await fetchImpl(`${PERSONAL_AGENT_PREFIX}/brain/events`, { headers: headers(), signal });
    if (!response.ok) await refused(response);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, end).trim();
          buffered = buffered.slice(end + 1);
          if (line) onEvent(JSON.parse(line));
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  return {
    /** The desktop host can pair; a plain browser page cannot. */
    available: Boolean(bridge),
    async toolImage(query) {
      const response = await fetchImpl(PERSONAL_AGENT_PREFIX + "/brain/tool-image?" + query, {
        headers: headers()
      });
      if (!response.ok) await refused(response);
      return { blob: await response.blob() };
    },
    async media(path, signal) {
      const query = new URLSearchParams({ path, raw: "1" });
      const response = await fetchImpl(PERSONAL_AGENT_PREFIX + "/brain/preview?" + query, {
        headers: headers(),
        signal
      });
      if (!response.ok) await refused(response);
      return response.blob();
    },
    bindAgent: (next) => {
      fingerprint = next;
    },
    reference: bridge?.reference ? (path) => host(() => bridge.reference(fingerprint, path)) : undefined,
    status: () => host(() => bridge.status()),
    identity: () => host(() => bridge.identity()),
    pair: (code) => host(() => bridge.pair(code)),
    local: () => host(() => bridge.local()),
    pairLocal: () => host(() => bridge.pairLocal()),
    cancelPairing: () => host(() => bridge.cancelPairing()),
    forget: () => host(() => bridge.forget()),
    reset: () => host(() => bridge.reset()),
    onPairing: (handler) => bridge?.onPairing(handler) ?? (() => {}),
    /** The owner's other computers as this one reaches them, now and whenever that changes. */
    onComputers: (handler) => bridge?.onComputers?.(handler) ?? (() => {}),
    request,
    upload,
    follow
  };
}
