import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { registerComputerTools } from "../dist/src/kit/computer/computer-tools.js";
import { actionOptions } from "../dist/src/kit/computer/computer-after.js";
import { createVisualFeedback } from "../dist/src/kit/visual-feedback.js";
import { registerToolResultTrim } from "../dist/src/kit/session/context-windows.js";
import { CuaScriptController } from "../dist/src/tools/cua-script.js";
import { handoffInput } from "../dist/src/kit/browser/macos-browser-handoff.js";

const ok = (body) => ({ status: 200, body });
const toolResult = (details) => ({ details, content: [{ type: "text", text: JSON.stringify(details) }] });
const action = { sessionId: "A", observationId: "before", action: { type: "press", elementId: "save" } };
const session = { sessionId: "B", state: "active", mode: "control" };
const sent = {
  dispatchStatus: "sent",
  dispatched: true,
  observation: { observationId: "after-A" },
  openedWindows: [{ pid: 1, windowId: 2 }],
  requiresObservation: false
};
function tools(send) {
  const registered = {},
    handlers = {};
  const pi = {
    registerTool(t) {
      registered[t.name] = t;
    },
    on(name, cb) {
      handlers[name] = cb;
    }
  };
  registerComputerTools(pi, { send, visual: createVisualFeedback(), hints: {} });
  return {
    pi,
    handlers,
    run: (name, params, signal, id = randomUUID()) =>
      registered[name].execute(id, params, signal, undefined, { model: { input: ["text"] } })
  };
}
for (const stage of ["select", "observe", "failed-frame"])
  test("a sent action survives popup " + stage, async () => {
    const stop = new AbortController(),
      calls = [];
    const f = tools(async (op) => {
      calls.push(op);
      if (op === "act") return ok({ ...sent, canFollowWindow: true });
      if (op === stage) {
        stop.abort();
        stop.signal.throwIfAborted();
      }
      if (op === "select") return ok({ session });
      if (op === "session") return ok({ session });
      throw new Error("first frame failed");
    });
    const r = await f.run("computer_act", action, stop.signal);
    assert.ok(calls.includes(stage === "select" ? "select" : "observe"), calls.join());
    assert.equal(calls.filter((op) => op === "act").length, 1);
    assert.equal(r.details.dispatchStatus, "sent");
    assert.equal(r.details.requiresObservation, true);
    assert.equal(r.details.observation, undefined);
    if (stage !== "select") assert.equal(r.details.followedWindow.sessionId, "B");
    if (stage === "failed-frame") assert.match(r.details.followError, /first frame/);
  });

test("a script or an evicted tool result cannot supply the next model's observation baseline", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "formicand-observations-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let n = 0,
    count = 2;
  const f = tools(async () =>
    ok({
      observationId: "id" + ++n,
      accessibility: {
        available: true,
        truncated: false,
        elements: Array.from({ length: count }, (_, i) => ({
          elementId: "e" + i,
          name: "Entry " + i + " " + "x".repeat(126),
          role: "AXButton",
          actions: ["press"],
          enabled: true
        }))
      }
    })
  );
  const read = async (id) => f.run("computer_observe", { sessionId: "A" }, undefined, id);
  const shown = (r) => JSON.parse(r.content[0].text).accessibility;
  await read("cua-rpc-1");
  const first = await read("direct1");
  assert.equal(shown(first).view, "full");
  assert.equal(shown(await read("direct2")).view, "changes");
  await f.handlers.context({ messages: [{ role: "toolResult", toolCallId: "direct2", content: [] }] });
  assert.equal(shown(await read("direct3")).view, "full");
  count = 195;
  const large = await read("direct4");
  registerToolResultTrim(f.pi);
  const archived = await f.handlers.tool_result(
    { ...large, toolName: "computer_observe", toolCallId: "direct4" },
    { sessionManager: { getSessionFile: () => join(dir, "session.jsonl") } }
  );
  assert.ok(archived);
  assert.doesNotMatch(archived.content[0].text, /Entry 95 /);
  await f.handlers.context({
    messages: [{ role: "toolResult", toolCallId: "direct4", content: archived.content }]
  });
  assert.match(shown(await read("direct5")).text, /Entry 95 /);
});

test("QuickJS retains evidence across an exception for every extension input", async (t) => {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  for (const input of [
    { operation: "press", keys: "Enter" },
    { operation: "click_at", shotId: randomUUID(), x: 1, y: 2 },
    { operation: "dialog", accept: true },
    { operation: "upload", elementId: "file", paths: ["fixture.txt"] },
    { operation: "navigate", url: "https://fixture.invalid" },
    { operation: "click", elementId: "save" }
  ]) {
    const value = await vm.execute(
      {
        code: `const p=cua.chrome.use('${randomUUID()}');await p.input(${JSON.stringify(input)});throw Error('after');`
      },
      async (_, p) => {
        handoffInput.parse(p);
        return toolResult({ ok: true, dispatchStatus: "sent" });
      }
    );
    assert.equal(value.details.calls[0].dispatchStatus, "sent");
    assert.equal(value.details.dispatchStatus, "sent", input.operation);
  }
});

test("a missing observation guards the next input without resetting recoverable script state", async (t) => {
  const vm = new CuaScriptController(),
    trace = [];
  t.after(() => vm.dispose());
  const response = async (name, params) => {
    trace.push([name, params.sessionId]);
    if (name === "computer_observe") return toolResult({ observationId: "o" });
    if (name === "computer_act")
      return toolResult({ followedWindow: session, dispatchStatus: "sent", requiresObservation: true });
    return toolResult({ ok: true, dispatchStatus: "sent", requiresObservation: true });
  };
  const r = await vm.execute(
    {
      code: `
  state.w=cua.computer.use("A");await state.w.act({type:"activate"});
  const err=await state.w.act({type:"activate"}).catch(e=>e.errorCode);
  await state.w.observe();
  state.p=cua.chrome.use("page");await state.p.fill("x","a");
  const web=await state.p.click("s").catch(e=>e.errorCode);
  return [state.w.sessionId,err,web];`
    },
    response
  );
  assert.equal(r.details.vmReset, false, JSON.stringify(r.details));
  assert.deepEqual(r.details.value, ["B", "observation_required", "observation_required"]);
  assert.deepEqual(trace, [
    ["computer_observe", "A"],
    ["computer_act", "A"],
    ["computer_observe", "B"],
    ["browser_handoff", undefined]
  ]);
});

test("a wall clock rollback never extends a script's input budget", async (t) => {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  let budget;
  const f = tools(async (op, body) => {
    if (op === "observe") return ok({ observationId: "before" });
    assert.equal(op, "act");
    budget = body.budgetMs;
    actionOptions(body);
    return ok(sent);
  });
  const now = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => now() + offset);
  for (const timeoutMs of [60_000, 15_000]) {
    budget = undefined;
    const result = await vm.execute(
      { timeoutMs, code: "await cua.computer.use('A').act({type:'activate'});" },
      (name, params, signal) => {
        if (name === "computer_act") offset -= 120_000;
        return f.run(name, params, signal, "cua-rpc-clock");
      }
    );
    assert.ok(Number.isInteger(budget) && budget <= timeoutMs && budget >= 500, String(budget));
    assert.equal(result.details.dispatchStatus, "sent", JSON.stringify(result.details));
  }
});

test("a script too close to its deadline does not dispatch its next input", async (t) => {
  const vm = new CuaScriptController(),
    trace = [];
  t.after(() => vm.dispose());
  const f = tools(async (op) => {
    trace.push(op);
    return ok({ observationId: "o" });
  });
  const result = await vm.execute(
    { timeoutMs: 300, code: "await cua.computer.use('A').act({type:'activate'});" },
    (name, p, s) => f.run(name, p, s, "cua-rpc-short")
  );
  assert.deepEqual(trace, ["observe"]);
  assert.equal(result.details.errorCode, "budget_exhausted");
  assert.equal(result.details.dispatchStatus, "not_sent");
});
test("selecting a minimized window gives the script its restore credential and the task's inputs are queryable by ID", async (t) => {
  const vm = new CuaScriptController(),
    trace = [];
  t.after(() => vm.dispose());
  const id = randomUUID();
  const f = tools(async (op) => {
    trace.push(op);
    if (op === "select") return ok({ session: { ...session, restoreId: "restore" } });
    if (op === "session")
      return ok({
        session,
        access: {
          connected: true,
          inputReceipts: [{ requestId: id, dispatchStatus: "sent" }, { requestId: "other" }]
        }
      });
    return ok({ available: true, screenRecording: true, accessibility: false });
  });
  const result = await vm.execute(
    {
      code: `const w=await cua.computer.select({pid:1,windowId:2,mode:"control"});return {id:w.restoreId,status:await cua.computer.status({requestId:"${id}"})}`
    },
    (name, p, s) => f.run(name, p, s, "cua-rpc-select")
  );
  assert.deepEqual(trace, ["select", "session", "status"]);
  const { status } = result.details.value;
  assert.equal(result.details.value.id, "restore");
  assert.deepEqual(status.receipt, { requestId: id, dispatchStatus: "sent" });
  assert.equal(status.access.inputReceipts, undefined);
  assert.equal(status.availability.canControl, false);
  assert.equal(status.availability.canObserve, true);
});

test("a lost follow reply reads the actual window session and never falls back to A", async () => {
  for (const active of [session, null]) {
    const calls = [];
    const f = tools(async (op) => {
      calls.push(op);
      if (op === "act") return ok({ ...sent, canFollowWindow: true });
      if (op === "session") return ok({ session: active });
      throw Error("reply lost");
    });
    const r = await f.run("computer_act", action);
    assert.deepEqual(calls, ["act", "select", "session"]);
    assert.equal(r.details.dispatchStatus, "sent");
    assert.deepEqual(r.details.currentTarget, active ? { kind: "window", sessionId: "B" } : null);
    assert.equal(r.details.next, active ? "observe" : "discover");
    assert.equal(r.details.observation, undefined);
  }
});

test("at the 20k archive boundary only trusted CUA facts survive in the preview", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "formicand-cua-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = tools(() => {
    throw Error("no calls expected");
  });
  registerToolResultTrim(f.pi);
  const callId = randomUUID();
  const requestId = randomUUID();
  const details = {
    value: { dispatchStatus: "not_sent", requestId: "guest", log: "SECRET" },
    dispatchStatus: "sent",
    vmReset: true,
    requiresObservation: true,
    calls: [
      {
        toolName: "computer_act",
        action: "press",
        step: 1,
        requestId,
        sessionId: "S",
        dispatchStatus: "sent",
        checkStatus: "unavailable",
        next: "observe",
        params: "SECRET"
      }
    ]
  };
  const run = (length, toolName = "cua_script") =>
    f.handlers.tool_result(
      {
        toolName,
        toolCallId: callId,
        details,
        content: [{ type: "text", text: "SECRET".padEnd(length, "中") }]
      },
      { sessionManager: { getSessionFile: () => join(dir, "session.jsonl") } }
    );
  for (const n of [19999, 20000]) assert.equal(await run(n), undefined);
  const preview = (await run(20001)).content[0].text;
  assert.match(preview, /^Output too large .*tool-results.*\.json\n/);
  assert.doesNotMatch(preview, /SECRET|guest|not_sent/);
  assert.match(preview, /read_history/);
  assert.ok(preview.includes(requestId));
  assert.match(preview, /unavailable/);
  const standard = (await run(20001, "unrelated_tool")).content[0].text;
  assert.match(standard, /Preview:.*\nSECRET/);
});

test("a text model sees the same semantic action set on select, status and observation", async () => {
  const target = {
    sessionId: "A",
    mode: "control",
    state: "active",
    actionTypes: ["click", "double_click", "scroll", "drag", "press", "set_value"]
  };
  const f = tools(async (op) => {
    if (op === "session" || op === "select") return ok({ session: target, access: { connected: true } });
    if (op === "status") return ok({ available: true, screenRecording: true, accessibility: true });
    return ok({ observationId: "A1", actionTypes: target.actionTypes, coordinateClick: true });
  });
  const selected = await f.run("computer_select", { mode: "control", pid: 1, windowId: 2 });
  const status = await f.run("computer_status", {});
  for (const record of [selected.details.session, selected.details.observation, status.details.session]) {
    assert.deepEqual(record.actionTypes, ["press", "set_value"]);
  }
  assert.equal(selected.details.observation.coordinateClick, false);
  assert.equal(target.actionTypes.length, 6);
});
