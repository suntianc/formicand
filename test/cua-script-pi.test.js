import {
  registerFixtureBackend,
  forgetFixtureBackend,
  fixtureFetch
} from "./fixtures/backend-credentials.mjs";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createDashboardApplication } from "../dist/src/dashboard/application.js";
import { createImageArchive } from "../dist/src/tools/image-archive.js";
import { endAgentProcesses } from "./dashboard-fixture.mjs";
import { withoutMainState } from "./fixtures/main-state.mjs";

test(
  "real Pi loads CUA skill and runs persistent JavaScript cells through native HTTP with cancellation",
  { timeout: 180_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "formicand-cua-script-pi-")),
      previous = { ...process.env };
    const requests = [],
      effects = [],
      started = [];
    const target = {
      pid: 11,
      windowId: 12,
      bundleId: "org.formicand.fixture",
      application: "Isolated fixture",
      title: "Script protocol"
    };
    const image =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const steps = [
      { name: "load_skill", params: { name: "computer-use" } },
      { name: "enable_tools", params: { groups: ["computer", "cua"] } },
      {
        name: "cua_script",
        params: {
          code: "const found=await cua.computer.discover(); state.win=await cua.computer.select({pid:found.windows[0].pid,windowId:found.windows[0].windowId,mode:'control'}); await state.win.act({type:'activate'}); await state.win.act({type:'type',text:'fixture input'}); state.n=1; return {sessionId:state.win.sessionId,observation:state.win.observation};"
        }
      },
      {
        name: "cua_script",
        params: {
          code: "state.n++; await state.win.wait({type:'accessibility_text',text:'Ready',state:'present'},{timeoutMs:500}); await state.win.act({type:'key',keys:['Enter']}); await cua.emitImage(state.win.observation.imageRef); return {n:state.n,sessionId:state.win.sessionId,observation:state.win.observation};"
        }
      },
      {
        name: "cua_script",
        params: {
          code: "await state.win.act({type:'type',text:'late input'}); await state.win.act({type:'type',text:'never input'});",
          timeoutMs: 1500
        }
      },
      {
        name: "cua_script",
        params: {
          code: "const reset=typeof state.win==='undefined'; const current=await cua.computer.status(); state.win=cua.computer.use(current.session.sessionId); await state.win.act({type:'activate'}); return {reset,sessionId:state.win.sessionId,observation:state.win.observation};"
        }
      }
    ];
    let dashboard, base;
    const model = createServer(async (request, response) => {
      if (request.url.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "cua-script-fixture" }] }));
        return;
      }
      let raw = "";
      for await (const chunk of request.setEncoding("utf8")) raw += chunk;
      const input = JSON.parse(raw),
        index = requests.length,
        step = steps[index];
      requests.push(input);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta, finish_reason = null) =>
        response.write(
          `data: ${JSON.stringify({ id: `script-${index}`, object: "chat.completion.chunk", created: 1, model: "cua-script-fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
        );
      send({ role: "assistant" });
      if (step) {
        send({
          tool_calls: [
            {
              index: 0,
              id: `script-call-${index}`,
              type: "function",
              function: { name: step.name, arguments: JSON.stringify(step.params) }
            }
          ]
        });
        send({}, "tool_calls");
      } else {
        send({ content: "CUA_SCRIPT_PROTOCOL_DONE" });
        send({}, "stop");
      }
      response.end("data: [DONE]\n\n");
    });
    const modelPort = await listenOnFixtureHttpPort(model);
    try {
      await mkdir(join(root, "workspace"));
      await writeFile(join(root, "config.json"), "{}");
      Object.assign(process.env, {
        FORMICAND_CONFIG: join(root, "config.json"),
        FORMICAND_WORKSPACE: join(root, "workspace"),
        FORMICAND_GLOBAL_INDEX: join(root, "global.json"),
        FORMICAND_API_BASE: `http://127.0.0.1:${modelPort}/v1`,
        FORMICAND_API_KEY: "local-fixture",
        FORMICAND_MODEL: "cua-script-fixture",
        FORMICAND_SUPPORTS_IMAGES: "1",
        FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
        FORMICAND_DISABLE_SESSION_TITLES: "1",
        FORMICAND_REASONING_EFFORT: "off",
        FORMICAND_SUPPORTS_REASONING_EFFORT: "0",
        PI_CODING_AGENT_DIR: join(root, "pi"),
        PI_OFFLINE: "1"
      });
      const port = await availableLocalHttpPort();
      base = `http://127.0.0.1:${port}`;
      process.env.FORMICAND_API_TOKEN = registerFixtureBackend(base);
      dashboard = createDashboardApplication({
        projectRoot: resolve("."),
        port,
        computerDriver: {
          status: async () => ({
            available: true,
            screenRecording: true,
            accessibility: true,
            windows: [target]
          }),
          observe: async () => ({
            width: 1,
            height: 1,
            image,
            frame: { x: 0, y: 0, width: 1, height: 1 },
            accessibilityText: "Ready",
            accessibility: { available: true, truncated: false, elements: [] }
          }),
          act: async (selected, action, _frame, signal) => {
            started.push(action);
            if (action.text === "late input") await delay(3500, undefined, { signal });
            signal.throwIfAborted();
            effects.push({ selected, action });
          }
        }
      });
      dashboard.server.listen(port, "127.0.0.1");
      await once(dashboard.server, "listening");
      const post = (path, body) =>
        fixtureFetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        });
      assert.equal(
        (await post("/api/tasks", { taskId: "cua-script-agent", goal: "isolated scripting protocol" }))
          .status,
        201
      );
      dashboard.routePorts.computer.connect(true);
      assert.equal(
        (
          await post("/api/tasks/cua-script-agent/run", {
            prompt: "Load computer-use skill and execute the isolated script protocol."
          })
        ).status,
        202
      );
      let task;
      const deadline = Date.now() + 140_000;
      do {
        task = (await (await fixtureFetch(`${base}/api/tasks/cua-script-agent`)).json()).task;
        // A resident Main remains available after its completed turn.
        if (["completed", "failed"].includes(task.status)) break;
        await delay(150);
      } while (Date.now() < deadline);
      assert.equal(task.status, "completed");
      assert.equal(requests.length, steps.length + 1);
      const payload = (index) =>
        JSON.parse(
          withoutMainState(requests[index].messages.findLast((message) => message.role === "tool").content)
        );
      const loaded = payload(1);
      assert.ok(
        JSON.stringify(loaded).includes("## Scripts"),
        "real Pi must resolve and load the bundled CUA skill"
      );
      const first = payload(3),
        second = payload(4),
        cancelled = payload(5),
        recovered = payload(6);
      assert.equal(first.value.sessionId, second.value.sessionId);
      assert.equal(second.value.n, 2);
      assert.equal(first.vmReset, false);
      assert.equal(first.dispatchStatus, "sent");
      assert.equal(cancelled.errorCode, "script_timeout");
      assert.equal(cancelled.dispatchStatus, "unknown");
      const interruptedId = cancelled.calls.find((call) => call.requestId)?.requestId;
      assert.ok(interruptedId);
      const receipts = dashboard.routePorts.computer.access("cua-script-agent").inputReceipts;
      assert.ok(receipts.some((receipt) => receipt.requestId === interruptedId));
      assert.equal(JSON.stringify(receipts).includes("late input"), false);
      assert.equal(cancelled.vmReset, true);
      assert.equal(cancelled.requiresObservation, true);
      const detail = await (await fixtureFetch(`${base}/api/tasks/cua-script-agent`)).json();
      const failedTool = detail.runtimeEvents.find(
        (event) =>
          event.payload.type === "tool_execution_end" &&
          event.payload.toolName === "cua_script" &&
          event.payload.result?.details?.errorCode === "script_timeout"
      );
      assert.ok(failedTool, "real Pi must persist the structured script failure");
      assert.equal(failedTool.payload.isError, true, "Pi must expose a failed tool result as an error");
      assert.equal(failedTool.payload.result.details.dispatchStatus, "unknown");
      assert.equal(recovered.value.reset, true);
      assert.equal(recovered.value.sessionId, first.value.sessionId);
      assert.ok(started.some((action) => action.text === "late input"));
      assert.deepEqual(
        effects.map((effect) => effect.action),
        [
          { type: "activate" },
          { type: "type", text: "fixture input" },
          { type: "key", keys: ["Enter"] },
          { type: "activate" }
        ]
      );
      assert.ok(effects.every((effect) => effect.selected.windowId === target.windowId));
      assert.equal(JSON.stringify(first.calls).includes("fixture input"), false);
      for (const value of [first.value, second.value, recovered.value]) {
        const stored = await createImageArchive({
          taskDirectory: join(root, "workspace", "cua-script-agent")
        }).read(value.observation.imageRef);
        assert.equal(stored.data.toString("base64"), image);
        assert.equal(stored.record.source.sourceObservationId, value.observation.observationId);
      }
      const images = requests[4].messages.flatMap((message) =>
        Array.isArray(message.content) ? message.content : []
      );
      assert.ok(
        images.some(
          (block) => block.type === "image_url" && block.image_url.url === `data:image/png;base64,${image}`
        )
      );
      assert.ok(requests[2].tools.some((tool) => tool.function.name === "cua_script"));
    } finally {
      // Closing the session is what ends a resident Main through the product's
      // own path; the process-group sweep behind it covers a Main that did not
      // finish closing. Either way the fixture must not leave the child holding
      // this process through stdio until the idle timeout.
      await (
        base
          ? fixtureFetch(`${base}/api/tasks/cua-script-agent/action`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "cancel" })
            }).then((response) => response.arrayBuffer())
          : Promise.resolve()
      ).catch(() => undefined);
      await dashboard?.stop();
      await endAgentProcesses(join(root, "workspace"));
      model.closeAllConnections();
      await new Promise((done) => model.close(done));
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
      if (base) forgetFixtureBackend(base);
      // A process that was just ended can write one last record; retry the
      // removal instead of failing a test whose assertions already passed.
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
);
