import assert from "node:assert/strict";
import { link, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createImageTools } from "../dist/src/tools/read-image.js";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureFetch } from "./fixtures/backend-credentials.mjs";

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
const picture = (data = pixel, mimeType = "image/png") => ({
  type: "image",
  mimeType,
  data: data.toString("base64")
});
const end = (toolCallId, result, toolName = "read_image") => ({
  type: "tool_execution_end",
  toolName,
  toolCallId,
  result
});
async function makeTask(server, taskId) {
  const res = await fixtureFetch(server.base + "/api/tasks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ taskId, projectId: server.projectId, goal: "查看工具截图" })
  });
  assert.equal(res.status, 201);
  return join(server.workspaceRoot, taskId);
}
async function writeLog(task, runId, events) {
  const directory = join(task, "runs", runId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "runtime-output.log"), events.map(JSON.stringify).join("\n") + "\n");
}
async function setup(t) {
  const server = await startDashboard();
  t.after(server.stop);
  const task = await makeTask(server, "with-images");
  const route = (query, taskId = "with-images") =>
    `${server.base}/api/tasks/${taskId}/tool-call/image?${query}`;
  const get = (callId, index = 0, runId = "r1") =>
    fixtureFetch(route(new URLSearchParams({ runId, callId, index })));
  return { server, task, route, get };
}

test("a tool image belongs to one task, run, completed call and image ordinal", async (t) => {
  const { server, task, route, get } = await setup(t);
  const other = await makeTask(server, "other-task");
  const content = [
    { type: "text", text: "one" },
    picture(),
    { type: "text", text: "two" },
    picture(gif, "image/gif")
  ];
  await writeLog(task, "r1", [
    end("a|b", { content }, "read_images"),
    end(
      "archived",
      { content: [{ type: "text", text: "preview" }], details: { archivedOutput: { content } } },
      "browser_handoff"
    ),
    {
      type: "tool_execution_update",
      toolName: "computer_act",
      toolCallId: "live",
      partialResult: { content }
    },
    { type: "tool_execution_start", toolName: "read_image", toolCallId: "args", args: { content } },
    end("plain", { content: [{ type: "text", text: JSON.stringify(content) }] }),
    end("file", { details: { path: join(other, "files", "image.png") } }),
    end("twice", { content }),
    end("twice", { content: [picture(gif, "image/gif")] })
  ]);
  await writeLog(task, "r2", [
    end("a|b", { content: [picture(gif, "image/gif")] }),
    end("different", { content })
  ]);
  await writeLog(other, "r1", [end("another", { content })]);
  const success = await get("a|b");
  assert.equal(success.status, 200);
  assert.equal(success.headers.get("content-type"), "image/png");
  assert.equal(success.headers.get("x-content-type-options"), "nosniff");
  assert.match(success.headers.get("cache-control"), /no-store/);
  assert.deepEqual(Buffer.from(await success.arrayBuffer()), pixel);
  for (const res of [await get("a|b", 1), await get("archived", 1), await get("a|b", 0, "r2")]) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/gif");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), gif);
  }
  for (const name of ["another", "different", "live", "args", "plain", "file", "missing", "twice"])
    assert.equal((await get(name)).status, 404, name);
  assert.equal((await get("a|b", 2)).status, 404);
  assert.equal((await get("a|b", 0, "absent")).status, 404);
  assert.equal((await fixtureFetch(route("runId=r1&callId=archived&index=1", "other-task"))).status, 404);
  const json = await (
    await fixtureFetch(`${server.base}/api/tasks/with-images/tool-call?runId=r1&callId=archived`)
  ).text();
  assert.ok(!json.includes(pixel.toString("base64")) && !json.includes(gif.toString("base64")));
  assert.match(json, /图片二进制内容/);
});

test("tool images reject unauthenticated requests, extra selectors, unsafe paths, and malformed media", async (t) => {
  const { server, task, route, get } = await setup(t);
  await writeLog(task, "r1", [
    end("registered", { content: [picture()] }),
    end("svg", { content: [picture(Buffer.from("<svg/>"), "image/svg+xml")] }),
    end("forged", { content: [picture(Buffer.from("not a png"))] }),
    end("bad", { content: [{ ...picture(), data: pixel.toString("base64") + "!" }] }),
    end("type", { content: [{ ...picture(), type: "audio" }] })
  ]);
  const query = "runId=r1&callId=registered&index=0";
  assert.ok([401, 403].includes((await fetch(route(query))).status));
  const runToken = (await readFile(join(server.root, "run-credential"), "utf8")).trim();
  assert.equal((await fetch(route(query), { headers: { "x-formicand-token": runToken } })).status, 403);
  assert.equal(
    (await fixtureFetch(route(query), { headers: { origin: "https://different.invalid" } })).status,
    403
  );
  for (const part of [
    "",
    query + "&path=anything",
    query + "&imageRef=img_fake",
    query + "&runId=r2",
    query + "&callId=x",
    query + "&index=0",
    "callId=registered&index=0",
    "runId=r1&index=0",
    "runId=r1&callId=registered",
    "runId=..%2Fr1&callId=x&index=0",
    "runId=r1&callId=%00&index=0",
    ...["-1", "1.5", "", "1e2", "00", "..%2Fa"].map((n) => "runId=r1&callId=x&index=" + n)
  ])
    assert.equal((await fixtureFetch(route(part))).status, 400, part);
  for (const name of ["svg", "forged", "bad", "type"]) assert.equal((await get(name)).status, 404, name);
  if (process.platform !== "win32") {
    await symlink(join(task, "runs", "r1"), join(task, "runs", "alias"), "dir");
    assert.equal((await get("registered", 0, "alias")).status, 404);
    await mkdir(join(task, "runs", "linked"));
    await symlink(
      join(task, "runs", "r1", "runtime-output.log"),
      join(task, "runs", "linked", "runtime-output.log")
    );
    assert.equal((await get("registered", 0, "linked")).status, 404);
    await mkdir(join(task, "runs", "other"));
    await link(
      join(task, "runs", "r1", "runtime-output.log"),
      join(task, "runs", "other", "runtime-output.log")
    );
    assert.equal((await get("registered", 0, "other")).status, 404);
  }
});

test("task image history resolves only references registered by the tool, even when the source changes", async (t) => {
  const { task, get } = await setup(t);
  const tools = createImageTools({ rootDirectory: task, taskDirectory: task, supportsImages: true });
  await writeFile(join(task, "old.png"), pixel);
  const read = await tools.read_image.execute({ path: "old.png", scope: "task" });
  const history = await tools.list_images.execute({});
  const archived = history.details.images[0];
  await writeFile(join(task, "old.png"), "replaced");
  await writeLog(task, "r1", [
    end("read", read),
    end("history", history, "list_images"),
    end("fake", history, "mcp__unknown__tool"),
    end("bare", { content: [{ type: "text", text: JSON.stringify(archived) }] }, "list_images"),
    end("mismatch", { details: { images: [{ ...archived, imageHash: "0".repeat(64) }] } }, "list_images")
  ]);
  for (const name of ["read", "history"]) {
    const res = await get(name);
    assert.equal(res.status, 200, name);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), pixel);
  }
  for (const name of ["fake", "bare", "mismatch"]) assert.equal((await get(name)).status, 404, name);
});

test("Queen serves only images kept for this turn, without persisting pixels in the activity", async () => {
  const { TurnImages } = await import("../dist/agent/brain/tool-images.js");
  const { activityRecord } = await import("../dist/agent/brain/activity.js");
  const cache = new TurnImages();
  const capture = (id, parts) => {
    const event = end("shared", { content: parts }, "computer_observe");
    const { record } = activityRecord(event);
    cache.remember(record, event.result);
    return { type: "activity", record, id };
  };
  const history = [
    capture("one", [picture(), picture(gif, "image/gif")]),
    capture("two", [picture(gif, "image/gif")])
  ];
  const id = { runId: "one", callId: "shared", index: 0 };
  assert.ok(!JSON.stringify(history).includes(pixel.toString("base64")));
  assert.deepEqual(cache.get(history, id).data, pixel);
  assert.deepEqual(cache.get(history, { ...id, index: 1 }).data, gif);
  assert.deepEqual(cache.get(history, { ...id, runId: "two" }).data, gif);
  assert.equal(cache.get(history, { ...id, index: 2 }), undefined);
  assert.equal(cache.get(history, { ...id, callId: "wrong" }), undefined);
  assert.equal(cache.get(history.slice(1), id), undefined);
  assert.equal(cache.get(structuredClone(history), id), undefined);
  assert.equal(cache.get([...history, history[0]], id), undefined);
  for (let i = 0; i < 129; i++) capture("other-" + i, [picture()]);
  assert.equal(cache.get(history, id), undefined);
});
