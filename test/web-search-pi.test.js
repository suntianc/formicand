import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { startDashboard } from "./dashboard-fixture.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { waitForMarkedDelegations } from "./fixtures/delegation-wait.mjs";
import { withoutMainState } from "./fixtures/main-state.mjs";

async function searchFixture(t) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req.setEncoding("utf8")) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (req.method === "GET") {
      res.writeHead(405);
      return res.end();
    }
    if (req.method === "DELETE" || body.method?.startsWith("notifications/")) {
      res.writeHead(202);
      return res.end();
    }
    let result;
    if (body.method === "initialize")
      result = {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "local-exa", version: "1" }
      };
    else if (body.method === "tools/list") result = { tools: [] };
    else {
      calls.push(body.params);
      result = {
        content: [
          {
            type: "text",
            text:
              body.params.name === "web_search_exa"
                ? "Title: Public paper\nURL: https://example.org/paper\nPublished: 2026-10-01\nHighlights:\nSearch evidence."
                : "# Public paper\nURL: https://example.org/paper\n\nFetched source evidence."
          }
        ]
      };
    }
    res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "pi-fixture" });
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`);
  });
  const port = await listenOnFixtureHttpPort(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  return { endpoint: `http://127.0.0.1:${port}/mcp`, calls };
}

test(
  "real Pi Main discovers search first turn, reads sources, delegates and resumes the same anonymous config",
  { timeout: 90_000 },
  async (t) => {
    const exa = await searchFixture(t);
    const failures = [],
      mainRequests = [],
      delegateRequests = [];
    let mainStep = 0,
      delegateStep = 0,
      phase = "first";
    const provider = await modelProtocolFixture(
      "openai-completions",
      waitForMarkedDelegations(
        (body) => {
          const main = body.tools.some((tool) => tool.function.name === "call_subagent");
          const names = body.tools.map((tool) => tool.function.name);
          (main ? mainRequests : delegateRequests).push(body);
          try {
            assert.ok(names.includes("search"), `${main ? "Main" : "delegate"} must discover default search`);
            assert.ok(names.includes("visit"));
            if (main) {
              const step = mainStep++;
              if (step === 0) return { name: "search", arguments: { query: `${phase} main public paper` } };
              if (step === 1) {
                const result = withoutMainState(
                  body.messages.findLast((message) => message.role === "tool").content
                );
                assert.match(
                  result,
                  /^Search results for "first main public paper|^Search results for "restart main/
                );
                const url = /^URL: (\S+)$/m.exec(result)?.[1];
                assert.equal(url, "https://example.org/paper");
                return { name: "visit", arguments: { url } };
              }
              if (step === 2) {
                assert.match(
                  body.messages.findLast((message) => message.role === "tool").content,
                  /Fetched source evidence/
                );
                return {
                  name: "call_subagent",
                  arguments: {
                    task: "Independently search and read the public paper; cite https://example.org/paper",
                    wait: true
                  }
                };
              }
              return {
                text: "Main and delegate verified source: [Public paper](https://example.org/paper)."
              };
            }
            const step = delegateStep++;
            if (step === 0) return { name: "search", arguments: { query: "delegate public paper" } };
            if (step === 1) return { name: "visit", arguments: { url: "https://example.org/paper" } };
            return { text: "Read source evidence: https://example.org/paper" };
          } catch (error) {
            failures.push(error.message);
            return { text: `Fixture failed: ${error.message}` };
          }
        },
        (body) => body.tools.some((tool) => tool.function.name === "call_subagent")
      )
    );
    const dashboard = await startDashboard({
      modelEndpoint: provider.baseUrl,
      model: "protocol-fixture",
      webSearchEndpoint: exa.endpoint
    });
    t.after(async () => {
      await dashboard.stop();
      await provider.close();
    });
    const route = "/api/tasks/search-task";
    const api = async (path, body) => {
      const response = await fixtureFetch(
        dashboard.base + path,
        body
          ? {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body)
            }
          : {}
      );
      const result = await response.json();
      assert.ok(response.ok, JSON.stringify(result));
      return result;
    };
    await api("/api/tasks", { taskId: "search-task", goal: "search", projectId: dashboard.projectId });
    const sessions = join(dashboard.workspaceRoot, "search-task", "sessions/main/pi");
    const run = async () => {
      await api(route + "/run", { prompt: `${phase}: search paper, read source, delegate and cite links` });
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        const detail = await api(route);
        assert.deepEqual(failures, []);
        if (!detail.runtime.active && detail.task.status === "completed") return;
        await delay(80);
      }
      assert.fail("search task did not finish");
    };
    await run();
    assert.ok(mainRequests.length >= 4);
    assert.ok(delegateRequests.length >= 3);
    const [session] = (await readdir(sessions)).filter((name) => name.endsWith(".jsonl"));
    assert.ok(session);
    const original = await readFile(join(sessions, session), "utf8");
    assert.match(original, /https:\/\/example.org\/paper/);
    phase = "restart";
    mainStep = 0;
    delegateStep = 0;
    await dashboard.restart();
    await run();
    assert.equal(exa.calls.filter((call) => call.name === "web_search_exa").length, 4);
    // Main outlives the backend restart and answers its second read of the same page
    // from the minutes-long page memory; each delegate is a new process and reads again.
    assert.equal(exa.calls.filter((call) => call.name === "web_fetch_exa").length, 3);
    assert.ok(
      mainRequests
        .at(-1)
        .messages.some((message) => JSON.stringify(message).includes("Main and delegate verified source")),
      "Pi history survives restart"
    );
    assert.match(await readFile(join(sessions, session), "utf8"), /Main and delegate verified source/);
  }
);
