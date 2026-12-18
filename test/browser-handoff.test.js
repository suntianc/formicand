import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile
} from "node:fs/promises";
import { readUploads } from "../dist/src/kit/browser/browser-handoff-files.js";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { readMessages } from "../dist/src/kit/browser/browser-handoff-wire.js";
import {
  ObservationChange,
  watchObservation,
  observationChanged
} from "../dist/src/kit/browser/observation-change.js";
import { CuaScriptController } from "../dist/src/tools/cua-script.js";
import { createConnection } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  BrowserHandoff,
  handoffCommand,
  handoffFrame,
  handoffPipe,
  receiveHandoffFrames
} from "../dist/src/kit/browser/windows-browser-handoff.js";

test("the Windows handoff validates screenshot, coordinate, file and dialog commands", () => {
  const pageId = "6ab0b650-190b-4bd6-bf5f-627133ff012a",
    shotId = crypto.randomUUID();
  for (const command of [
    { operation: "screenshot" },
    { operation: "click_at", shotId, x: 0, y: 7, expectDownload: true },
    { operation: "drag", shotId, x: 0, y: 7, toX: 40, toY: 60 },
    { operation: "upload", elementId: "field", paths: ["file.txt"] },
    { operation: "click", elementId: "link", expectDownload: true },
    { operation: "dialog", accept: true, text: "answer" }
  ])
    assert.deepEqual(handoffCommand.parse({ pageId, ...command }), { pageId, ...command });
  for (const command of [
    { operation: "click_at", x: 0, y: 7 },
    { operation: "drag", shotId, x: -1, y: 7, toX: 40, toY: 60 },
    { operation: "upload", elementId: "x".repeat(81), paths: ["file.txt"] },
    { operation: "upload", elementId: "field", paths: [] },
    { operation: "upload", elementId: "field", paths: Array(11).fill("a") }
  ])
    assert.equal(handoffCommand.safeParse({ pageId, ...command }).success, false);
});

test("uploads reject sibling directories, directory links outside the roots and oversized totals", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "formicand-files-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const task = join(home, "task"),
    sibling = task + "-other";
  await Promise.all([mkdir(task), mkdir(sibling)]);
  const scope = { task, roots: [task] };
  await writeFile(join(sibling, "file"), "outside");
  await symlink(sibling, join(task, "linked"), "junction");
  for (const path of [join(sibling, "file"), join(task, "linked", "file")])
    await assert.rejects(readUploads(scope, [path]), /只能上传项目或任务目录/);
  await assert.rejects(readUploads(scope, ["relative.txt"]), /绝对路径/);
  await mkdir(join(task, "folder"));
  await assert.rejects(readUploads(scope, [join(task, "folder")]), /不是文件/);
  const large = join(task, "large.bin"),
    extra = join(task, "extra.txt");
  await writeFile(large, "");
  await truncate(large, 20 * 1024 * 1024);
  await writeFile(extra, "x");
  await assert.rejects(readUploads(scope, [extra, large]), /合计不能超过 20MB/);
});
const anyFrame = () => 8 * 1024 * 1024;
test("handoff framing accepts split and joined messages up to 8 MiB", async () => {
  const stream = new PassThrough();
  const seen = [];
  receiveHandoffFrames(stream, anyFrame, (message) => seen.push(message.length));
  const limit = 8 * 1024 * 1024;
  const frame = handoffFrame("x".repeat(limit - 2));
  for (const chunk of [
    frame.subarray(0, 3),
    frame.subarray(3, 17),
    Buffer.concat([frame.subarray(17), handoffFrame("abc")])
  ])
    stream.write(chunk);
  assert.deepEqual(seen, [limit - 2, 3]);
  const closed = once(stream, "close");
  const invalid = Buffer.alloc(4);
  invalid.writeUInt32LE(limit + 1);
  stream.write(invalid);
  await closed;
});
test("handoff framing takes only a small frame until the limit is raised", async () => {
  const stream = new PassThrough();
  const seen = [];
  const limit = () => (seen.length ? anyFrame() : 1024);
  receiveHandoffFrames(stream, limit, (message) => seen.push(message));
  stream.write(handoffFrame({ key: "k" }));
  stream.write(handoffFrame("x".repeat(4096)));
  assert.equal(seen.length, 2);
  const early = new PassThrough();
  const fail = () => assert.fail("no frame expected");
  receiveHandoffFrames(early, () => 1024, fail);
  const closed = once(early, "close");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(1025);
  early.write(header);
  await closed;
});
test(
  "the Windows wire can wake one working-page query but still requires a fresh matching observation",
  { timeout: 10000 },
  async (t) => {
    const task = await mkdtemp(join(tmpdir(), "formicand-watch-"));
    const dir = join(task, "sessions"),
      receiver = new BrowserHandoff(dir, "Watch", task);
    t.after(async () => {
      await receiver.close();
      await rm(task, { recursive: true, force: true });
    });
    await receiver.start();
    const [filename] = await readdir(dir);
    const { key } = JSON.parse(await readFile(join(dir, filename), "utf8"));
    const socket = createConnection(handoffPipe(filename.split(".")[0]));
    t.after(() => socket.destroy());
    const frames = readMessages(socket);
    const next = async () => (await frames.next()).value;
    const send = (value) => socket.write(handoffFrame(value));
    send({ key });
    assert.ok((await next()).capabilities.includes("observeChanges"));
    const capabilities = ["pageIdentity", "scopedObserve", "observeChanges"];
    send({ type: "client", version: "1.0.0", capabilities });
    send({ type: "browser" });
    const pageId = crypto.randomUUID();
    send({ type: "tab", pageId, pageKind: "working", origin: "https://example.test", title: "Test" });
    assert.deepEqual((await next()).capabilities, capabilities);
    for (let i = 0; i < 100 && !(await receiver.execute({ operation: "list" })).pages.length; i++)
      await delay(10);
    const vm = new CuaScriptController();
    t.after(() => vm.dispose());
    const result = vm.execute(
      { code: `const p=cua.chrome.use("${pageId}");return (await p.waitFor({name:"Done"})).controls[0].id` },
      async (_, params, signal) => {
        const details = await receiver.execute(handoffCommand.parse(params), signal);
        return { content: [], details, isError: !details.ok };
      }
    );
    for (let turn = 0; turn < 3; turn++) {
      const request = await next();
      assert.equal(request.type, "command");
      assert.equal(request.watchChanges, turn > 0 ? true : undefined);
      assert.deepEqual(request.command, { operation: "observe", query: { name: "Done" }, pageId });
      if (turn === 1) send({ type: "observation-changed", id: request.id });
      const text = JSON.stringify({
        controls: turn === 2 ? [{ id: "ready", role: "button", name: "Done" }] : []
      });
      send({
        type: "reply",
        id: request.id,
        result: { ok: true, dispatchStatus: "not_sent", pageId, pageKind: "working", text }
      });
    }
    const { details } = await result;
    assert.equal(details.value, "ready", details.error);
    assert.deepEqual(
      details.calls.map((c) => c.operation),
      ["observe", "observe", "observe"]
    );
    assert.equal(details.dispatchStatus, "not_sent");
  }
);

test("a connection without change notifications stays responsive and respects the poll budget", async () => {
  const change = new ObservationChange("w");
  assert.deepEqual(
    change.run(() => watchObservation({}, crypto.randomUUID(), "w", ["workingValue"])),
    {}
  );
  await change.wait(500, 100, AbortSignal.timeout(390));
  await assert.rejects(change.wait(700, 600, AbortSignal.timeout(245)), { name: "TimeoutError" });
  await change.wait(20, 600, AbortSignal.timeout(390));
  change.dispose();
});

test("observation notifications belong to one peer and request, and cancellation wins", async () => {
  const peer = {},
    other = {},
    id = crypto.randomUUID();
  const change = new ObservationChange("w");
  const request = () => watchObservation(peer, id, "w", ["observeChanges"]);
  assert.deepEqual(request(), {});
  change.run(() => {
    assert.deepEqual(watchObservation(peer, id, "w", []), {});
    assert.deepEqual(watchObservation(peer, id, "other", ["observeChanges"]), {});
    assert.deepEqual(request(), { watchChanges: true });
  });
  observationChanged(other, id);
  observationChanged(peer, "stale");
  await assert.rejects(change.wait(5000, 1, AbortSignal.timeout(15)), { name: "TimeoutError" });
  observationChanged(peer, id);
  await change.wait(5000, 1, AbortSignal.timeout(1000));
  const cancelled = new AbortController();
  const waiting = change.wait(5000, 1000, cancelled.signal);
  cancelled.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  change.dispose();
  const ended = new ObservationChange("w");
  ended.run(request);
  ended.dispose();
  assert.deepEqual(ended.run(request), {});
  observationChanged(peer, id);
  await assert.rejects(ended.wait(5000, 1, AbortSignal.timeout(15)), { name: "TimeoutError" });
});

test(
  "a browser that drops during an in-flight command leaves its result unknown",
  // Node also carries the Windows wire protocol over a local socket on Unix.
  { timeout: 15000 },
  async (t) => {
    const task = await mkdtemp(join(tmpdir(), "formicand-handoff-test-"));
    const dir = join(task, "sessions");
    const receiver = new BrowserHandoff(dir, "Test task", task, { task, roots: [task] });
    t.after(async () => {
      await receiver.close();
      await rm(task, { recursive: true, force: true });
    });
    assert.deepEqual((await receiver.execute({ operation: "list" })).pages, []);
    const [filename] = await readdir(dir);
    const { key } = JSON.parse(await readFile(join(dir, filename), "utf8"));
    const address = handoffPipe(filename.split(".")[0]);
    const wrong = createConnection(address);
    const rejected = once(wrong, "close");
    wrong.write(handoffFrame({ key: "wrong" }));
    await rejected;
    const socket = createConnection(address);
    const messages = [];
    let notify;
    const next = () =>
      messages.length
        ? Promise.resolve(messages.shift())
        : new Promise((r) => {
            notify = r;
          });
    receiveHandoffFrames(socket, anyFrame, (msg) => {
      if (notify) {
        const r = notify;
        notify = null;
        r(msg);
      } else messages.push(msg);
    });
    socket.write(handoffFrame({ key }));
    assert.equal((await next()).type, "connected");
    socket.write(handoffFrame({ type: "client", version: "1.0.0", browserName: "Chrome" }));
    socket.write(handoffFrame({ type: "browser" }));
    assert.equal((await next()).type, "browser-ready");
    const tab = {
      type: "tab",
      pageId: "6ab0b650-190b-4bd6-bf5f-627133ff012a",
      origin: "https://example.test",
      title: "Fixture"
    };
    socket.write(handoffFrame(tab));
    let page;
    for (let i = 0; i < 100 && !page; i++) {
      await new Promise((r) => setTimeout(r, 10));
      [page] = (await receiver.execute({ operation: "list" })).pages;
    }
    assert.equal(page.origin, tab.origin);
    for (const command of [
      { operation: "observe", target: "source", query: { read: "value", name: "Note" } },
      { operation: "observe", query: { read: "value", name: "Note" } },
      { operation: "observe", query: { name: "View", exact: false } },
      { operation: "click", elementId: "k", desiredChecked: true },
      { operation: "observe", query: { scope: "viewport" } }
    ]) {
      const unsupported = await receiver.execute({ ...command, pageId: page.pageId });
      assert.equal(unsupported.errorCode, "unsupported_capability");
      assert.equal(unsupported.dispatchStatus, "not_sent");
    }
    const read = receiver.execute({ operation: "observe", pageId: page.pageId });
    const command = await next();
    socket.write(
      handoffFrame({
        type: "reply",
        id: command.id,
        result: { ok: true, text: "fixture", dispatchStatus: "not_sent" }
      })
    );
    assert.equal((await read).text, "fixture");
    const shot = receiver.execute({ operation: "screenshot", pageId: page.pageId });
    const pixels = {
      image: "AAAA".repeat(700000),
      width: 500,
      height: 400,
      mimeType: "image/jpeg",
      shotId: crypto.randomUUID()
    };
    socket.write(
      handoffFrame({
        type: "reply",
        id: (await next()).id,
        result: { ok: true, text: "截图", dispatchStatus: "not_sent", ...pixels }
      })
    );
    const screenshot = await shot;
    for (const [field, value] of Object.entries(pixels))
      assert.ok(screenshot[field] === value, field + " arrived intact");

    const path = join(task, "fixture.txt");
    await writeFile(path, "download fixture");
    await utimes(path, 1, 1);
    const click = () =>
      receiver.execute({ operation: "click", pageId: page.pageId, elementId: "link", expectDownload: true });
    const stale = click();
    const download = { downloadId: 7, path, filename: "fixture.txt" };
    const replyDownload = async () => {
      const command = await next();
      assert.equal(command.type, "command");
      socket.write(
        handoffFrame({
          type: "reply",
          id: command.id,
          result: { ok: true, text: "", dispatchStatus: "sent", download }
        })
      );
    };
    await replyDownload();
    const failed = await stale;
    assert.equal(failed.ok, false);
    assert.equal(failed.dispatchStatus, "sent");
    assert.deepEqual(failed.check, { kind: "download", status: "unavailable" });
    assert.match(failed.text, /没能存进任务目录：下载文件早于本次操作/);
    await writeFile(path, "recent file");
    const fresh = click();
    await replyDownload(); // No cleanup acknowledgement for the stale file.
    const saved = await fresh;
    assert.match(saved.text, /download\.path.*文件/);
    assert.deepEqual(saved.check, { kind: "download", status: "condition_met" });
    assert.equal(await readFile(join(task, saved.download.path), "utf8"), "recent file");
    assert.deepEqual(await next(), { type: "download-saved", downloadId: 7 });
    const pending = receiver.execute({ operation: "click", pageId: page.pageId, elementId: "old-target" });
    await next();
    socket.destroy();
    assert.equal((await pending).dispatchStatus, "unknown");
    await assert.rejects(receiver.execute({ operation: "observe", pageId: page.pageId }), /标识/);
    await receiver.close();
    assert.deepEqual(await readdir(dir), []);
  }
);
