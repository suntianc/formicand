import { setImmediate as yieldToHost, setTimeout as delay } from "node:timers/promises";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSRuntime,
  type QuickJSDeferredPromise,
  type QuickJSHandle
} from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-singlefile-browser-release-sync";
import { randomUUID } from "node:crypto";
import { ObservationChange } from "../kit/browser/observation-change.js";
import type { TargetCheck } from "../kit/browser/browser-error.js";
import { scriptInput } from "../kit/computer/computer-after.js";
import { maySendInput } from "../kit/computer/input-effects.js";
import { ChromeLookupHistory } from "./cua-chrome-recovery.js";
import { installCuaGuest } from "./cua-script-guest.js";

const QuickJS = await newQuickJSWASMModuleFromVariant(variant);
export const CUA_SCRIPT_LIMITS = Object.freeze({
  codeBytes: 64 * 1024,
  memoryBytes: 64 * 1024 * 1024,
  hostCalls: 64,
  inputObservations: 32,
  outputBytes: 128 * 1024,
  metadataBytes: 512 * 1024,
  imageBytes: 10 * 1024 * 1024,
  images: 4,
  defaultTimeoutMs: 15_000,
  maxTimeoutMs: 60_000,
  cpuSliceMs: 50
});
export interface CuaScriptToolResult {
  content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>;
  details?: unknown;
  isError?: boolean;
}
export interface CuaScriptResult extends CuaScriptToolResult {
  details: Record<string, unknown>;
}
export type CuaScriptDispatcher = (
  name: string,
  params: Record<string, unknown>,
  signal: AbortSignal
) => Promise<CuaScriptToolResult>;
type CallSummary = {
  step: number;
  action?: string;
  toolName: string;
  operation?: string;
  requestId?: string;
  checkStatus?: string;
  targetCheck?: TargetCheck;
  next?: string;
  currentTarget?: { kind: "window"; sessionId: string } | { kind: "page"; pageId: string } | null;
  requiresObservation?: boolean;
  status: "pending" | "completed" | "error";
  dispatchStatus?: string;
  errorCode?: string;
  sessionId?: string;
  pageId?: string;
  observationId?: string;
  imageRef?: string;
};
interface Cell {
  abort: AbortController;
  signal: AbortSignal;
  deadline: number;
  cpuDeadline: number;
  accepting: boolean;
  dispatcher: CuaScriptDispatcher;
  pending: Set<QuickJSDeferredPromise>;
  deferred: Set<QuickJSDeferredPromise>;
  timers: Map<number, { at: number; promise: QuickJSDeferredPromise }>;
  hostTail: Promise<unknown>;
  inputObservations: number;
  observation?: ObservationChange;
  followUp?: { pageId: string; call: number };
  calls: CallSummary[];
  logs: string[];
  images: Array<{ type: "image"; mimeType: string; data: string }>;
  supersededImages: number;
  outputBytes: number;
  wake?: () => void;
}
const HOST_TOOLS = new Set([
  "computer_status",
  "computer_discover",
  "computer_open_app",
  "computer_select",
  "computer_release",
  "computer_observe",
  "computer_wait",
  "computer_act",
  "browser_open",
  "browser_observe",
  "browser_act",
  "browser_wait",
  "browser_close",
  "browser_handoff"
]);
const mutates = (call: Pick<CallSummary, "toolName" | "operation">) =>
  maySendInput(call.toolName, call.operation);
const imageRefPattern = /^img_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
class ScriptFailure extends Error {
  constructor(
    readonly errorCode: string,
    message: string,
    readonly metadata: Record<string, unknown> = {}
  ) {
    super(message);
  }
}
function clean(value: unknown, depth = 0): unknown {
  if (depth > 24) throw new ScriptFailure("output_limit", "CUA result nesting exceeds the limit");
  if (Array.isArray(value)) return value.map((entry) => clean(entry, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !["image", "data"].includes(key))
        .map(([key, entry]) => [key, clean(entry, depth + 1)])
    );
  return value;
}
function resultMetadata(result: CuaScriptToolResult): Record<string, unknown> {
  if (result.details !== undefined) {
    const value = clean(result.details);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { value };
  }
  const text = result.content.find((block) => block.type === "text");
  if (!text) return {};
  if (Buffer.byteLength(text.text) > CUA_SCRIPT_LIMITS.metadataBytes)
    throw new ScriptFailure("output_limit", "CUA tool text exceeds the limit");
  try {
    const value = clean(JSON.parse(text.text));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { value };
  } catch (error) {
    if (error instanceof ScriptFailure) throw error;
    return { text: text.text };
  }
}
function summarize(summary: CallSummary, value: Record<string, unknown>) {
  const observed =
    value.observation && typeof value.observation === "object"
      ? (value.observation as Record<string, unknown>)
      : value;
  if (typeof value.requiresObservation === "boolean") summary.requiresObservation = value.requiresObservation;
  const hit = value.targetCheck;
  if (
    summary.toolName === "browser_act" &&
    hit &&
    typeof hit === "object" &&
    "status" in hit &&
    (hit.status === "confirmed" || hit.status === "mismatch" || hit.status === "unconfirmed")
  )
    summary.targetCheck = {
      status: hit.status,
      ...("moved" in hit && typeof hit.moved === "boolean" && { moved: hit.moved })
    };
  if (
    value.check &&
    typeof value.check === "object" &&
    "status" in value.check &&
    typeof value.check.status === "string"
  )
    summary.checkStatus = value.check.status.slice(0, 64);
  if (typeof value.next === "string") summary.next = value.next.slice(0, 64);
  const current = value.currentTarget;
  if (current === null) summary.currentTarget = null;
  else if (
    current &&
    typeof current === "object" &&
    "sessionId" in current &&
    typeof current.sessionId === "string"
  )
    summary.currentTarget = { kind: "window", sessionId: current.sessionId.slice(0, 256) };
  else if (
    current &&
    typeof current === "object" &&
    "pageId" in current &&
    typeof current.pageId === "string"
  )
    summary.currentTarget = { kind: "page", pageId: current.pageId.slice(0, 256) };
  const target = value.followedWindow ?? value.session;
  const session = target && typeof target === "object" ? (target as Record<string, unknown>) : value;
  for (const field of ["dispatchStatus", "errorCode"] as const)
    if (typeof value[field] === "string") summary[field] = String(value[field]).slice(0, 128);
  if (typeof session.sessionId === "string") summary.sessionId = session.sessionId.slice(0, 256);
  for (const field of ["pageId", "observationId", "imageRef"] as const)
    if (typeof observed[field] === "string") summary[field] = String(observed[field]).slice(0, 256);
}
function certainty(cell?: Cell) {
  const calls = cell?.calls.filter(mutates) || [];
  return calls.some((call) => call.dispatchStatus === "unknown")
    ? "unknown"
    : calls.some((call) => call.dispatchStatus === "sent")
      ? "sent"
      : "not_sent";
}

/** Persistent QuickJS control state with JSON-only, allowlisted calls to existing tools. */
export class CuaScriptController {
  private readonly chromeLookups = new ChromeLookupHistory();
  private runtime?: QuickJSRuntime;
  private context?: QuickJSContext;
  private active?: Cell;
  private tail: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  private closed = false;
  private disposeVM() {
    this.chromeLookups.clear();
    this.context?.dispose();
    this.context = undefined;
    this.runtime?.dispose();
    this.runtime = undefined;
  }
  private initialize() {
    if (this.context) return;
    const runtime = (this.runtime = QuickJS.newRuntime());
    runtime.setMemoryLimit(CUA_SCRIPT_LIMITS.memoryBytes);
    // Keep the guest limit below the surrounding WASM/V8 stack, including JSON recursion.
    runtime.setMaxStackSize(128 * 1024);
    runtime.setInterruptHandler(() =>
      Boolean(
        this.active &&
        (this.active.signal.aborted ||
          performance.now() >= this.active.deadline ||
          performance.now() >= this.active.cpuDeadline)
      )
    );
    // No module loader, host eval, filesystem, Node objects or network are exposed.
    const context = (this.context = runtime.newContext());
    const vmError = (error: unknown) => {
      const failure = error as Error & { errorCode?: string };
      const handle = context.newError({
        name: "CuaScriptError",
        message: failure.message || "CUA bridge failed"
      });
      context
        .newString(failure.errorCode || "host_failed")
        .consume((code) => context.setProp(handle, "errorCode", code));
      return { error: handle };
    };
    context
      .newFunction("__cuaRpc", (name, params) => {
        try {
          return this.rpc(context.getString(name), context.getString(params));
        } catch (error) {
          return vmError(error);
        }
      })
      .consume((handle) => context.setProp(context.global, "__cuaRpc", handle));
    context
      .newFunction("__cuaPrint", (value) => {
        try {
          const cell = this.active;
          if (!cell?.accepting) throw new Error("No active CUA cell");
          const line = context.getString(value);
          cell.outputBytes += Buffer.byteLength(line);
          if (cell.outputBytes > CUA_SCRIPT_LIMITS.outputBytes)
            throw new ScriptFailure("output_limit", "CUA console output exceeds the limit");
          cell.logs.push(line);
        } catch (error) {
          return vmError(error);
        }
      })
      .consume((handle) => context.setProp(context.global, "__cuaPrint", handle));
    context.unwrapResult(context.evalCode(`(${installCuaGuest.toString()})();`, "cua-sdk.js")).dispose();
  }
  private rpc(name: string, body: string): QuickJSHandle {
    const cell = this.active,
      context = this.context!;
    if (!cell?.accepting || cell.signal.aborted)
      throw new ScriptFailure("cancelled", "CUA cell is no longer active");
    const poll = name === "__poll_observe";
    if (poll) name = "browser_handoff";
    if (Buffer.byteLength(body) > CUA_SCRIPT_LIMITS.codeBytes)
      throw new ScriptFailure("input_limit", "CUA parameters exceed the limit");
    const params: unknown = JSON.parse(body);
    if (!params || typeof params !== "object" || Array.isArray(params))
      throw new ScriptFailure("invalid_argument", "CUA parameters must be an object");
    if (name === "__clear_timer") {
      if ("id" in params && typeof params.id === "number") cell.timers.delete(params.id);
      return context.undefined;
    }
    if (name === "__timer_error") {
      const failure = "error" in params ? params.error : null;
      const message =
        failure && typeof failure === "object" && "message" in failure ? failure.message : undefined;
      cell.abort.abort(
        new ScriptFailure("script_error", typeof message === "string" ? message : "Timer callback failed")
      );
      return context.undefined;
    }
    // Only an immediate unfiltered read of the last confirmed working input can
    // share its slot. Pending calls, unrelated reads and timers pay the full cost.
    const slot = cell.deferred.size;
    const paired =
      cell.followUp?.call === slot &&
      cell.inputObservations < CUA_SCRIPT_LIMITS.inputObservations &&
      name === "browser_handoff" &&
      "operation" in params &&
      params.operation === "observe" &&
      "pageId" in params &&
      params.pageId === cell.followUp.pageId &&
      !("target" in params || "query" in params || "cursor" in params);
    cell.followUp = undefined;
    if (paired) cell.inputObservations++;
    else if (slot - cell.inputObservations >= CUA_SCRIPT_LIMITS.hostCalls)
      throw new ScriptFailure("host_call_limit", "CUA host call limit reached");
    if (name === "__timer") {
      const { id, ms } = params as Record<string, unknown>;
      if (
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        typeof ms !== "number" ||
        !Number.isInteger(ms) ||
        ms < 0 ||
        ms > CUA_SCRIPT_LIMITS.maxTimeoutMs
      )
        throw new ScriptFailure("invalid_argument", "Wait duration must be an integer from 0 to 60000 ms");
      const promise = context.newPromise();
      cell.deferred.add(promise);
      cell.timers.set(id, { at: performance.now() + ms, promise });
      return promise.handle;
    }
    if (!HOST_TOOLS.has(name) && name !== "__emit_image")
      throw new ScriptFailure("tool_not_allowed", "CUA host call is unavailable");
    if (
      name === "__emit_image" &&
      (Object.keys(params).length !== 1 ||
        !imageRefPattern.test(String((params as Record<string, unknown>).imageRef)))
    )
      throw new ScriptFailure("invalid_argument", "emitImage accepts only a Task imageRef");
    const toolName = name === "__emit_image" ? "read_image" : name;
    const { operation, pageId, sessionId, action, after } = params as Record<string, unknown>;
    // The direct tool accepts {} to close the whole browser. Tab.close() is
    // page-scoped even if the ID was lost before or during serialization.
    if (toolName === "browser_close" && (typeof pageId !== "string" || !pageId.trim()))
      throw new ScriptFailure(
        "invalid_argument",
        "Tab.close() needs the isolated pageId returned by cua.browser.open()."
      );
    if (poll && operation !== "observe")
      throw new ScriptFailure("tool_not_allowed", "Polling is for observations only");
    const summary: CallSummary = {
      step: cell.calls.length + 1,
      ...(typeof pageId === "string" && { pageId: pageId.slice(0, 128) }),
      ...(typeof sessionId === "string" && { sessionId: sessionId.slice(0, 128) }),
      ...(typeof action === "object" &&
        action &&
        "type" in action &&
        typeof action.type === "string" && { action: action.type.slice(0, 32) }),
      toolName,
      ...(toolName === "browser_observe" &&
        "list" in params &&
        params.list === true && { operation: "list" }),
      ...(toolName === "browser_handoff" && typeof operation === "string"
        ? { operation: operation.slice(0, 32) }
        : {}),
      status: "pending"
    };
    const mutating = mutates(summary);
    // A guest can queue observe() with Promise.all before act() has returned.
    // Keep the request order even though hostTail serializes the RPCs.
    const overlaps =
      toolName === "browser_observe" && typeof pageId === "string"
        ? cell.calls.filter(
            (call) => call.status === "pending" && call.toolName === "browser_act" && call.pageId === pageId
          )
        : [];
    if (mutating) summary.dispatchStatus = "not_sent";
    const deferred = context.newPromise();
    cell.pending.add(deferred);
    cell.deferred.add(deferred);
    cell.calls.push(summary);
    let started = false;
    let received = false;
    const execute = async () => {
      try {
        cell.signal.throwIfAborted();
        if (!cell.accepting || this.active !== cell)
          throw new ScriptFailure("cancelled", "CUA cell is no longer active");
        if (overlaps.some((call) => call.requiresObservation)) {
          summary.requiresObservation = true;
          summary.next = "observe";
          throw new ScriptFailure(
            "observation_required",
            "Request a fresh observation after the action finishes"
          );
        }
        const previous = cell.observation;
        if (poll) {
          const pause = "pauseMs" in params ? params.pauseMs : 125;
          if ("pauseMs" in params) delete (params as Record<string, unknown>).pauseMs;
          const ms =
            typeof pause === "number" && Number.isInteger(pause) ? Math.max(1, Math.min(750, pause)) : 125;
          const floor = "pollFloor" in params ? params.pollFloor : undefined;
          if ("pollFloor" in params) delete (params as Record<string, unknown>).pollFloor;
          if (
            typeof floor === "number" &&
            Number.isInteger(floor) &&
            floor > 0 &&
            floor <= 750 &&
            typeof pageId === "string"
          ) {
            if (previous?.pageId === pageId) await previous.wait(ms, floor, cell.signal);
            else await delay(ms, undefined, { signal: cell.signal });
            cell.observation = new ObservationChange(pageId);
          } else await delay(ms, undefined, { signal: cell.signal });
        }
        previous?.dispose();
        if (cell.observation === previous) cell.observation = undefined;
        cell.signal.throwIfAborted();
        if (mutating) {
          const wait =
            after && typeof after === "object" && "kind" in after && after.kind === "condition"
              ? "timeoutMs" in after && typeof after.timeoutMs === "number"
                ? Math.min(14500, after.timeoutMs)
                : 5000
              : 0;
          if (cell.deadline - performance.now() < 500 + wait)
            throw new ScriptFailure(
              "budget_exhausted",
              "CUA cell lacks time for the next input and its check"
            );
        }
        if (toolName === "browser_handoff" && (mutating || operation === "observe"))
          this.chromeLookups.invalidate(pageId);
        started = true;
        if (mutating) summary.dispatchStatus = "unknown";
        const run = () => cell.dispatcher(toolName, params as Record<string, unknown>, cell.signal);
        if (toolName === "computer_act") summary.requestId = randomUUID();
        const result = await (summary.requestId
          ? scriptInput.run({ requestId: summary.requestId, deadline: cell.deadline }, run)
          : cell.observation
            ? cell.observation.run(run)
            : run());
        received = true;
        // Record certainty before processing images/large metadata or touching the guest.
        const direct = result.details;
        let knownDispatch = false;
        if (direct && typeof direct === "object" && "dispatchStatus" in direct)
          if (["sent", "unknown", "not_sent"].includes(String(direct.dispatchStatus))) {
            summary.dispatchStatus = String(direct.dispatchStatus);
            knownDispatch = true;
          }
        if (mutating && !knownDispatch && !result.isError) summary.dispatchStatus = "sent";
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- cell.accepting 会在 run 的 finally 里被置为 false，TS 看不到 await 期间的闭包写入
        if (!cell.accepting || this.active !== cell || cell.signal.aborted) return;
        const value = resultMetadata(result);
        summarize(summary, value);
        if (mutating && typeof value.dispatchStatus !== "string")
          summary.dispatchStatus = result.isError ? "unknown" : "sent";
        summary.status = result.isError ? "error" : "completed";
        for (const block of result.content)
          if (block.type === "image") {
            if (
              !/^image\/(png|jpeg|gif|webp)$/.test(block.mimeType) ||
              Buffer.byteLength(block.data, "base64") > CUA_SCRIPT_LIMITS.imageBytes
            )
              throw new ScriptFailure("output_limit", "CUA image exceeds the limit");
            cell.images.push({ ...block });
            if (cell.images.length > CUA_SCRIPT_LIMITS.images) {
              cell.images.shift();
              cell.supersededImages++;
            }
          }
        const lookupId =
          toolName === "browser_handoff" && !result.isError
            ? this.chromeLookups.recordResult(params as Record<string, unknown>, value)
            : undefined;
        let json = JSON.stringify(
          result.isError ? { ok: false, error: value } : { ok: true, value, lookupId }
        );
        if (Buffer.byteLength(json) > CUA_SCRIPT_LIMITS.metadataBytes) {
          // A private correlation key must not displace a valid tool result.
          if (lookupId) json = JSON.stringify({ ok: true, value });
          if (!lookupId || Buffer.byteLength(json) > CUA_SCRIPT_LIMITS.metadataBytes)
            throw new ScriptFailure("output_limit", "CUA tool metadata exceeds the limit");
        }
        context.newString(json).consume((handle) => deferred.resolve(handle));
        if (
          toolName === "browser_handoff" &&
          mutating &&
          !result.isError &&
          value.dispatchStatus === "sent" &&
          value.pageKind === "working" &&
          typeof pageId === "string" &&
          value.pageId === pageId &&
          !value.download &&
          !value.requiresObservation
        )
          cell.followUp = { pageId, call: slot + 1 };
      } catch (error) {
        if (!cell.accepting || this.active !== cell) return;
        const failure = error as Error & {
          errorCode?: string;
          dispatchStatus?: string;
          requiresObservation?: boolean;
        };
        summary.status = "error";
        summary.errorCode = failure.errorCode || (cell.signal.aborted ? "cancelled" : "host_failed");
        if (mutating)
          summary.dispatchStatus =
            failure.dispatchStatus || (received ? summary.dispatchStatus : started ? "unknown" : "not_sent");
        if (failure.requiresObservation !== undefined)
          summary.requiresObservation = failure.requiresObservation;
        if (!cell.signal.aborted)
          context
            .newString(
              JSON.stringify({
                ok: false,
                error: {
                  error: failure.message || "CUA host failed",
                  errorCode: summary.errorCode,
                  dispatchStatus: summary.dispatchStatus || "not_sent",
                  requiresObservation:
                    summary.requiresObservation ?? (mutating && summary.dispatchStatus !== "not_sent")
                }
              })
            )
            .consume((handle) => deferred.resolve(handle));
      } finally {
        cell.pending.delete(deferred);
        cell.wake?.();
      }
    };
    // eslint-disable-next-line no-restricted-syntax -- 上一次宿主调用的失败已通过 deferred 回给 guest，这里只维护串行队列让下一次调用继续
    cell.hostTail = cell.hostTail.catch(() => {}).then(execute);
    return deferred.handle;
  }
  private slice<T>(cell: Cell, work: () => T): T {
    cell.cpuDeadline = Math.min(cell.deadline, performance.now() + CUA_SCRIPT_LIMITS.cpuSliceMs);
    return work();
  }
  private guestError(handle: QuickJSHandle): Record<string, unknown> {
    const context = this.context!;
    // Never FFI-dump an arbitrary thrown graph: only the SDK's shallow data fields.
    const reader = context.getProp(context.global, "__cuaFailure");
    try {
      const result = context.callFunction(reader, context.undefined, handle);
      if (result.error) {
        result.error.dispose();
        return {
          message:
            this.active && performance.now() >= this.active.cpuDeadline ? "interrupted" : "CUA script failed"
        };
      }
      try {
        return (JSON.parse(context.getString(result.value)) as { error: Record<string, unknown> }).error;
      } finally {
        result.value.dispose();
      }
    } finally {
      reader.dispose();
      handle.dispose();
    }
  }
  execute(
    input: { code: string; timeoutMs?: number },
    dispatcher: CuaScriptDispatcher,
    signal?: AbortSignal
  ): Promise<CuaScriptResult> {
    const version = this.epoch;
    const queuedAt = performance.now();
    const result = this.tail
      // eslint-disable-next-line no-restricted-syntax -- 上一次脚本执行的失败已返回给它的调用方，这里只需保证后续脚本仍能排队执行
      .catch(() => {})
      .then(() => this.run(input, dispatcher, signal, version, queuedAt));
    this.tail = result;
    return result;
  }
  private async run(
    input: { code: string; timeoutMs?: number },
    dispatcher: CuaScriptDispatcher,
    signal: AbortSignal | undefined,
    version: number,
    queuedAt: number
  ): Promise<CuaScriptResult> {
    let cell: Cell | undefined, promise: QuickJSHandle | undefined;
    let succeeded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (this.closed || version !== this.epoch)
        throw new ScriptFailure("session_reset", "CUA script session was reset or closed");
      if (
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 脚本参数来自模型工具调用，声明类型比运行期窄，缺失 input 时不能直接读 code
        !input ||
        typeof input.code !== "string" ||
        Buffer.byteLength(input.code) > CUA_SCRIPT_LIMITS.codeBytes
      )
        throw new ScriptFailure("input_limit", "CUA code must be a string of at most 64 KiB");
      const timeoutMs = input.timeoutMs ?? CUA_SCRIPT_LIMITS.defaultTimeoutMs;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > CUA_SCRIPT_LIMITS.maxTimeoutMs)
        throw new ScriptFailure("invalid_argument", "CUA timeout must be 1 to 60000 ms");
      signal?.throwIfAborted();
      const deadline = queuedAt + timeoutMs;
      if (performance.now() >= deadline)
        throw new ScriptFailure("budget_exhausted", "CUA cell budget exhausted in queue");
      this.initialize();
      const abort = new AbortController();
      const combined = AbortSignal.any([abort.signal, ...(signal ? [signal] : [])]);
      cell = {
        abort,
        signal: combined,
        deadline,
        cpuDeadline: Infinity,
        accepting: true,
        dispatcher,
        pending: new Set(),
        deferred: new Set(),
        timers: new Map(),
        hostTail: Promise.resolve(),
        inputObservations: 0,
        calls: [],
        logs: [],
        images: [],
        supersededImages: 0,
        outputBytes: 0
      };
      this.active = cell;
      timer = setTimeout(
        () => abort.abort(new ScriptFailure("script_timeout", "CUA cell timed out")),
        Math.max(1, deadline - performance.now())
      );
      const context = this.context!,
        runtime = this.runtime!;
      const evaluated = this.slice(cell, () =>
        context.evalCode(
          `(async () => { try { const value = await (async () => {\n${input.code}\n})(); return __cuaResult({ok:true,value}); } catch(error) { return __cuaFailure(error); } })()`,
          "cua-cell.js"
        )
      );
      if (evaluated.error) {
        const error = this.guestError(evaluated.error);
        throw new ScriptFailure("script_error", String(error.message || "CUA evaluation failed"), error);
      }
      promise = evaluated.value;
      for (;;) {
        combined.throwIfAborted();
        const jobs = this.slice(cell, () => runtime.executePendingJobs(32));
        if (jobs.error) {
          const error = this.guestError(jobs.error);
          throw new ScriptFailure("script_error", String(error.message || "CUA promise failed"), error);
        }
        combined.throwIfAborted();
        const state = context.getPromiseState(promise);
        if (state.type === "rejected") {
          const error = this.guestError(state.error);
          throw new ScriptFailure("script_error", String(error.message || "CUA script failed"), error);
        }
        if (state.type === "fulfilled") {
          if (cell.pending.size || cell.timers.size) {
            state.value.dispose();
            throw new ScriptFailure(
              "unawaited_host_call",
              "Await every CUA operation; unfinished calls were cancelled"
            );
          }
          if (runtime.hasPendingJob()) {
            state.value.dispose();
            await yieldToHost();
            continue;
          }
          const json = context.getString(state.value);
          state.value.dispose();
          const reply = JSON.parse(json) as { ok: boolean; value?: unknown; error?: Record<string, unknown> };
          if (!reply.ok)
            throw new ScriptFailure(
              "script_error",
              String(reply.error?.message || "CUA script failed"),
              reply.error
            );
          if (Buffer.byteLength(json) + cell.outputBytes > CUA_SCRIPT_LIMITS.outputBytes)
            throw new ScriptFailure("output_limit", "CUA output exceeds the limit");
          // JSON omits undefined. Keep the public null while distinguishing an
          // explicit return null from a silent lookup. Never echo guest state.
          const silent =
            reply.value === undefined &&
            !cell.logs.length &&
            !cell.images.length &&
            cell.calls.every((call) => call.status === "completed" && !mutates(call));
          const details = {
            value: reply.value ?? null,
            ...(silent && {
              nextStep:
                "Use an explicit return to show a result. If saved in state, return just the needed fields."
            }),
            logs: cell.logs,
            calls: cell.calls.map((call) => ({ ...call })),
            dispatchStatus: certainty(cell),
            vmReset: false,
            visualFeedback: { delivered: cell.images.length, superseded: cell.supersededImages }
          };
          if (Buffer.byteLength(JSON.stringify(details)) > CUA_SCRIPT_LIMITS.outputBytes)
            throw new ScriptFailure("output_limit", "CUA output exceeds the limit");
          succeeded = true;
          return { content: [{ type: "text", text: JSON.stringify(details) }, ...cell.images], details };
        }
        // Deliver timers through the active guest's job queue. A host wakeup never runs
        // guest code, and no callback survives a return, timeout, cancellation or reset.
        let nextTimer = Infinity;
        if (!runtime.hasPendingJob()) {
          let first: number | undefined;
          for (const [id, entry] of cell.timers) {
            if (entry.at < nextTimer) {
              first = id;
              nextTimer = entry.at;
            }
          }
          // Drain one callback before the next, even when both timers are due.
          if (first !== undefined && nextTimer <= performance.now()) {
            const entry = cell.timers.get(first)!;
            cell.timers.delete(first);
            entry.promise.resolve();
            continue;
          }
        }
        // Yield every batch, even pure Promise loops, so host cancellation remains responsive.
        if (runtime.hasPendingJob()) await yieldToHost();
        else
          await new Promise<void>((wake) => {
            const finish = () => {
              clearTimeout(alarm);
              cell!.signal.removeEventListener("abort", finish);
              cell!.wake = undefined;
              wake();
            };
            const alarm = Number.isFinite(nextTimer)
              ? setTimeout(finish, Math.max(1, Math.ceil(nextTimer - performance.now())))
              : undefined;
            cell!.wake = finish;
            cell!.signal.addEventListener("abort", finish, { once: true });
            if (cell!.signal.aborted) finish();
          });
      }
    } catch (error) {
      const failure = error as Error & { errorCode?: string; metadata?: Record<string, unknown> };
      const interrupted = failure.message === "interrupted";
      const errorCode = cell?.signal.aborted
        ? cell.signal.reason?.errorCode || "cancelled"
        : interrupted
          ? performance.now() >= cell!.deadline
            ? "script_timeout"
            : "cpu_budget_exceeded"
          : typeof failure.metadata?.errorCode === "string"
            ? failure.metadata.errorCode.slice(0, 128)
            : /out of memory/i.test(failure.message || "")
              ? "memory_limit"
              : failure.errorCode || "script_error";
      if (cell) {
        cell.accepting = false;
        cell.abort.abort(error);
      }
      // Allow an already-resolved dispatcher completion to record known certainty.
      // Queued work has been cancelled above; this does not wait for a held backend.
      await Promise.resolve();
      if (cell)
        for (const call of cell.calls)
          if (call.status === "pending") {
            call.status = "error";
            call.errorCode = errorCode;
            if (mutates(call)) call.dispatchStatus ||= "unknown";
          }
      const dispatchStatus = certainty(cell);
      // The previous input can still need feedback even if this one was blocked.
      // A caught failure followed by a fresh observation need not block the next lookup.
      const last = cell?.calls.at(-1);
      const requiresObservation =
        dispatchStatus !== "not_sent" ||
        errorCode === "observation_required" ||
        failure.metadata?.requiresObservation === true ||
        (last?.status === "error" && last.requiresObservation === true);
      const recovery =
        !requiresObservation &&
        ["element_not_found", "ambiguous_target", "target_unavailable"].includes(errorCode)
          ? this.chromeLookups.forError(failure.metadata?.lookupId)
          : undefined;
      const details = {
        errorCode,
        dispatchStatus,
        requiresObservation,
        ...(last?.targetCheck && { targetCheck: last.targetCheck }),
        ...(last?.next === "observe" && { next: "observe" }),
        vmReset: true,
        error: String(failure.message || "CUA script failed").slice(0, 2048),
        ...(failure.metadata &&
          Object.fromEntries(
            Object.entries(failure.metadata)
              .filter(
                ([key, value]) =>
                  ["name", "stack", "status", "timeoutReason", "nextStep"].includes(key) &&
                  ["string", "number", "boolean"].includes(typeof value)
              )
              .map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 2048) : value])
          )),
        // QuickJS omits the method name in this TypeError. Offer the SDK
        // shapes only on failure, independently of the input recovery rules.
        ...(errorCode === "script_error" &&
          failure.message === "not a function" && {
            apiHint:
              "Check the receiver. await cua.browser.list() and await cua.chrome.list() return {pages}. " +
              "For an isolated tab, use const t=cua.browser.use(pageId), (await t.observe()).ariaSnapshot or await t.close(). Wait with await t.waitFor({role,name}). " +
              "On a locator from t.getByRole, getByLabel, getByText or getByTestId use count, nth, waitFor, click, fill, press, select, inputValue, isChecked, innerText or allInnerTexts. " +
              "For Chrome use const p=cua.chrome.use(pageId), await p.observe(), (await p.find(query)).count or await p.waitFor(query). " +
              "The window from cua.computer.use(sessionId) has observe, wait, act and release."
          }),
        ...(recovery && {
          recovery,
          nextStep:
            "Rebind recovery.pageId and observe first. Any listed controls are previous page data. Verify the current target before acting."
        }),
        ...(requiresObservation && {
          nextStep:
            dispatchStatus === "not_sent"
              ? "Rebind the target and observe its current state before further input."
              : "Rebind the target and observe the result first. Do not replay sent or uncertain input."
        }),
        logs: [...(cell?.logs || [])],
        calls: cell?.calls.map((call) => ({ ...call })) || []
      };
      // Retain action certainty even when logs alone filled the output budget.
      while (
        Buffer.byteLength(JSON.stringify(details)) > CUA_SCRIPT_LIMITS.outputBytes &&
        details.logs.length
      )
        details.logs.pop();
      return {
        content: [{ type: "text", text: JSON.stringify(details) }, ...(cell?.images || [])],
        details,
        isError: true
      };
    } finally {
      clearTimeout(timer);
      if (cell) {
        cell.accepting = false;
        cell.abort.abort();
        cell.observation?.dispose();
        cell.wake?.();
      }
      promise?.dispose();
      for (const deferred of cell?.deferred || []) deferred.dispose();
      if (this.active === cell) this.active = undefined;
      // Uncaught errors, timeout or cancellation reset the whole guest, dropping pending callbacks.
      if (!succeeded || version !== this.epoch) this.disposeVM();
    }
  }
  async reset() {
    this.epoch++;
    this.active?.abort.abort(new ScriptFailure("session_reset", "CUA script state was reset"));
    // eslint-disable-next-line no-restricted-syntax -- 重置只需等待队列排空，正在运行的脚本失败已由它自己的 Promise 上报
    await this.tail.catch(() => {});
    this.disposeVM();
  }
  async dispose() {
    this.closed = true;
    await this.reset();
  }
}
