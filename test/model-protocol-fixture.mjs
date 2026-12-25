import { createServer } from "node:http";
import { listenOnLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

/** Observe real POST arrivals within the enclosing integration test's deadline. */
export function observeModelRequests(signal) {
  const arrivals = new EventEmitter();
  const requests = [];
  return {
    requests,
    record(body) {
      requests.push(body);
      arrivals.emit("arrived");
    },
    async waitForCount(count) {
      while (requests.length < count) await once(arrivals, "arrived", { signal });
      assert.equal(requests.length, count, "unexpected number of model requests");
    }
  };
}

/** Strict local provider: wrong paths/formats fail instead of concealing fallback bugs. */
export async function modelProtocolFixture(
  api,
  handle,
  { models = [{ id: "protocol-fixture" }], signal } = {}
) {
  const { requests, record, waitForCount } = observeModelRequests(signal);
  const server = createServer(async (req, res) => {
    if (req.method === "HEAD" && req.url === "/") return res.writeHead(204).end();
    if (req.method === "GET" && req.url === "/v1/models") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ data: models }));
    }
    let raw = "";
    for await (const chunk of req.setEncoding("utf8")) raw += chunk;
    const body = JSON.parse(raw);
    record({
      path: req.url,
      userAgent: req.headers["user-agent"],
      authorization: req.headers.authorization,
      body
    });
    const responses = api === "openai-responses";
    if (
      req.url !== (responses ? "/v1/responses" : "/v1/chat/completions") ||
      !Array.isArray(responses ? body.input : body.messages) ||
      body.stream !== true
    ) {
      res.writeHead(400);
      return res.end('{"error":{"message":"incorrect protocol"}}');
    }
    const tools = body.tools?.map((tool) => (responses ? tool.name : tool.function.name)) ?? [];
    const reply = tools.includes("formicand_connection_check")
      ? {
          name: "formicand_connection_check",
          arguments: { status: "connected", color: "none", code: "none" }
        }
      : ((await handle?.(body, requests)) ?? { text: "协议会话验证成功" });
    // A refusal, as a provider answers an expired key: `{ status, error }`.
    if (reply.status) {
      res.writeHead(reply.status, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: reply.error }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    // A text in `parts` arrives piece by piece, `gap` ms apart, as a slow stream does.
    if (reply.parts && api === "openai-completions") {
      for (const [index, content] of reply.parts.entries()) {
        if (index) await sleep(reply.gap ?? 0);
        res.write(completionChunk(index ? { content } : { role: "assistant", content }));
      }
      return res.end(completionChunk({}, "stop") + "data: [DONE]\n\n");
    }
    res.end(protocolStream(api, reply));
  });
  const port = await listenOnLocalHttpPort(server);
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    waitForCount,
    async close() {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  };
}

export const completionChunk = (delta, finish_reason = null) =>
  `data: ${JSON.stringify({
    id: "protocol",
    object: "chat.completion.chunk",
    created: 1,
    model: "protocol-fixture",
    choices: [{ index: 0, delta, finish_reason }]
  })}\n\n`;

export function protocolStream(api, reply) {
  if (api === "openai-completions") {
    const chunk = completionChunk;
    const calls = reply.parallelCalls ?? (reply.name ? [reply] : []);
    const delta = calls.length
      ? {
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.callId ?? (index ? "call_protocol_" + index : "call_protocol"),
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments) }
          }))
        }
      : { content: reply.text };
    return (
      chunk({ role: "assistant" }) +
      chunk(delta) +
      chunk({}, reply.finishReason ?? (calls.length ? "tool_calls" : "stop")) +
      "data: [DONE]\n\n"
    );
  }
  const event = (type, rest) => `event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`;
  if (api === "anthropic-messages") {
    const block = reply.name
      ? { type: "tool_use", id: reply.callId ?? `toolu_${reply.name}`, name: reply.name, input: {} }
      : { type: "text", text: "" };
    const delta = reply.name
      ? { type: "input_json_delta", partial_json: JSON.stringify(reply.arguments) }
      : { type: "text_delta", text: reply.text };
    return (
      event("message_start", {
        message: {
          id: "msg_protocol",
          type: "message",
          role: "assistant",
          model: "original-model",
          content: [],
          usage: { input_tokens: 10, output_tokens: 0 }
        }
      }) +
      event("content_block_start", { index: 0, content_block: block }) +
      event("content_block_delta", { index: 0, delta }) +
      event("content_block_stop", { index: 0 }) +
      event("message_delta", {
        delta: { stop_reason: reply.name ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 10 }
      }) +
      event("message_stop", {})
    );
  }
  if (reply.streamError) return event("error", reply.streamError);
  const item = reply.name
    ? {
        type: "function_call",
        id: "fc_protocol",
        call_id: reply.callId ?? "call_protocol",
        name: reply.name,
        arguments: JSON.stringify(reply.arguments),
        status: "completed"
      }
    : {
        type: "message",
        id: "msg_protocol",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: reply.text, annotations: [] }]
      };
  return (
    event("response.created", { response: { id: "resp_protocol", status: "in_progress", output: [] } }) +
    event("response.output_item.added", {
      output_index: 0,
      item: reply.name ? { ...item, arguments: "" } : { ...item, content: [] }
    }) +
    (reply.name
      ? event("response.function_call_arguments.delta", { output_index: 0, delta: item.arguments })
      : event("response.output_text.delta", { output_index: 0, content_index: 0, delta: reply.text })) +
    event("response.output_item.done", { output_index: 0, item }) +
    event(reply.finishReason === "length" ? "response.incomplete" : "response.completed", {
      response: {
        id: "resp_protocol",
        status: reply.finishReason === "length" ? "incomplete" : "completed",
        ...(reply.finishReason === "length" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
        output: [item],
        usage: reply.usage ?? { input_tokens: 10, output_tokens: 10, total_tokens: 20 }
      }
    })
  );
}
