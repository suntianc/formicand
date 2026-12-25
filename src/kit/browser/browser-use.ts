import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { chromiumEnvironment, installedChromium } from "./chromium-executable.js";
import { setTimeout as delay } from "node:timers/promises";
import {
  type Browser,
  type BrowserContext,
  type Download,
  type ElementHandle,
  type Frame,
  type Locator,
  type Page,
  type Request
} from "playwright-core";
import {
  browserInputs,
  browserUrl,
  BrowserUseError,
  type BrowserAction,
  type BrowserCondition,
  type BrowserLocator,
  type BrowserLocatorAtom,
  type BrowserObservationMode,
  type BrowserOperation
} from "./browser-contracts.js";
import { maskFieldText, sampleContent } from "./browser-reads.js";
import { clickFrame } from "./frame-action.js";
import { FrameWheels } from "./frame-wheel.js";
import type { TargetCheck } from "./browser-error.js";
import { maxDownloadBytes, saveTaskDownload } from "./task-download.js";

export interface BrowserUseOptions {
  taskDirectory: string;
  /** Trusted host configuration only; never a model tool argument. */
  executablePath?: string;
  headless?: boolean;
  maxDownloadBytes?: number;
  /** Host-only rollout switch. Disabling preparation still keeps target receipts. */
  framePrevention?: boolean;
}
type ConditionSample = { met: boolean; count?: number; fieldValue?: string | boolean; texts?: string[] };
type Dispatch = "not_sent" | "sent" | "unknown";
type TargetAction = Extract<BrowserAction, { target: unknown }>;
/** What an input is known to have done, beyond being sent. */
interface Outcome {
  checked?: boolean;
  download?: Record<string, unknown>;
}
interface OperationInput {
  pageId?: string;
  url?: string;
  action?: BrowserAction;
  condition?: BrowserCondition;
  timeoutMs?: number;
  observation?: BrowserObservationMode;
  observationId?: string;
  frameId?: string;
}
/** One operation: its limits, and what is known of its input so far. */
interface Run {
  signal: AbortSignal;
  mode: BrowserObservationMode;
  timeoutMs: number;
  startedAt: number;
  end: number;
  remaining(): number;
  dispatched: Dispatch;
  deadlineExceeded: boolean;
  abort(): void;
  requests?: ReturnType<typeof watchActionRequests>;
  targetCheck?: TargetCheck;
  /** The page of a click inside a frame, which outlives a cancelled click. */
  framePage?: Page;
  frameEpoch?: number;
}
const MAX_SNAPSHOT_CHARS = 64_000;

async function checkedState(target: ElementHandle, afterClick = false): Promise<boolean> {
  const state = await target.evaluate((el) => {
    if (!(el instanceof Element) || !el.isConnected) return null;
    if (el instanceof HTMLInputElement && el.type === "checkbox") return el.indeterminate ? null : el.checked;
    if (!el.matches('[role="checkbox"],[role="switch"]')) return null;
    const value = el.getAttribute("aria-checked");
    return value === "true" ? true : value === "false" ? false : null;
  });
  if (state !== null) return state;
  if (afterClick)
    throw new BrowserUseError(
      "check_failed",
      "Checkbox changed or disappeared. Observe the page.",
      "sent",
      true
    );
  throw new BrowserUseError(
    "invalid_target",
    "Use desiredChecked on a checkbox or switch with a definite state."
  );
}

// Capture short responses started during the input. An existing request,
// another tab or a background poll must not hold the feedback indefinitely.
// This only affects capture timing. Completion still needs a page condition.
function watchActionRequests(page: Page, dispatching: () => boolean) {
  const pending = new Set<Request>();
  let ready: (() => void) | undefined;
  function start(request: Request) {
    if (dispatching() && (request.resourceType() === "xhr" || request.resourceType() === "fetch"))
      pending.add(request);
  }
  function finish(request: Request) {
    if (pending.delete(request) && !pending.size) ready?.();
  }
  page.on("request", start);
  page.on("requestfinished", finish);
  page.on("requestfailed", finish);
  return {
    async wait(remaining: number, signal: AbortSignal) {
      page.off("request", start);
      const budget = Math.min(200, Math.floor(remaining / 3));
      if (!pending.size || !budget) return;
      signal.throwIfAborted();
      await new Promise<void>((resolve) => {
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        }
        const timer = setTimeout(done, budget);
        ready = done;
        signal.addEventListener("abort", done, { once: true });
      });
      signal.throwIfAborted();
    },
    dispose() {
      page.off("request", start);
      page.off("requestfinished", finish);
      page.off("requestfailed", finish);
    }
  };
}

/** Task-owned ephemeral Chromium. No user profiles, CDP attachment or page evaluation API. */
export class BrowserUse {
  private browser?: Browser;
  private context?: BrowserContext;
  private launching?: Promise<void>;
  private cleaning?: Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();
  private active?: AbortController;
  private disposed = false;
  private generation = 0;
  private readonly pages = new Map<string, Page>();
  private readonly pageInfo = new WeakMap<Page, { pageId: string; openedOrder: number }>();
  private nextOpenOrder = 1;
  private readonly openers = new Map<string, string>();
  private readonly frameIds = new WeakMap<Frame, string>();
  private readonly observationEpochs = new WeakMap<Page, number>();
  private readonly wheels = new FrameWheels();
  private readonly registrations = new Set<Promise<void>>();
  // A queued read can only acknowledge actions completed before the caller
  // requested it. Feedback and wait conditions never acknowledge an action.
  private sequence = 0;
  private finished = 0;
  private readonly needsObservation = new Map<string, number>();
  private readonly observations = new Map<
    string,
    { id: string; at: number; width: number; height: number; url: string }
  >();
  private readonly expectedDownloads = new Set<Page>();
  private readonly events: Array<{ type: string; status: string; url?: string }> = [];
  private readonly maxDownloadBytes: number;

  constructor(private readonly options: BrowserUseOptions) {
    this.maxDownloadBytes = options.maxDownloadBytes ?? maxDownloadBytes;
    if (!Number.isSafeInteger(this.maxDownloadBytes) || this.maxDownloadBytes < 1)
      throw new Error("Invalid browser download byte limit");
  }

  /** Serialized public operations are also the scripting SDK's backend boundary. */
  execute(
    operation: BrowserOperation,
    input: unknown,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    return this.executeWithFeedback(operation, input, signal, (result) => result);
  }

  // Keep feedback delivery in the same queue as the input. A captured image
  // can still be cancelled or become stale while the tool prepares its reply.
  executeWithFeedback<T>(
    operation: BrowserOperation,
    input: unknown,
    signal: AbortSignal | undefined,
    deliver: (result: Record<string, unknown>) => T | Promise<T>
  ): Promise<T> {
    const schema = browserInputs[operation];
    const parsed = schema.safeParse(input);
    if (!parsed.success)
      return Promise.reject(new BrowserUseError("invalid_argument", `Invalid ${operation} input`));
    const generation = this.generation;
    const observedThrough = this.finished;
    const queued = this.tail.then(async () => {
      if (this.disposed) throw new BrowserUseError("closed", "Browser Use controller is closed");
      if (generation !== this.generation)
        throw new BrowserUseError("session_changed", "Browser session changed; reopen a current Task page");
      if (signal?.aborted) throw new BrowserUseError("cancelled", "Browser operation cancelled");
      // The queue already owns this Task's live tab map. Listing must not launch
      // a browser, capture a page or clear a pending observation requirement.
      if ("list" in parsed.data && parsed.data.list) return { pages: this.pageList() };
      const local = new AbortController();
      this.sequence++;
      this.active = local;
      const combined = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
      const value = parsed.data as OperationInput;
      const timeoutMs = value.timeoutMs ?? (operation === "browser_wait" ? 5000 : 10_000);
      const end = Date.now() + timeoutMs;
      let closingFrame: NodeJS.Timeout | undefined;
      const run: Run = {
        signal: combined,
        mode: value.observation ?? "both",
        timeoutMs,
        startedAt: performance.now(),
        end,
        remaining: () => Math.max(1, end - Date.now()),
        dispatched: "not_sent",
        deadlineExceeded: false,
        abort: () => {
          if (run.framePage) {
            // Playwright receives the abort signal. Bound a stuck document's
            // cleanup without discarding the user's other isolated pages.
            const page = run.framePage;
            if (closingFrame) return;
            closingFrame = setTimeout(() => {
              void page.close().catch((error: unknown) =>
                this.event({
                  type: "page",
                  status:
                    error instanceof Error && error.name === "TimeoutError" ? "close_timeout" : "close_failed"
                })
              );
            }, 1000);
            return;
          }
          // eslint-disable-next-line no-restricted-syntax -- 中止触发的关闭是尽力清理；clear() 已先重置浏览器与页面状态，操作本身会以 cancelled 抛出
          void this.clear().catch(() => {});
        }
      };
      combined.addEventListener("abort", run.abort, { once: true });
      // Locator/navigation waits use the shared deadline; this bounds launch/download IO too.
      const timer = setTimeout(() => {
        run.deadlineExceeded = true;
        local.abort();
      }, timeoutMs + 2000);
      try {
        return await this.perform(operation, value, run, observedThrough);
      } catch (error) {
        throw await this.failure(error, value, run);
      } finally {
        clearTimeout(closingFrame);
        run.requests?.dispose();
        clearTimeout(timer);
        combined.removeEventListener("abort", run.abort);
        if (this.active === local) this.active = undefined;
      }
    });
    const completed = queued
      .then(async (result: Record<string, unknown>) => {
        const pageId = "pageId" in parsed.data ? parsed.data.pageId : undefined;
        const page = pageId ? this.pages.get(pageId) : undefined;
        const epoch = page && this.observationEpochs.get(page);
        try {
          const response = await deliver(result);
          signal?.throwIfAborted();
          if (
            page &&
            result.observationStatus === "captured" &&
            (page.isClosed() || this.observationEpochs.get(page) !== epoch)
          )
            throw new BrowserUseError(
              "observation_changed",
              "Page changed before feedback was delivered. Observe again.",
              result.dispatchStatus === "sent" ? "sent" : "not_sent",
              true
            );
          return response;
        } catch (error) {
          if (pageId && (result.dispatchStatus === "sent" || result.observationStatus === "captured"))
            this.requireObservation(pageId);
          throw error;
        }
      })
      .finally(() => {
        this.finished = this.sequence;
      });
    // eslint-disable-next-line no-restricted-syntax -- 队列尾只负责串行化，失败由返回的 completed 传给调用方
    this.tail = completed.catch(() => {});
    return completed;
  }

  /** Open, close and look need no input; the rest act on a page. */
  private async perform(
    operation: BrowserOperation,
    value: OperationInput,
    run: Run,
    observedThrough: number
  ): Promise<Record<string, unknown>> {
    if (operation === "browser_close") {
      if (!value.pageId) {
        await this.clear();
        return { closed: "all", pages: [] };
      }
      const page = this.page(value.pageId);
      await page.close();
      if (!this.pages.size) await this.clear();
      return { closed: value.pageId, pages: this.pageList() };
    }
    if (operation === "browser_open") return this.open(value, run);
    const page = this.page(value.pageId!);
    if (operation === "browser_observe")
      return this.observe(
        value.pageId!,
        run.remaining(),
        run.signal,
        run.mode,
        value.frameId,
        observedThrough
      );
    if (operation === "browser_wait") return this.waitFor(page, value, run);
    return this.act(page, value, run);
  }

  private async open(value: OperationInput, run: Run): Promise<Record<string, unknown>> {
    const url = browserUrl(value.url!);
    await this.ensure(run.remaining(), run.signal);
    if (this.pages.size >= 8)
      throw new BrowserUseError("page_limit", "Browser Use supports at most 8 pages per Task controller");
    const page = await this.context!.newPage();
    const pageId = this.registerPage(page);
    if (!pageId || page.isClosed()) throw new BrowserUseError("page_limit", "Browser page limit reached");
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: run.remaining(), signal: run.signal });
    } catch (error) {
      this.pages.delete(pageId);
      // eslint-disable-next-line no-restricted-syntax -- 导航失败的页面已被移出 pages，关闭失败由下面重新抛出的导航错误承接
      await page.close().catch(() => {});
      throw error;
    }
    try {
      return await this.observe(pageId, run.remaining(), run.signal, run.mode, value.frameId);
    } catch (error) {
      if (!(error instanceof BrowserUseError) || error.errorCode !== "observation_changed") throw error;
      // DOMContentLoaded can precede initial iframe navigation. Recapture once,
      // without replaying navigation or input, so open can return a stable pageId.
      return await this.observe(pageId, run.remaining(), run.signal, run.mode, value.frameId);
    }
  }

  private async waitFor(page: Page, value: OperationInput, run: Run): Promise<Record<string, unknown>> {
    const condition = value.condition!;
    if (condition.type === "url") browserUrl(condition.url);
    else if (value.frameId) condition.target.frameId ??= value.frameId;
    const started = Date.now();
    let sample: ConditionSample;
    for (;;) {
      run.signal.throwIfAborted();
      sample = await this.checkCondition(page, condition);
      if (sample.met || Date.now() >= run.end) break;
      await delay(Math.min(50, run.remaining()), undefined, { signal: run.signal });
    }
    return await this.after(
      value.pageId!,
      {
        status: sample.met ? "condition_met" : "timeout",
        elapsedMs: Date.now() - started,
        condition,
        ...(sample.count !== undefined ? { count: sample.count } : {}),
        ...(sample.texts ? { texts: sample.texts } : {}),
        ...(sample.fieldValue !== undefined ? { fieldValue: sample.fieldValue } : {})
      },
      run.remaining(),
      run.signal,
      run.mode,
      value.frameId
    );
  }

  private async act(page: Page, value: OperationInput, run: Run): Promise<Record<string, unknown>> {
    if (this.needsObservation.has(value.pageId!))
      throw new BrowserUseError(
        "observation_required",
        "Previous input or feedback is uncertain; observe this page before another action",
        "not_sent",
        true
      );
    const action = value.action!;
    const coordinate = action.type === "click_at" || action.type === "drag" || action.type === "scroll";
    if (coordinate) this.validateCoordinates(value.pageId!, value.observationId, action);
    this.observations.delete(value.pageId!);
    let outcome: Outcome = {};
    if (
      run.mode !== "none" &&
      action.type !== "navigate" &&
      action.type !== "scroll" &&
      !(action.type === "click" && action.expectDownload)
    )
      run.requests = watchActionRequests(page, () => run.dispatched !== "not_sent");
    if (action.type === "navigate") {
      const url = browserUrl(action.url);
      run.dispatched = "unknown";
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: run.remaining(), signal: run.signal });
      run.dispatched = "sent";
    } else if (coordinate) {
      run.dispatched = "unknown";
      await this.moveMouse(page, action, run);
      run.dispatched = "sent";
      run.signal.throwIfAborted();
    } else {
      // A frame-bound action must never default to the main page. An explicit
      // target can still differ from the frame requested for feedback.
      if (value.frameId) action.target.frameId ??= value.frameId;
      if (
        action.type === "click" &&
        !action.double &&
        action.button !== "right" &&
        action.desiredChecked === undefined &&
        !action.expectDownload &&
        this.frame(page, action.target.frameId).parentFrame()
      )
        await this.clickInFrame(page, value.pageId!, action, run);
      else outcome = await this.actOnTarget(page, action, run);
    }
    // Raw mouse input can resolve before Chromium reports the handler's
    // requests. Use a read-only browser round trip, like the handle disposal
    // above, before freezing the pending set. No fixed delay on local clicks.
    if (coordinate && run.requests) await page.title();
    if (run.dispatched === "sent") await run.requests?.wait(run.remaining(), run.signal);
    run.signal.throwIfAborted();
    if (run.targetCheck && run.frameEpoch !== this.observationEpochs.get(page))
      this.requireObservation(value.pageId!);
    return await this.after(
      value.pageId!,
      {
        dispatchStatus: run.dispatched,
        dispatched: run.dispatched === "sent",
        ...(run.targetCheck && { targetCheck: run.targetCheck }),
        currentTarget: { kind: "page", pageId: value.pageId },
        check:
          outcome.checked !== undefined
            ? { kind: "checked", status: "condition_met" }
            : outcome.download
              ? { kind: "download", status: "condition_met" }
              : { kind: "none", status: "not_requested" },
        ...(outcome.checked !== undefined && { checked: outcome.checked }),
        ...(outcome.download ? { download: outcome.download } : {})
      },
      run.remaining(),
      run.signal,
      run.mode,
      value.frameId
    );
  }

  private async moveMouse(
    page: Page,
    action: Extract<BrowserAction, { type: "click_at" | "drag" | "scroll" }>,
    run: Run
  ) {
    if (action.type === "click_at")
      await page.mouse.click(action.x, action.y, { button: action.button ?? "left" });
    else if (action.type === "scroll") {
      await page.mouse.move(action.x, action.y);
      if (this.options.framePrevention !== false) await this.wheels.begin(page, this.sequence, action);
      run.signal.throwIfAborted();
      await page.mouse.wheel(action.deltaX, action.deltaY);
    } else {
      await page.mouse.move(action.from.x, action.from.y);
      await page.mouse.down();
      try {
        await page.mouse.move(action.to.x, action.to.y, { steps: 12 });
      } finally {
        await page.mouse.up();
      }
    }
  }

  private async clickInFrame(
    page: Page,
    pageId: string,
    action: Extract<BrowserAction, { type: "click" }>,
    run: Run
  ) {
    run.framePage = page;
    run.frameEpoch = this.observationEpochs.get(page);
    const outcome = await clickFrame({
      page,
      startedAt: run.startedAt,
      timeoutMs: run.timeoutMs,
      signal: run.signal,
      wheels: this.options.framePrevention !== false ? this.wheels : undefined,
      bind: (until, signal) => this.actionTarget(page, action.target, until, signal),
      onTimeout: run.abort,
      dispatch: () => {
        run.dispatched = "unknown";
      }
    });
    run.dispatched = "sent";
    run.targetCheck = outcome.targetCheck;
    if (outcome.requiresObservation) this.requireObservation(pageId);
  }

  /** Act on one control in the page or a frame, bound for as long as the input takes. */
  private async actOnTarget(page: Page, action: TargetAction, run: Run): Promise<Outcome> {
    const binding = await this.actionTarget(page, action.target, run.end, run.signal);
    const { target } = binding;
    // A trial click can still reach an early window capture listener.
    // Prepare without input, then verify the binding after any scroll.
    const prepareClick = async () => {
      await target.waitForElementState("enabled", { timeout: run.remaining(), signal: run.signal });
      await target.scrollIntoViewIfNeeded({ timeout: run.remaining(), signal: run.signal });
      await binding.validate();
    };
    try {
      if (action.type === "click" && action.desiredChecked !== undefined)
        return { checked: await this.setChecked(target, action.desiredChecked, prepareClick, run) };
      if (action.type === "click") {
        await prepareClick();
        return { download: await this.click(page, target, action, run) };
      }
      await target.waitForElementState("visible", { timeout: run.remaining(), signal: run.signal });
      await target.waitForElementState(action.type === "fill" ? "editable" : "enabled", {
        timeout: run.remaining(),
        signal: run.signal
      });
      await binding.validate();
      run.dispatched = "unknown";
      if (action.type === "fill")
        await target.fill(action.value, { timeout: run.remaining(), signal: run.signal });
      else if (action.type === "press")
        await target.press(action.key, { timeout: run.remaining(), signal: run.signal });
      else await target.selectOption(action.value, { timeout: run.remaining(), signal: run.signal });
      run.dispatched = "sent";
      return {};
    } finally {
      await binding.dispose();
    }
  }

  private async setChecked(
    target: ElementHandle,
    desired: boolean,
    prepareClick: () => Promise<void>,
    run: Run
  ): Promise<boolean> {
    let checked = await checkedState(target);
    if (checked !== desired) {
      await prepareClick();
      checked = await checkedState(target);
    }
    if (checked !== desired) {
      run.dispatched = "unknown";
      await target.setChecked(desired, { timeout: run.remaining(), signal: run.signal });
      run.dispatched = "sent";
      checked = await checkedState(target, true);
      if (checked !== desired)
        throw new BrowserUseError("check_failed", "Checkbox reverted. Observe the page.", "sent", true);
    }
    return checked;
  }

  /** Click, and save the download when one is expected. */
  private async click(
    page: Page,
    target: ElementHandle,
    action: Extract<BrowserAction, { type: "click" }>,
    run: Run
  ): Promise<Record<string, unknown> | undefined> {
    let download: Record<string, unknown> | undefined;
    const listening = new AbortController();
    let received: Download | undefined;
    if (action.expectDownload) this.expectedDownloads.add(page);
    // Register before input so an immediate download cannot be missed.
    const pending = action.expectDownload
      ? page
          .waitForEvent("download", {
            timeout: run.remaining(),
            signal: AbortSignal.any([run.signal, listening.signal])
          })
          .then(
            (item) => {
              received = item;
              return { item };
            },
            (error) => ({ error })
          )
      : undefined;
    try {
      run.dispatched = "unknown";
      await target.click({
        timeout: run.remaining(),
        signal: run.signal,
        button: action.button ?? "left",
        clickCount: action.double ? 2 : 1
      });
      run.dispatched = "sent";
      if (pending) {
        const event = await pending;
        if ("error" in event)
          throw new BrowserUseError(
            "download_timeout",
            "Expected download did not arrive; input was sent. Reobserve before any further action.",
            "sent",
            true
          );
        download = await this.saveDownload(event.item, run.signal);
      }
    } finally {
      listening.abort();
      this.expectedDownloads.delete(page);
      // eslint-disable-next-line no-restricted-syntax -- 下载已落盘或操作已失败；取消未保存的下载属清理，失败不影响已经确定的返回或抛出结果
      if (received && !download) await received.cancel().catch(() => {});
    }
    return download;
  }

  /** What to report for a failed operation, including whether its input may have landed. */
  private async failure(error: unknown, value: OperationInput, run: Run): Promise<unknown> {
    const certainty =
      error instanceof BrowserUseError && error.dispatchStatus !== "not_sent"
        ? error.dispatchStatus
        : run.dispatched;
    if (error instanceof BrowserUseError) run.targetCheck ??= error.targetCheck;
    if (value.pageId && certainty !== "not_sent") {
      this.requireObservation(value.pageId);
    }
    const requiresObservation =
      certainty !== "not_sent" || Boolean(value.pageId && this.needsObservation.has(value.pageId));
    if (run.signal.aborted) {
      if (!run.framePage) await this.clear();
      return new BrowserUseError(
        run.deadlineExceeded ? "timeout" : "cancelled",
        run.deadlineExceeded ? "Browser operation timed out" : "Browser operation cancelled",
        certainty,
        requiresObservation,
        run.targetCheck
      );
    }
    if (error instanceof BrowserUseError) {
      if (certainty !== error.dispatchStatus || (requiresObservation && !error.requiresObservation))
        return new BrowserUseError(error.errorCode, error.message, certainty, true, run.targetCheck);
      return error;
    }
    if (
      value.action?.type === "click" &&
      value.action.desiredChecked !== undefined &&
      run.dispatched !== "not_sent"
    )
      return new BrowserUseError(
        "check_failed",
        "Could not confirm the requested state. Observe the page.",
        run.dispatched,
        true
      );
    return new BrowserUseError(
      "browser_failed",
      "Browser operation failed; inspect the target and explicit wait conditions",
      certainty,
      requiresObservation,
      run.targetCheck
    );
  }

  private event(item: { type: string; status: string; url?: string }) {
    this.events.push(item);
    if (this.events.length > 8) this.events.shift();
  }
  private page(pageId: string): Page {
    const page = this.pages.get(pageId);
    if (!page || page.isClosed())
      throw new BrowserUseError(
        "page_not_found",
        "Unknown or closed pageId. List this Task's pages with browser_observe({list:true}) or cua.browser.list()."
      );
    return page;
  }
  private pageList() {
    return [...this.pages].map(([pageId, page]) => ({
      pageId,
      openedOrder: this.pageInfo.get(page)?.openedOrder,
      ...(this.openers.has(pageId) ? { openerPageId: this.openers.get(pageId) } : {}),
      url: page.url().slice(0, 8192),
      ...(page.url().length > 8192 ? { urlTruncated: true } : {})
    }));
  }
  private registerPage(page: Page): string | undefined {
    const existing = this.pageInfo.get(page);
    if (existing) return existing.pageId;
    if (this.pages.size >= 8 || this.disposed) {
      this.event({ type: "popup", status: "closed_page_limit", url: page.url().slice(0, 2048) });
      // eslint-disable-next-line no-restricted-syntax -- 超出页面上限的弹出页只做关闭清理，关闭失败不影响已记录 closed_page_limit 事件与后续登记流程
      const closing = page.close().catch(() => {});
      this.registrations.add(closing);
      void closing.finally(() => this.registrations.delete(closing));
      return undefined;
    }
    const pageId = `page_${randomUUID()}`;
    this.pages.set(pageId, page);
    this.pageInfo.set(page, { pageId, openedOrder: this.nextOpenOrder++ });
    this.observationEpochs.set(page, 0);
    const invalidate = () => {
      this.wheels.clear(page);
      this.observationEpochs.set(page, (this.observationEpochs.get(page) ?? 0) + 1);
      this.observations.delete(pageId);
    };
    page.on("framenavigated", invalidate);
    page.on("frameattached", invalidate);
    page.on("framedetached", invalidate);
    page.once("close", () => {
      this.pages.delete(pageId);
      this.openers.delete(pageId);
      this.needsObservation.delete(pageId);
      invalidate();
    });
    page.on("download", (download) => {
      if (!this.expectedDownloads.has(page)) {
        this.event({ type: "download", status: "cancelled_unrequested" });
        // eslint-disable-next-line no-restricted-syntax -- 未请求的下载已被拒绝，取消失败不影响已记录 cancelled_unrequested 事件，页面继续可用
        void download.cancel().catch(() => {});
      }
    });
    const registration = page
      .opener()
      .then((opener) => {
        const openerPageId = opener && this.pageInfo.get(opener)?.pageId;
        if (openerPageId && this.pages.has(pageId)) {
          this.openers.set(pageId, openerPageId);
          this.event({ type: "popup", status: "opened", url: page.url().slice(0, 2048) });
        }
      })
      // eslint-disable-next-line no-restricted-syntax -- opener 查询只是补充 openerPageId 元数据；注册 Promise 会被 observe 的 Promise.all 等待，失败必须就地结束而不是让观察失败
      .catch(() => {});
    this.registrations.add(registration);
    void registration.finally(() => this.registrations.delete(registration));
    return pageId;
  }
  private frameId(frame: Frame) {
    let id = this.frameIds.get(frame);
    if (!id) {
      id = `frame_${randomUUID()}`;
      this.frameIds.set(frame, id);
    }
    return id;
  }
  private frame(page: Page, frameId?: string): Frame {
    if (!frameId) return page.mainFrame();
    const frame = page.frames().find((item) => this.frameIds.get(item) === frameId);
    if (!frame || frame.isDetached())
      throw new BrowserUseError("frame_not_found", "Frame is detached or does not belong to this page");
    return frame;
  }
  private validateCoordinates(pageId: string, observationId: string | undefined, action: BrowserAction) {
    const observed = this.observations.get(pageId),
      viewport = this.page(pageId).viewportSize();
    if (
      !observed ||
      observed.id !== observationId ||
      Date.now() - observed.at > 30_000 ||
      observed.url !== this.page(pageId).url() ||
      viewport?.width !== observed.width ||
      viewport.height !== observed.height
    )
      throw new BrowserUseError(
        "stale_observation",
        "Coordinate input requires this page's fresh screenshot observationId",
        "not_sent",
        true
      );
    const points =
      action.type === "drag"
        ? [action.from, action.to]
        : action.type === "click_at" || action.type === "scroll"
          ? [action]
          : [];
    if (points.some((point) => point.x >= observed.width || point.y >= observed.height))
      throw new BrowserUseError("invalid_argument", "Coordinates are outside the observed CSS viewport");
  }
  private async ensure(timeout: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.cleaning) await this.cleaning;
    if (this.context && this.browser?.isConnected()) return;
    if (!this.launching) {
      const generation = this.generation;
      this.launching = (async () => {
        const { chromium } = await import("playwright-core");
        const executablePath =
          this.options.executablePath ??
          process.env.FORMICAND_BROWSER_EXECUTABLE ??
          installedChromium(chromium.executablePath(), this.options.headless !== false);
        if (!isAbsolute(executablePath))
          throw new BrowserUseError(
            "browser_unavailable",
            "FORMICAND_BROWSER_EXECUTABLE must be an absolute host-configured executable path"
          );
        try {
          await access(executablePath, constants.X_OK);
        } catch {
          throw new BrowserUseError(
            "browser_unavailable",
            "The isolated browser is unavailable. Check the application installation or configure FORMICAND_BROWSER_EXECUTABLE with an absolute browser path."
          );
        }
        let browser: Browser | undefined;
        try {
          browser = await chromium.launch({
            executablePath,
            env: chromiumEnvironment(executablePath),
            headless: this.options.headless ?? true,
            timeout
          });
          const context = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            deviceScaleFactor: 1,
            acceptDownloads: true,
            serviceWorkers: "block"
          });
          if (generation !== this.generation || this.disposed || signal.aborted) {
            await browser.close();
            signal.throwIfAborted();
            throw new BrowserUseError("closed", "Browser context was closed during launch");
          }
          this.browser = browser;
          this.context = context;
          context.on("page", (page) => {
            if (generation === this.generation) this.registerPage(page);
            // eslint-disable-next-line no-restricted-syntax -- 代次已变化的弹出页属于上一次会话，关闭失败不影响当前会话；页面不进入 pages 索引
            else void page.close().catch(() => {});
          });
          browser.once("disconnected", () => {
            if (this.browser === browser) {
              this.browser = undefined;
              this.context = undefined;
              this.pages.clear();
              this.openers.clear();
              this.observations.clear();
              this.needsObservation.clear();
            }
          });
        } catch (error) {
          // eslint-disable-next-line no-restricted-syntax -- 启动失败路径上关闭刚拉起的浏览器，关闭失败由下面重新抛出的启动错误承接
          if (browser && browser !== this.browser) await browser.close().catch(() => {});
          throw error;
        }
      })().finally(() => {
        this.launching = undefined;
      });
    }
    await this.launching;
    signal.throwIfAborted();
  }
  private byLabel(root: Frame | Locator, text: string, exact: boolean): Locator {
    // A wrapping label includes the option strings in its text but the select's
    // accessible name excludes them. Union before applying uniqueness or nth.
    const options = { name: text, exact };
    const selects = root.getByRole("combobox", options).or(root.getByRole("listbox", options));
    return root.getByLabel(text, { exact }).or(selects.and(root.locator("label select")));
  }
  private atom(root: Frame | Locator, target: BrowserLocatorAtom): Locator {
    const exact = target.kind === "testId" || target.exact !== false;
    const locator =
      target.kind === "role"
        ? root.getByRole(target.role, { name: target.name, exact })
        : target.kind === "label"
          ? this.byLabel(root, target.text, exact)
          : target.kind === "text"
            ? root.getByText(target.text, { exact })
            : root.getByTestId(target.text);
    return target.nth === undefined ? locator : locator.nth(target.nth);
  }
  private async locator(page: Page, target: BrowserLocator): Promise<Locator> {
    let root: Frame | Locator = this.frame(page, target.frameId);
    for (const scope of target.scope ?? []) {
      const locator = this.atom(root, scope);
      if ((await locator.count()) > 1)
        throw new BrowserUseError(
          "ambiguous_target",
          "Semantic scope matched multiple elements; specify nth or a unique scope"
        );
      root = locator;
    }
    return this.atom(root, target);
  }
  // Wait only for a missing match. Once a container or element exists, bind
  // its actual DOM identity so a rerender cannot redirect input to a new row.
  private async actionTarget(page: Page, spec: BrowserLocator, end: number, signal: AbortSignal) {
    const epoch = this.observationEpochs.get(page);
    const frame = this.frame(page, spec.frameId);
    const bound: { locator: Locator; handle: ElementHandle }[] = [];
    const changed = () =>
      new BrowserUseError(
        "target_changed",
        "Page, frame or target changed while locating input. Observe again."
      );
    const check = () => {
      signal.throwIfAborted();
      if (page.isClosed() || epoch !== this.observationEpochs.get(page)) throw changed();
      if (Date.now() >= end)
        throw new BrowserUseError("target_not_found", "No unique actionable target before the deadline");
    };
    const validate = async () => {
      check();
      for (const { locator, handle } of bound) {
        const same = await locator.evaluateAll(
          (nodes, previous) => nodes.length === 1 && nodes[0] === previous,
          handle
        );
        if (!same) throw changed();
      }
      check();
    };
    const dispose = () => Promise.allSettled(bound.map(({ handle }) => handle.dispose()));
    try {
      let root: Frame | Locator = frame;
      for (const atom of [...(spec.scope ?? []), spec]) {
        const locator = this.atom(root, atom);
        for (;;) {
          await validate();
          const count = await locator.count();
          if (count > 1)
            throw new BrowserUseError(
              "ambiguous_target",
              "Semantic locator matched multiple elements. Specify a unique scope or nth."
            );
          if (count === 1) {
            const handles = await locator.elementHandles();
            if (handles.length === 1) {
              bound.push({ locator, handle: handles[0] });
              break;
            }
            await Promise.allSettled(handles.map((h) => h.dispose()));
            throw changed();
          }
          await delay(Math.min(50, Math.max(1, end - Date.now())), undefined, { signal });
        }
        root = locator;
      }
      await validate();
      return { target: bound.at(-1)!.handle, frame, validate, dispose };
    } catch (error) {
      await dispose();
      if (epoch !== this.observationEpochs.get(page)) throw changed();
      throw error;
    }
  }
  private async readableFrame(frame: Frame): Promise<boolean> {
    for (let current: Frame | null = frame; current?.parentFrame(); current = current.parentFrame()) {
      const element = await current.frameElement();
      try {
        if ((await element.evaluate(sampleContent, "frame" as const)).kind !== "visible") return false;
      } finally {
        await element.dispose();
      }
    }
    return true;
  }
  private async checkCondition(page: Page, condition: BrowserCondition): Promise<ConditionSample> {
    if (condition.type === "url") return { met: page.url() === browserUrl(condition.url) };
    if (condition.type === "text") {
      const frame = this.frame(page, condition.target.frameId);
      if (!(await this.readableFrame(frame)))
        throw new BrowserUseError("text_unreadable", "Use a visible frame.");
      const target =
        condition.target.kind === "body" ? frame.locator("body") : await this.locator(page, condition.target);
      const result = await target.evaluateAll(sampleContent, condition.read);
      if (result.kind === "missing") return { met: false };
      if (result.kind === "ambiguous")
        throw new BrowserUseError("ambiguous_target", "Choose one match or read all matching texts.");
      if (result.kind === "limit")
        throw new BrowserUseError("text_limit", "Too much text. Narrow by name or container.");
      if (result.kind !== "texts")
        throw new BrowserUseError(
          "text_unreadable",
          "Choose visible page text. Use a field read to get a control value."
        );
      return { met: true, texts: result.texts };
    }
    const target = await this.locator(page, condition.target);
    if (condition.type === "field") {
      if (!(await this.readableFrame(this.frame(page, condition.target.frameId))))
        throw new BrowserUseError("field_unreadable", "Use a field in a visible frame.");
      const result = await target.evaluateAll(sampleContent, condition.read);
      if (result.kind === "missing") return { met: false };
      if (result.kind === "ambiguous")
        throw new BrowserUseError("ambiguous_target", "Multiple fields match. Use a container or nth.");
      if (result.kind !== "field")
        throw new BrowserUseError(
          "field_unreadable",
          "Use one visible, non-sensitive field or a checkbox, radio or switch with a definite state."
        );
      return { met: true, fieldValue: result.value };
    }
    const count = await target.count();
    if (condition.type === "count")
      return { met: condition.value === undefined || count === condition.value, count };
    if (count > 1)
      throw new BrowserUseError(
        "ambiguous_target",
        "Wait locator matched multiple elements; specify one unique target"
      );
    if (condition.state === "detached") return { met: count === 0 };
    if (condition.state === "hidden") return { met: count === 0 || !(await target.isVisible()) };
    if (!count) return { met: false };
    if (condition.state === "attached") return { met: true };
    if (condition.state === "enabled") return { met: await target.isEnabled() };
    return { met: await target.isVisible() };
  }
  private requireObservation(pageId: string) {
    if (!this.pages.has(pageId)) return;
    this.needsObservation.set(pageId, this.sequence);
    this.observations.delete(pageId);
  }
  private async observe(
    pageId: string,
    timeout: number,
    signal: AbortSignal,
    mode: BrowserObservationMode = "both",
    frameId?: string,
    observedThrough?: number
  ): Promise<Record<string, unknown>> {
    const page = this.page(pageId);
    const frame = this.frame(page, frameId);
    try {
      return await this.capture(pageId, page, frame, timeout, signal, mode, observedThrough);
    } catch (error) {
      // Only a failed explicit read needs its own gate. A new tab can
      // recapture after initial frame navigation before it is ever returned.
      if (mode !== "none" && observedThrough !== undefined) this.requireObservation(pageId);
      throw error;
    }
  }
  private async capture(
    pageId: string,
    page: Page,
    frame: Frame,
    timeout: number,
    signal: AbortSignal,
    mode: BrowserObservationMode,
    observedThrough?: number
  ): Promise<Record<string, unknown>> {
    this.observations.delete(pageId);
    const epoch = this.observationEpochs.get(page);
    const url = page.url();
    const viewport = page.viewportSize()!;
    let safe: string | undefined;
    if (mode === "both" || mode === "aria") {
      const read = (await this.readableFrame(frame)) ? ("privacy" as const) : ("privateFrame" as const);
      const fields = await frame.locator("input, textarea").evaluateAll(sampleContent, read);
      if (fields.kind !== "privacy")
        throw new BrowserUseError("observation_failed", "Could not verify field visibility.");
      // Avoid computing geometry for every node in a large document unless a
      // public field has a value to preserve. Unknown input values stay masked.
      const snapshot = await frame.locator("body").ariaSnapshot({
        depth: 8,
        boxes: fields.values.length > 0,
        timeout,
        signal
      });
      safe = maskFieldText(snapshot, fields);
    }
    const image =
      mode === "both" || mode === "screenshot"
        ? await page.screenshot({ type: "png", scale: "css", timeout, signal })
        : undefined;
    if (image && image.length > 20 * 1024 * 1024)
      throw new BrowserUseError("observation_limit", "Browser screenshot exceeds the byte limit");
    await Promise.all([...this.registrations]);
    const title = await page.title();
    signal.throwIfAborted();
    const currentViewport = page.viewportSize();
    if (
      mode !== "none" &&
      (this.pages.get(pageId) !== page ||
        page.isClosed() ||
        this.observationEpochs.get(page) !== epoch ||
        page.url() !== url ||
        currentViewport?.width !== viewport.width ||
        currentViewport.height !== viewport.height)
    ) {
      throw new BrowserUseError(
        "observation_changed",
        "Page or viewport changed during capture; observe again before another action",
        "not_sent",
        true
      );
    }
    const pending = this.needsObservation.get(pageId);
    if (
      observedThrough !== undefined &&
      pending !== undefined &&
      pending <= observedThrough &&
      (image?.length || safe?.trim())
    )
      this.needsObservation.delete(pageId);
    const required = this.needsObservation.has(pageId);
    const observationId = image && !required ? `observation_${randomUUID()}` : undefined;
    if (observationId) this.observations.set(pageId, { id: observationId, at: Date.now(), ...viewport, url });
    const frames = page.frames();
    return {
      pageId,
      openedOrder: this.pageInfo.get(page)?.openedOrder,
      frameId: this.frameId(frame),
      observationMode: mode,
      observationStatus: mode === "none" ? "omitted" : "captured",
      requiresObservation: required,
      ...(required && { next: "observe" }),
      ...(observationId ? { observationId } : {}),
      ...(mode === "none" ? {} : { capturedAt: new Date().toISOString() }),
      url: page.url().slice(0, 8192),
      ...(page.url().length > 8192 ? { urlTruncated: true } : {}),
      title: title.slice(0, 2048),
      ...(mode === "none" ? currentViewport : viewport),
      deviceScaleFactor: 1,
      ...(safe === undefined
        ? {}
        : {
            ariaSnapshot: safe.slice(0, MAX_SNAPSHOT_CHARS),
            accessibilityTruncated: safe.length > MAX_SNAPSHOT_CHARS
          }),
      ...(image ? { image: image.toString("base64"), mimeType: "image/png" } : {}),
      frames: frames.slice(0, 64).map((item) => ({
        frameId: this.frameId(item),
        name: item.name().slice(0, 512),
        url: item.url().slice(0, 8192),
        ...(item.parentFrame() ? { parentFrameId: this.frameId(item.parentFrame()!) } : {})
      })),
      framesTruncated: frames.length > 64,
      pages: this.pageList(),
      popupSupport: "managed",
      events: [...this.events]
    };
  }
  private async after(
    pageId: string,
    result: Record<string, unknown>,
    timeout: number,
    signal: AbortSignal,
    mode: BrowserObservationMode = "both",
    frameId?: string
  ) {
    if (result.requiresObservation === true) this.requireObservation(pageId);
    try {
      const page = this.page(pageId);
      const epoch = this.observationEpochs.get(page);
      const observation = await this.observe(pageId, Math.max(timeout, 1000), signal, mode, frameId);
      if (result.targetCheck && epoch !== this.observationEpochs.get(page)) {
        this.requireObservation(pageId);
        delete observation.observationId;
        observation.requiresObservation = true;
        observation.next = "observe";
      }
      const required = this.needsObservation.has(pageId);
      return {
        ...result,
        ...(required ? { next: "observe" } : result.dispatched === true ? { next: "continue" } : {}),
        requiresObservation: required,
        observationMode: mode,
        observationStatus: mode === "none" ? "omitted" : "captured",
        ...(mode === "none"
          ? {
              pageId,
              pages: observation.pages,
              frameId: observation.frameId,
              frames: observation.frames,
              framesTruncated: observation.framesTruncated
            }
          : { observation })
      };
    } catch (error) {
      if (signal.aborted) throw error;
      this.requireObservation(pageId);
      return {
        ...result,
        observationMode: mode,
        observationStatus: "failed",
        next: "observe",
        requiresObservation: true,
        observationError: error instanceof BrowserUseError ? error.errorCode : "capture_failed",
        pages: this.pageList()
      };
    }
  }
  private async saveDownload(download: Download, signal: AbortSignal) {
    signal.throwIfAborted();
    const path = await download.path();
    if (!path || (await download.failure()))
      throw new BrowserUseError("download_failed", "Download failed after input was sent", "sent", true);
    return saveTaskDownload(
      this.options.taskDirectory,
      path,
      download.suggestedFilename(),
      signal,
      this.maxDownloadBytes
    );
  }
  private async clear() {
    if (this.cleaning) return this.cleaning;
    this.generation++;
    const browser = this.browser,
      launching = this.launching;
    this.browser = undefined;
    this.context = undefined;
    this.pages.clear();
    this.openers.clear();
    this.needsObservation.clear();
    this.observations.clear();
    this.expectedDownloads.clear();
    this.events.length = 0;
    this.cleaning = (async () => {
      // eslint-disable-next-line no-restricted-syntax -- 启动失败的拒绝已交给当初 await launching 的调用方；清理仍需继续以确保浏览器被关闭
      if (launching) await launching.catch(() => {});
      // eslint-disable-next-line no-restricted-syntax -- 浏览器与页面状态已在上方重置，关闭失败不影响调用方看到的已清理状态
      if (browser) await browser.close().catch(() => {});
    })().finally(() => {
      this.cleaning = undefined;
    });
    return this.cleaning;
  }
  async dispose() {
    this.disposed = true;
    this.active?.abort();
    await this.clear();
    await this.tail;
  }
  async reset() {
    this.active?.abort();
    await this.clear();
    await this.tail;
  }
}
