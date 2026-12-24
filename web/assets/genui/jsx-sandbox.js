import { fallback } from "./fallback.js";
import { localDom } from "./jsx-dom.js";

// Bound the number of runtimes even in a long, densely packed history. An
// evicted view stays on screen. Its next interaction restores local hook
// values in a fresh VM; no VM is ever shared between programs.
const LIMIT = 3;
const waiting = new Set();
const idle = new Set();
let active = 0;
function drain() {
  while (active < LIMIT && waiting.size) {
    const run = waiting.values().next().value;
    waiting.delete(run);
    active++;
    run();
  }
}

export function mountSandbox(canvas, source) {
  const root = document.createElement("div");
  root.className = "gu-root gu-sandbox";
  let events = [];
  let state;
  let worker;
  let timer;
  let visible = false;
  let busy = false;
  let closed = false;
  const paint = localDom(root, (event) => {
    if (closed) return;
    const last = events.at(-1);
    if (event.target.value !== undefined && last?.id === event.id) events.pop();
    if (events.length < 24) events.push(event);
    schedule();
  });
  const stop = () => {
    idle.delete(stop);
    clearTimeout(timer);
    worker?.terminate();
    worker = undefined;
  };
  function finish() {
    if (busy) {
      busy = false;
      active--;
    }
    clearTimeout(timer);
    if (visible && !closed && worker) idle.add(stop);
    else stop();
    schedule();
  }
  function dispose() {
    closed = true;
    observer.disconnect();
    document.removeEventListener("visibilitychange", visibility);
    waiting.delete(run);
    events.length = 0;
    finish();
  }
  function fail(message) {
    dispose();
    canvas.replaceChildren(fallback(message, source));
  }
  function receive({ data }) {
    if (closed) return;
    if (data.error) return fail(data.error);
    try {
      const output = JSON.parse(data.json);
      state = output.state;
      if (!Array.isArray(state)) throw new Error("无效的本地状态");
      paint(output.tree);
      if (root.parentNode !== canvas) canvas.replaceChildren(root);
      if (!output.interactive) {
        events.length = 0;
        stop();
      } else if (events.length && output.retired.length) {
        const retired = new Set(output.retired);
        events = events.filter((event) => !retired.has(event.id));
      }
    } catch (error) {
      return fail(error.message);
    }
    finish();
  }
  function run() {
    busy = true;
    idle.delete(stop);
    try {
      const fresh = !worker;
      if (fresh) {
        if (active + idle.size > LIMIT) idle.values().next().value();
        worker = new Worker("/assets/markdown/generated/shell/queen-jsx-worker.js", { type: "module" });
        worker.onmessage = receive;
        worker.onerror = () => fail("本地演算未能启动");
        worker.onmessageerror = () => fail("无法读取本地演算结果");
      }
      timer = setTimeout(() => fail("本地演算超时"), fresh ? 6000 : 1200);
      const event = events.shift();
      worker.postMessage(fresh ? { source, state, event } : { event });
    } catch (error) {
      fail(error.message);
    }
  }
  function schedule() {
    if (!busy && !closed && visible && (!state || events.length)) waiting.add(run);
    drain();
  }
  let intersecting = false;
  function visibility() {
    visible = intersecting && !document.hidden;
    if (!visible) {
      waiting.delete(run);
      if (!busy) stop();
    } else schedule();
  }
  const observer = new IntersectionObserver((entries) => {
    intersecting = entries.at(-1).isIntersecting;
    visibility();
  });
  observer.observe(canvas);
  document.addEventListener("visibilitychange", visibility);
  return { dispose };
}
