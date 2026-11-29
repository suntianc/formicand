import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { createConnection } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  BrowserHandoff,
  handoffFrame,
  handoffPipe,
  receiveHandoffFrames
} from "../dist/src/gui/browser-handoff.js";

test(
  "a handed tab belongs to one receiver, pauses pending work and disappears on disconnect",
  { skip: process.platform !== "win32", timeout: 15000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "formicand-handoff-test-"));
    const receiver = new BrowserHandoff(dir, "Test task");
    t.after(async () => {
      await receiver.close();
      await rm(dir, { recursive: true, force: true });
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
    receiveHandoffFrames(socket, (msg) => {
      if (notify) {
        const r = notify;
        notify = null;
        r(msg);
      } else messages.push(msg);
    });
    socket.write(handoffFrame({ key }));
    assert.equal((await next()).type, "connected");
    const state = { type: "state", origin: "https://example.test", title: "Fixture", paused: false };
    socket.write(handoffFrame(state));
    let page;
    for (let i = 0; i < 100 && !page; i++) {
      await new Promise((r) => setTimeout(r, 10));
      [page] = (await receiver.execute({ operation: "list" })).pages;
    }
    assert.equal(page.origin, state.origin);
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
    const pending = receiver.execute({ operation: "click", pageId: page.pageId, elementId: "old-target" });
    await next();
    socket.write(handoffFrame({ ...state, paused: true }));
    assert.equal((await pending).dispatchStatus, "unknown");
    await assert.rejects(receiver.execute({ operation: "observe", pageId: page.pageId }), /暂停/);
    socket.destroy();
    await receiver.close();
    assert.deepEqual(await readdir(dir), []);
  }
);
