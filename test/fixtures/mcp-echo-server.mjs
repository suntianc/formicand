import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

/**
 * A stdio MCP server with two tools, for settings and runtime tests;
 * ECHO_RESOURCES=1 adds two resources, ECHO_SEARCH=1 a local search tool
 * and ECHO_EXTRA_TOOLS=n adds n more tools.
 * ECHO_EXPECT_SHA256 makes it refuse to start, echoing the token it got,
 * unless ECHO_TOKEN hashes to it.
 */
const expected = process.env.ECHO_EXPECT_SHA256;
if (
  expected &&
  createHash("sha256")
    .update(process.env.ECHO_TOKEN ?? "")
    .digest("hex") !== expected
) {
  process.stderr.write(`wrong token: ${process.env.ECHO_TOKEN}\n`);
  process.exit(3);
}
const resources = process.env.ECHO_RESOURCES === "1";
const extra = Array.from({ length: Number(process.env.ECHO_EXTRA_TOOLS) || 0 }, (_, index) => ({
  name: `extra_${index + 1}`,
  description: "An extra tool",
  inputSchema: { type: "object" }
}));
if (process.env.ECHO_SEARCH === "1")
  extra.push({
    name: "lookup",
    description: "Search public release notes",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
  });
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize")
    reply(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: resources ? { tools: {}, resources: {} } : { tools: {} },
      serverInfo: { name: "echo-fixture", version: "1" },
      instructions: "Echo text for tests"
    });
  else if (message.method === "tools/list")
    reply(message.id, {
      tools: [
        {
          name: "echo",
          description: "Echo the text back",
          inputSchema: { type: "object", properties: { text: { type: "string" } } }
        },
        { name: "erase", description: "Erase everything", inputSchema: { type: "object" } },
        ...extra
      ]
    });
  else if (
    message.method === "tools/call" &&
    process.env.ECHO_SEARCH === "1" &&
    message.params.name === "lookup"
  )
    reply(message.id, {
      content: [{ type: "text", text: `${message.params.arguments.query} v2 https://example.test/releases` }]
    });
  else if (message.method === "tools/call")
    reply(message.id, { content: [{ type: "text", text: `echo:${message.params.arguments.text ?? ""}` }] });
  else if (message.method === "resources/list")
    reply(message.id, {
      resources: [
        { uri: "schema://public/tasks", name: "public.tasks", description: "Tasks table" },
        { uri: "ui://panel", name: "panel" }
      ]
    });
  else if (message.method === "resources/read")
    reply(message.id, { contents: [{ uri: message.params.uri, text: "create table tasks (id int)" }] });
  else if (message.id !== undefined) reply(message.id, {});
});
