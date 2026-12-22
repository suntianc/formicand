import { randomUUID } from "node:crypto";
import type { CDPSession, ElementHandle, Frame, Page } from "playwright-core";
import { BrowserUseError, type TargetCheck } from "./browser-error.js";

export interface FrameNode {
  frame: Frame;
  handle: ElementHandle;
}

const world = "Formicand.FrameReceipt";
const binding = "__formicandFrameReceipt";

// Executed in a private Chromium world. No selectors, text, input values or
// event objects cross the binding. Even a navigation in the site's own click
// handler cannot take back a fact already delivered to the host.
function listen(this: Element, sendName: string, key: string, leaf: boolean, expires: number) {
  const node = this,
    doc = node.ownerDocument;
  const send: unknown = Reflect.get(globalThis, sendName);
  if (typeof send !== "function" || doc !== document || !node.isConnected) return false;
  const signal = new AbortController();
  const options = { capture: true, passive: true, signal: signal.signal };
  const start = node.getBoundingClientRect();
  let raf = 0,
    moved = false,
    incomplete = false,
    sampled = false,
    last = performance.now();
  let down: { x: number; y: number; time: number; pointer: number } | undefined;
  function stop() {
    signal.abort();
    cancelAnimationFrame(raf);
    clearTimeout(timer);
  }
  const timer = setTimeout(stop, expires);
  function live() {
    if (signal.signal.aborted) return false;
    if (performance.now() - began < expires) return true;
    stop();
    return false;
  }
  const began = performance.now();
  function sample() {
    if (!live()) return;
    const rect = node.getBoundingClientRect();
    if (!node.isConnected || document !== doc || document.visibilityState === "hidden") incomplete = true;
    if (performance.now() - last > 100) incomplete = true;
    if (
      !moved &&
      (Math.abs(rect.left - start.left) > 0.5 ||
        Math.abs(rect.right - start.right) > 0.5 ||
        Math.abs(rect.top - start.top) > 0.5 ||
        Math.abs(rect.bottom - start.bottom) > 0.5)
    ) {
      moved = true;
      report("moved");
    }
  }
  const report = (fact: string) => send(key + ":" + fact);
  const frame = () => {
    sample();
    sampled = true;
    last = performance.now();
    if (live()) raf = requestAnimationFrame(frame);
  };
  const capture = (event: Event) => {
    if (!live() || !event.isTrusted) return;
    sample();
    if (
      !(event instanceof PointerEvent) ||
      event.pointerType !== "mouse" ||
      (!event.isPrimary && event.type === "pointerdown") ||
      event.button !== 0
    ) {
      report("conflict");
      return;
    }
    const path = event.composedPath();
    const hit = leaf ? path.includes(node) : event.target === node && node.localName === "iframe";
    if (event.type === "pointerdown") {
      if (down || !hit) report("conflict");
      down = { x: event.clientX, y: event.clientY, time: event.timeStamp, pointer: event.pointerId };
      report("down");
      return;
    }
    // Chromium rounds click coordinates to integer CSS pixels. Compare with
    // the down inside this document, without publishing or retaining a trace.
    if (
      !down ||
      event.pointerId !== down.pointer ||
      event.timeStamp < down.time ||
      Math.abs(event.clientX - down.x) > 1 ||
      Math.abs(event.clientY - down.y) > 1 ||
      event.detail !== 1 ||
      !hit
    )
      report("conflict");
    report(hit ? (leaf ? "target" : "container") : "other");
    down = undefined;
  };
  window.addEventListener("pointerdown", capture, options);
  window.addEventListener("click", capture, options);
  window.addEventListener("scroll", sample, options);
  for (let root = node.getRootNode(); root instanceof ShadowRoot; root = root.host.getRootNode())
    root.addEventListener("scroll", sample, options);
  window.addEventListener("pagehide", stop, options);
  raf = requestAnimationFrame(frame);
  return () => {
    sample();
    const complete = live() && sampled && !incomplete;
    stop();
    return complete;
  };
}

const unstable = () =>
  new BrowserUseError(
    "target_unstable",
    "The original frame or target is no longer actionable. Observe again."
  );

async function connect(page: Page, frame: Frame) {
  const session = await page.context().newCDPSession(frame.parentFrame() ? frame : page);
  const defaults = new Map<string, number>();
  session.on("Runtime.executionContextCreated", ({ context }) => {
    const data = context.auxData;
    if (data?.type === "default" && data.frameId) defaults.set(data.frameId, context.id);
  });
  try {
    await session.send("Runtime.enable");
    await session.send("Runtime.addBinding", { name: binding, executionContextName: world });
    return { session, defaults };
  } catch (error) {
    await Promise.allSettled([session.detach()]);
    throw error;
  }
}

// Playwright owns the original handle. Transfer that exact node into the
// private world by backend id, without adding an attribute to the DOM.
async function resolveNode(handle: ElementHandle, session: CDPSession, frameId: string, contextId: number) {
  const slot = "__fc" + randomUUID().replaceAll("-", "");
  await handle.evaluate((node, key) => {
    if (node.ownerDocument !== document || !node.isConnected) throw Error("detached");
    Object.defineProperty(window, key, { configurable: true, value: node });
  }, slot);
  try {
    const { result } = await session.send("Runtime.evaluate", {
      contextId,
      expression: "globalThis." + slot
    });
    if (!result.objectId || result.subtype !== "node") throw unstable();
    const { node } = await session.send("DOM.describeNode", { objectId: result.objectId, depth: 0 });
    const { executionContextId } = await session.send("Page.createIsolatedWorld", {
      frameId,
      worldName: world
    });
    const { object } = await session.send("DOM.resolveNode", {
      backendNodeId: node.backendNodeId,
      executionContextId
    });
    if (!object.objectId) throw unstable();
    return { objectId: object.objectId, executionContextId, childId: node.frameId };
  } finally {
    const unchanged = await handle.evaluate((node, key) => {
      const same = Reflect.get(window, key) === node;
      Reflect.deleteProperty(window, key);
      return same;
    }, slot);
    if (!unchanged) throw unstable();
  }
}

export async function frameReceipt(page: Page, nodes: FrameNode[], budget: () => number) {
  const sessions: CDPSession[] = [];
  const stops: (() => Promise<boolean>)[] = [];
  const events: { key: string; fact: string }[] = [];
  let accepting = false,
    closed = false,
    conflict = false,
    moved = false;
  const close = async () => {
    const results = await Promise.allSettled(stops.map((stop) => stop()));
    closed = true;
    await Promise.allSettled(sessions.map((session) => session.detach()));
    return results.every((result) => result.status === "fulfilled" && result.value);
  };
  try {
    let connection = await connect(page, nodes[0].frame);
    sessions.push(connection.session);
    let frameId: string | undefined = (await connection.session.send("Page.getFrameTree")).frameTree.frame.id;
    for (const [index, { frame, handle }] of nodes.entries()) {
      if (!frameId || frame.isDetached()) throw unstable();
      if (!connection.defaults.has(frameId)) {
        // An out-of-process iframe owns a separate debugging session.
        connection = await connect(page, frame);
        sessions.push(connection.session);
      }
      const { session, defaults } = connection;
      const contextId = defaults.get(frameId);
      if (contextId === undefined) throw unstable();
      const { objectId, executionContextId, childId } = await resolveNode(
        handle,
        session,
        frameId,
        contextId
      );
      const key = randomUUID();
      session.on("Runtime.bindingCalled", (event) => {
        if (
          closed ||
          event.name !== binding ||
          event.executionContextId !== executionContextId ||
          !event.payload.startsWith(key + ":")
        )
          return;
        const fact = event.payload.slice(key.length + 1);
        if (fact === "moved") moved = true;
        else if (!accepting) conflict = true;
        else if (events.length < 2) events.push({ key, fact });
        else conflict = true;
      });
      const { result } = await session.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: listen.toString(),
        arguments: [binding, key, index === nodes.length - 1, budget()].map((value) => ({ value }))
      });
      if (result.type !== "function" || !result.objectId) throw unstable();
      const stopId = result.objectId;
      stops.push(async () => {
        const done = await session.send("Runtime.callFunctionOn", {
          objectId: stopId,
          functionDeclaration: "function(){return this()}",
          returnByValue: true
        });
        return done.result.value === true;
      });
      frameId = childId;
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {
    start() {
      if (conflict || moved) throw unstable();
      accepting = true;
    },
    async finish() {
      const complete = await close();
      const [down, click] = events;
      const paired = !conflict && events.length === 2 && down.fact === "down" && down.key === click.key;
      const status =
        paired && click.fact === "target"
          ? "confirmed"
          : paired && click.fact === "container"
            ? "mismatch"
            : "unconfirmed";
      const targetCheck: TargetCheck = { status, ...(moved || complete ? { moved } : {}) };
      return { targetCheck, requiresObservation: status !== "confirmed" || moved || !complete };
    }
  };
}
