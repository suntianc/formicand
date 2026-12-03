import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";

test("observation retains an xterm viewport after lengthy page text", async () => {
  const { document, window } = parseHTML(
    '<html><body><p></p><div class="xterm"><canvas></canvas>' +
      '<div class="xterm-accessibility-tree"><div>Output</div><div>Second line</div><div>$ </div></div>' +
      "</div></body></html>"
  );
  document.querySelector("p").textContent = "p".repeat(9500);
  for (const el of document.querySelectorAll("*")) {
    el.checkVisibility = () => true;
    el.getClientRects = () => [{}];
    el.getBoundingClientRect = () => ({ width: 320, height: 160 });
  }
  let connect, receive, reply;
  const source = await readFile(
    new URL("../scripts/browser-handoff/extension/page.js", import.meta.url),
    "utf8"
  );
  runInNewContext(source, {
    document,
    crypto,
    innerWidth: 640,
    innerHeight: 320,
    HTMLIFrameElement: window.HTMLIFrameElement,
    addEventListener() {},
    location: { origin: "https://example.test" },
    chrome: {
      runtime: {
        id: "fixture",
        onConnect: {
          addListener(fn) {
            connect = fn;
          }
        }
      }
    }
  });
  connect({
    sender: { id: "fixture" },
    name: "formicand-page",
    onDisconnect: { addListener() {} },
    onMessage: {
      addListener(fn) {
        receive = fn;
      }
    },
    postMessage(message) {
      reply = message;
    }
  });
  const observe = () => {
    receive({ type: "command", id: "test", cursor: "brief", command: { operation: "observe" } });
    assert.equal(reply.result.ok, true, reply.result.text);
    return JSON.parse(reply.result.text);
  };
  const tree = document.querySelector(".xterm-accessibility-tree");
  for (const renderer of ["xterm-accessibility-tree", "xterm-rows"]) {
    tree.className = renderer;
    const snapshot = observe();
    assert.ok(snapshot.text.includes("Output\nSecond line\n$ "));
    assert.equal(snapshot.nativeInput, true);
    assert.equal(snapshot.truncated, true);
    assert.equal(snapshot.text.length, 9000);
  }
  tree.remove();
  assert.equal(observe().text.includes("Output"), false);
});
