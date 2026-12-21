import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { startDashboard } from "./dashboard-fixture.mjs";
import { setTimeout as delay } from "node:timers/promises";
import JSZip from "jszip";

test(
  "real HTTP upload, preview, task run and agent reading share the same original",
  { timeout: 120_000 },
  async (t) => {
    const failures = [];
    let id,
      requests = 0;
    const server = createServer(async (req, res) => {
      // The run reads the model list for its limits (#27); this fixture has none.
      if (req.method !== "POST") return void res.writeHead(404).end();
      let raw = "";
      for await (const chunk of req.setEncoding("utf8")) raw += chunk;
      const request = JSON.parse(raw);
      const step = ++requests;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta, finish_reason = null) =>
        res.write(
          `data: ${JSON.stringify({ id: `upload-${step}`, object: "chat.completion.chunk", created: 1, model: "http-upload", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
        );
      send({ role: "assistant" });
      try {
        if (step === 1) {
          assert.match(JSON.stringify(request.messages), new RegExp(id));
          send({
            tool_calls: [
              {
                index: 0,
                id: "read-input",
                type: "function",
                function: { name: "read_attachment", arguments: JSON.stringify({ id }) }
              }
            ]
          });
          send({}, "tool_calls");
        } else {
          assert.equal(step, 2);
          assert.match(
            JSON.stringify(request.messages.findLast((message) => message.role === "tool")),
            /原文件完整内容 😀/
          );
          send({ content: "已读完附件。" });
          send({}, "stop");
        }
      } catch (error) {
        failures.push(error.message);
        send({ content: "fixture failed" });
        send({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    });
    await listenOnFixtureHttpPort(server);
    const dashboard = await startDashboard({
      modelEndpoint: `http://127.0.0.1:${server.address().port}/v1`,
      model: "http-upload"
    });
    t.after(async () => {
      await dashboard.stop();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    });
    const original = Buffer.from("原文件完整内容 😀");
    const upload = await fixtureFetch(
      `${dashboard.base}/api/uploads?name=${encodeURIComponent("材料.txt")}`,
      {
        method: "POST",
        body: original,
        headers: { "content-type": "application/octet-stream" }
      }
    );
    assert.equal(upload.status, 201);
    const file = await upload.json();
    id = file.uploadId;
    const download = await fixtureFetch(`${dashboard.base}/api/uploads/${id}`);
    assert.equal(download.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), original);
    const preview = await (await fixtureFetch(`${dashboard.base}/api/uploads/${id}/preview`)).json();
    assert.equal(preview.content, original.toString());
    assert.equal(preview.previewKind, "text");
    assert.equal(preview.absolutePath, undefined);
    const zip = await new JSZip()
      .file("private.txt", "inside-the-archive")
      .generateAsync({ type: "nodebuffer" });
    const created = await fixtureFetch(`${dashboard.base}/api/uploads?name=draft.zip`, {
      method: "POST",
      body: zip,
      headers: { "content-type": "application/octet-stream" }
    });
    assert.equal(created.status, 201);
    const zipUrl = `${dashboard.base}/api/uploads/${(await created.json()).uploadId}`;
    const metadata = await (await fixtureFetch(zipUrl + "/preview?entry=private.txt")).json();
    assert.equal(metadata.previewKind, "download");
    assert.doesNotMatch(JSON.stringify(metadata), /private\.txt|inside-the-archive/);
    const originalZip = await fixtureFetch(zipUrl);
    assert.match(originalZip.headers.get("content-disposition"), /^attachment/);
    assert.deepEqual(Buffer.from(await originalZip.arrayBuffer()), zip);
    const post = (path, body) =>
      fixtureFetch(dashboard.base + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
    assert.equal((await post("/api/tasks", { taskId: "file-http", goal: "读附件" })).status, 201);
    const run = await post("/api/tasks/file-http/run", { prompt: "请看材料", attachmentIds: [id] });
    assert.equal(run.status, 202, await run.text());
    let detail;
    const deadline = Date.now() + 90_000;
    do {
      detail = await (await fixtureFetch(`${dashboard.base}/api/tasks/file-http`)).json();
      if (detail.task.status === "completed" || detail.task.status === "failed") break;
      await delay(150);
    } while (Date.now() < deadline);
    assert.equal(detail.task.status, "completed");
    assert.deepEqual(failures, []);
    assert.equal(requests, 2);
    assert.deepEqual(
      await readFile(join(dashboard.workspaceRoot, "file-http", "inputs", id, file.relativePath)),
      original
    );
    assert.equal(detail.artifacts.length, 0);
    assert.match(JSON.stringify(detail.messages), /formicand_uploaded_files/);
    assert.equal(
      (await post("/api/tasks/file-http/run", { prompt: "坏附件", attachmentIds: ["missing"] })).status,
      400
    );
  }
);
