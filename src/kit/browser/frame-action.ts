import type { ElementHandle, Frame, JSHandle, Page } from "playwright-core";
import type { FrameWheels } from "./frame-wheel.js";
import { BrowserUseError } from "./browser-error.js";
import { frameReceipt, type FrameNode } from "./frame-receipt.js";

type FrameTarget = {
  target: ElementHandle;
  frame: Frame;
  validate(): Promise<void>;
  dispose(): Promise<unknown>;
};

function unstable() {
  return new BrowserUseError(
    "target_unstable",
    "Frame target is covered, changed or unstable. Observe its current state."
  );
}

async function checkPoint(nodes: FrameNode[]) {
  let point: { x: number; y: number } | null = null;
  for (const { handle } of [...nodes].reverse()) {
    point = await handle.evaluate((node, child: { x: number; y: number } | null) => {
      if (
        !(node instanceof Element) ||
        !node.isConnected ||
        !node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
        node.closest("[inert],[aria-disabled=true]") ||
        node.matches(":disabled")
      )
        return null;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      let x = rect.left + rect.width / 2,
        y = rect.top + rect.height / 2;
      if (child) {
        if (!(node instanceof HTMLIFrameElement) || !node.offsetWidth || !node.offsetHeight) return null;
        x = rect.left + ((node.clientLeft + child.x) * rect.width) / node.offsetWidth;
        y = rect.top + ((node.clientTop + child.y) * rect.height) / node.offsetHeight;
      }
      let hit = document.elementFromPoint(x, y);
      while (hit?.shadowRoot && !node.contains(hit)) {
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      return hit && (child ? hit === node : node.contains(hit)) ? { x, y } : null;
    }, point);
    if (!point) throw unstable();
  }
}

type Options = {
  page: Page;
  startedAt: number;
  timeoutMs: number;
  signal: AbortSignal;
  wheels?: FrameWheels;
  bind: (until: number, signal: AbortSignal) => Promise<FrameTarget>;
  dispatch: () => void;
  onTimeout: () => void;
};

async function nextFrame(frame: Frame, timeout: number, signal: AbortSignal) {
  const tick = await frame.waitForFunction(
    () => new Promise<boolean>((resolve) => requestAnimationFrame(() => resolve(true))),
    null,
    { timeout, signal }
  );
  await tick.dispose();
}

async function geometry(nodes: FrameNode[]) {
  const boxes = await Promise.all(nodes.map(({ handle }) => handle.boundingBox()));
  return boxes.flatMap((box) => {
    if (!box || box.width <= 0 || box.height <= 0) throw unstable();
    return [box.x, box.y, box.x + box.width, box.y + box.height];
  });
}
function stable(samples: number[][]) {
  // Compare the entire window. Pairwise deltas alone admit cumulative drift.
  return samples[0].every((_, i) => {
    const edges = samples.map((box) => box[i]);
    return Math.max(...edges) - Math.min(...edges) <= 0.5;
  });
}
function scrollWatcher(node: Node, ttl: number) {
  const controller = new AbortController();
  let revision = 0;
  const options = { capture: true, passive: true, signal: controller.signal };
  const record = () => revision++;
  addEventListener("scroll", record, options);
  for (let root = node.getRootNode(); root instanceof ShadowRoot; root = root.host.getRootNode())
    root.addEventListener("scroll", record, options);
  const timer = setTimeout(() => controller.abort(), ttl);
  return {
    read: () => (controller.signal.aborted ? -1 : revision),
    stop: () => {
      clearTimeout(timer);
      controller.abort();
    }
  };
}

async function settle(nodes: FrameNode[], signal: AbortSignal, remaining: () => number) {
  const samples: number[][] = [];
  const child = nodes.at(-1)!.frame;
  const watchers: JSHandle<ReturnType<typeof scrollWatcher>>[] = [];
  const dispose = () =>
    Promise.allSettled(
      watchers.map(async (w) => {
        try {
          await w.evaluate((x) => x.stop());
        } finally {
          await w.dispose();
        }
      })
    );
  const version = async () => {
    const revisions = await Promise.all(watchers.map((w) => w.evaluate((x) => x.read())));
    if (revisions.includes(-1)) throw unstable();
    return revisions.join("/");
  };
  let previous = "";
  try {
    for (const { handle } of nodes) watchers.push(await handle.evaluateHandle(scrollWatcher, remaining()));
    while (samples.length < 3) {
      await nextFrame(child, remaining(), signal);
      const boxes = await geometry(nodes);
      const current = await version();
      if (current !== previous || !stable([...samples, boxes])) samples.length = 0;
      samples.push(boxes);
      previous = current;
    }
    // Keep the observers through the last hit test. A scroll out and back
    // can produce identical boxes at the two ends of that interval.
    return {
      dispose,
      validate: async () => {
        if (!stable([...samples, await geometry(nodes)]) || (await version()) !== previous) throw unstable();
      }
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

// Only the plain, single left click inside a child frame uses this path.
// The same wall-clock budget covers discovery, scroll completion, preparation
// and the single Playwright call. Await its termination before releasing input.
export async function clickFrame({
  page,
  startedAt,
  timeoutMs,
  signal: external,
  wheels,
  bind,
  dispatch,
  onTimeout
}: Options) {
  const deadline = startedAt + (wheels ? Math.min(1500, timeoutMs / 2) : timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(
    () => {
      controller.abort();
      onTimeout();
    },
    Math.max(0, deadline - performance.now())
  );
  const signal = AbortSignal.any([external, controller.signal]);
  const remaining = () => {
    signal.throwIfAborted();
    const left = Math.floor(deadline - performance.now());
    if (left <= 0) throw unstable();
    return left;
  };
  const nodes: FrameNode[] = [];
  let binding: FrameTarget | undefined;
  let sampled: Awaited<ReturnType<typeof settle>> | undefined;
  let started = false;
  try {
    binding = await bind(Date.now() + remaining(), signal);
    nodes.push({ frame: binding.frame, handle: binding.target });
    for (let child = binding.frame; child.parentFrame();) {
      const parent = child.parentFrame()!;
      nodes.unshift({ frame: parent, handle: await child.frameElement() });
      child = parent;
    }
    if (wheels) {
      await wheels.wait(page, remaining, signal);
      for (const [i, ancestor] of nodes.slice(0, -1).entries()) {
        await ancestor.handle.scrollIntoViewIfNeeded({ timeout: remaining(), signal });
        await nextFrame(nodes[i + 1].frame, remaining(), signal);
      }
      await binding.validate();
    }
    await binding.target.waitForElementState("enabled", { timeout: remaining(), signal });
    await binding.target.scrollIntoViewIfNeeded({ timeout: remaining(), signal });
    await binding.validate();
    if (wheels) sampled = await settle(nodes, signal, remaining);
    await checkPoint(nodes);
    const receipt = await frameReceipt(page, nodes, remaining);
    try {
      await binding.validate();
      await checkPoint(nodes);
      await sampled?.validate();
      const timeout = wheels ? Math.min(450, remaining()) : remaining();
      receipt.start();
      dispatch();
      started = true;
      await binding.target.click({ timeout, signal, ...(wheels && { scroll: "none" as const }) });
    } catch (error) {
      const outcome = await receipt.finish();
      if (!started) throw error;
      throw new BrowserUseError(
        "browser_failed",
        "The frame click was interrupted. Check the result before continuing.",
        outcome.targetCheck.status === "unconfirmed" ? "unknown" : "sent",
        true,
        outcome.targetCheck
      );
    }
    return await receipt.finish();
  } catch (error) {
    if (
      external.aborted ||
      (error instanceof BrowserUseError &&
        (error.dispatchStatus !== "not_sent" || error.errorCode === "ambiguous_target"))
    )
      throw error;
    throw unstable();
  } finally {
    await sampled?.dispose();
    await Promise.allSettled(nodes.slice(0, -1).map(({ handle }) => handle.dispose()));
    await binding?.dispose();
    clearTimeout(timer);
  }
}
