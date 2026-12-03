import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";

async function terminalPage(markup, pageText = "p".repeat(9500)) {
  const { document, window } = parseHTML(
    '<html><body><p></p><div class="xterm"><canvas></canvas>' + markup + "</div></body></html>"
  );
  document.querySelector("p").textContent = pageText;
  for (const el of document.querySelectorAll("*")) {
    el.checkVisibility = () => !el.closest("[hidden]") && el.style.opacity !== "0";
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
  return { document, observe };
}

test("observation retains an xterm viewport after lengthy page text", async () => {
  const { document, observe } = await terminalPage(
    '<div class="xterm-accessibility-tree"><div>Output</div><div>Second line</div><div>$ </div></div>'
  );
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

test("an empty or invisible accessibility tree falls back to rendered xterm rows", async () => {
  for (const [attributes, rows] of [
    ["", ""],
    ["", "<div>&nbsp;</div>"],
    ["", "<div hidden>hidden</div>"],
    ["hidden", "<div>Invisible history</div>"],
    ['style="opacity:0"', "<div>Invisible history</div>"]
  ]) {
    const { observe } = await terminalPage(
      `<div class="xterm-accessibility-tree" ${attributes}>${rows}</div>` +
        '<div class="xterm-rows"><div>Latest output</div></div>'
    );
    assert.match(observe().text, /Latest output/);
  }
});

test("blank accessibility rows do not duplicate a terminal that fits in the page excerpt", async () => {
  const { document, observe } = await terminalPage(
    '<div class="xterm-accessibility-tree"><div>start</div><div>&nbsp;</div><div>end</div></div>',
    ""
  );
  // Model Chromium's rendered text including xterm's non-breaking-space placeholder.
  const rendered = "p".repeat(8980) + "\nstart\n\u00a0\nend";
  Object.defineProperty(document.body, "innerText", { value: rendered });
  const snapshot = observe();
  assert.equal(snapshot.text, rendered);
  assert.equal(snapshot.truncated, false);
});

test("long terminal history retains the latest output and prompt within the text budget", async () => {
  const { observe } = await terminalPage(
    '<div class="xterm-rows"><div>' + "old ".repeat(2400) + "</div><div>Finished</div><div>$ </div></div>"
  );
  const snapshot = observe();
  assert.ok(snapshot.text.includes("Finished\n$ "));
  assert.ok(snapshot.text.length <= 9000);
  assert.equal(snapshot.truncated, true);
});
