const http = require("node:http");

/** The backend's routes for a paired Queen; its requests reach nothing outside them. */
const NODE_ROUTES = "/api/node/";
/** More than a job's text takes. */
const MAX_BODY = 256 * 1024;
/** Shorter than the time Queen waits, so she hears that the backend did not answer. */
const BACKEND_MS = 10_000;

/**
 * Answers what a paired Queen asks this computer over the link: `/node/…` goes
 * to the selected backend's `/api/node/…` with this window's session, and
 * anything else is refused here.
 */
function createAgentNode({ getBackend, fetchImpl = fetch, timeoutMs = BACKEND_MS }) {
  const send = (response, status, body) => {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    response.end(body);
  };
  const refuse = (response, status, error) => send(response, status, JSON.stringify({ error }));

  /** What was sent, or undefined when it is too long. */
  async function readBody(request) {
    // Refused unread: giving up part way would drop the stream the answer goes out on.
    if (Number(request.headers["content-length"]) > MAX_BODY) return undefined;
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY) return undefined;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async function answer(request, response) {
    const path = String(request.url);
    const backend = getBackend();
    if (!backend) return refuse(response, 503, "这台电脑的 Formicand 还没有准备好");
    const target = path.startsWith("/node/") ? new URL(`/api${path}`, backend.url) : undefined;
    // Checked once parsed, as `..` in a path is resolved by then.
    if (!target?.pathname.startsWith(NODE_ROUTES)) return refuse(response, 404, "没有这个接口");
    const { method } = request;
    if (method !== "GET" && method !== "POST") return refuse(response, 405, "没有这个接口");
    const body = method === "POST" ? await readBody(request) : undefined;
    if (method === "POST" && !body) return refuse(response, 413, "内容太长");
    let reply;
    try {
      const answered = await fetchImpl(target, {
        method,
        body,
        headers: {
          "x-formicand-token": backend.token,
          ...(body ? { "content-type": "application/json" } : {})
        },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs)
      });
      reply = { status: answered.status, body: await answered.text() };
    } catch (error) {
      return refuse(
        response,
        502,
        error.name === "TimeoutError"
          ? "这台电脑的 Formicand 没有及时回应"
          : "没能连上这台电脑的 Formicand 后台"
      );
    }
    send(response, reply.status, reply.body);
  }

  // Never listens: only streams of the encrypted link are handed to it.
  const server = http.createServer((request, response) => {
    answer(request, response).catch((error) => {
      console.warn("回应 Queen 的请求失败", error.message);
      if (response.headersSent) response.destroy();
      else refuse(response, 500, "这台电脑的 Formicand 出错了");
    });
  });
  return {
    serve: (stream) => server.emit("connection", stream),
    close: () => server.closeAllConnections()
  };
}

module.exports = { createAgentNode };
