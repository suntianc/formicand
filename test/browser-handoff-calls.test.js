import { test } from "node:test";
import assert from "node:assert/strict";
import { handoffCalls } from "../dist/src/kit/browser/handoff-calls.js";
import { handoffFeedback, handoffDescription } from "../dist/src/kit/browser/browser-observation.js";

const pageId = crypto.randomUUID();
const working = { pageId, pageKind: "working", stateOrigin: "url_reload" };
const coverage = {
  scope: "document",
  matches: 1,
  renderedOnly: true,
  virtualized: false,
  crossOriginFrames: 0,
  closedShadowRoots: "excluded"
};
const receipt = (text, more) => ({ ok: true, text, dispatchStatus: "sent", ...working, ...more });
const clicked = () => receipt("点击已发出，请重新观察结果");

// A page whose text and controls a test changes, with fresh control IDs on every observation.
function fakePage(answers = {}) {
  const state = { text: "Before", controls: [{ role: "button", name: "Save" }], commands: [] };
  let latest = [];
  state.execute = async (command) => {
    state.commands.push(command);
    const answer = answers[command.operation];
    if (command.operation !== "observe" || answer) return answer(state, command);
    latest = state.controls.map((control) => ({
      ...control,
      ...(!control.disabled && { id: crypto.randomUUID() + "/0" })
    }));
    const view = { title: "Page", text: state.text, coverage, controls: latest, truncated: false };
    return { ok: true, text: JSON.stringify(view), dispatchStatus: "not_sent", ...working };
  };
  state.operations = () => state.commands.map((command) => command.operation);
  state.first = () => latest[0].id;
  return state;
}
const direct = { script: false };
const observe = { operation: "observe", pageId };

test("a direct click, fill or select returns the page it leaves with usable control IDs", async () => {
  for (const [operation, text] of [
    ["click", "点击已发出，请重新观察结果"],
    ["click", "点击后页面跳转，请重新观察。"],
    ["click", "已点击，页面随即跳转。请观察新页面。"],
    ["fill", "已派发，请核对结果"],
    ["select", "选择已发出，请重新观察结果"]
  ]) {
    const page = fakePage({
      [operation]: (state) => {
        state.text = "After";
        return receipt(text, { requiresObservation: true, check: { kind: "value", status: "mismatch" } });
      }
    });
    const call = handoffCalls();
    await call(observe, page.execute, direct);
    const input = { operation, pageId, elementId: page.first() };
    const result = handoffFeedback(input, await call(input, page.execute, direct));
    assert.deepEqual(page.operations(), ["observe", operation, "observe"]);
    assert.equal(result.snapshot.text, "After");
    assert.equal(result.snapshot.controls[0].id, page.first());
    assert.match(result.text, /，结果见 snapshot。$/u);
    assert.doesNotMatch(result.text, /请/u);
    assert.equal(result.dispatchStatus, "sent");
    assert.equal(result.next, "continue");
    assert.equal(result.requiresObservation, false);
    assert.equal(result.check.status, "mismatch");
  }
});

test("a script call keeps its own receipt and sends nothing else to the page", async () => {
  const page = fakePage({ click: clicked });
  const result = await handoffCalls()({ operation: "click", pageId }, page.execute, { script: true });
  assert.deepEqual(result, clicked());
  assert.deepEqual(page.operations(), ["click"]);
});

test("a click is looked at again only while the page has not reacted or its button is waiting", async () => {
  const slow = fakePage({ click: clicked });
  let call = handoffCalls();
  await call(observe, slow.execute, direct);
  setTimeout(() => (slow.text = "After"), 400);
  const late = await call({ operation: "click", pageId, elementId: slow.first() }, slow.execute, direct);
  assert.equal(late.snapshot.text, "After");
  assert.deepEqual(slow.operations(), ["observe", "click", "observe", "observe"]);

  const saving = fakePage({
    click: (state) => {
      state.controls = [{ role: "button", name: "Save", disabled: true }];
      setTimeout(() => Object.assign(state, { text: "Saved", controls: [] }), 800);
      return clicked();
    }
  });
  call = handoffCalls();
  await call(observe, saving.execute, direct);
  const saved = await call({ operation: "click", pageId, elementId: saving.first() }, saving.execute, direct);
  assert.equal(saved.snapshot.text, "Saved");

  const still = fakePage({ click: clicked });
  call = handoffCalls();
  await call(observe, still.execute, direct);
  const input = { operation: "click", pageId, elementId: still.first() };
  const same = handoffFeedback(input, await call(input, still.execute, direct));
  assert.deepEqual(still.operations(), ["observe", "click", "observe", "observe", "observe"]);
  assert.match(same.text, /尚无变化/u);
  assert.equal(same.next, "observe");
  assert.equal(same.snapshot.controls[0].id, still.first());

  // A filtered view cannot show that the rest of the page stayed the same.
  const narrow = fakePage({ click: clicked });
  call = handoffCalls();
  await call({ ...observe, query: { role: "button" } }, narrow.execute, direct);
  await call({ operation: "click", pageId, elementId: narrow.first() }, narrow.execute, direct);
  assert.deepEqual(narrow.operations(), ["observe", "click", "observe"]);
});

test("receipts that need another answer, failed inputs and downloads stay as they are", async () => {
  for (const [answer, options] of [
    [receipt("网页弹出确认框：「请重新观察」。页面在等回答，用 dialog 确定（accept: true）或取消后再继续")],
    [receipt("详情已在后台打开，请使用 list 查看。")],
    [{ ...receipt("输入可能只发出了一部分，请重新观察"), ok: false, dispatchStatus: "unknown" }],
    [{ ...clicked(), pageKind: undefined }],
    [receipt("已下载", { download: { path: "a.txt" } }), { expectDownload: true }],
    [clicked(), { expectDownload: true }]
  ]) {
    const page = fakePage({ click: () => answer });
    const result = await handoffCalls()({ operation: "click", pageId, ...options }, page.execute, direct);
    assert.equal(result, answer);
    assert.deepEqual(page.operations(), ["click"]);
  }
});

test("a guarded click already in its state reads the page once", async () => {
  const met = { check: { kind: "checked", status: "condition_met" }, checked: true };
  const page = fakePage({
    click: () => ({ ...receipt("控件已处于目标状态", met), dispatchStatus: "not_sent" })
  });
  const call = handoffCalls();
  await call(observe, page.execute, direct);
  const input = { operation: "click", pageId, elementId: page.first(), desiredChecked: true };
  const result = handoffFeedback(input, await call(input, page.execute, direct));
  assert.deepEqual(page.operations(), ["observe", "click", "observe"]);
  assert.equal(result.dispatchStatus, "not_sent");
  assert.equal(result.check.status, "condition_met");
  assert.equal(result.next, "continue");
});

test("a failed look keeps the receipt, says why and never repeats the input", async () => {
  const dialog = "网页弹出确认框：「Later?」。页面在等回答";
  for (const observed of [
    () => ({ ok: false, text: dialog, dispatchStatus: "not_sent", ...working }),
    () => receipt(dialog),
    () => {
      throw new Error("连接已断开");
    }
  ]) {
    const page = fakePage({ click: clicked, observe: observed });
    const input = { operation: "click", pageId };
    const result = handoffFeedback(input, await handoffCalls()(input, page.execute, direct));
    assert.equal(result.ok, true);
    assert.equal(result.dispatchStatus, "sent");
    assert.equal(result.next, "observe");
    assert.match(result.observationError, /Later|断开/u);
    assert.equal("snapshot" in result, false);
    assert.equal(page.operations().filter((name) => name === "click").length, 1);
  }
  const page = fakePage({ click: clicked });
  const controller = new AbortController();
  const cancelled = handoffCalls()({ operation: "click", pageId }, page.execute, {
    script: false,
    signal: controller.signal
  });
  setTimeout(() => controller.abort(), 50);
  assert.equal((await cancelled).dispatchStatus, "sent");
  assert.deepEqual(page.operations(), ["click"]);
});

test("a call made at the same time waits for the look, and a failure does not block the next", async () => {
  const page = fakePage({
    click: (state) => {
      state.text = "After";
      return clicked();
    },
    show: () => {
      throw new Error("closed");
    }
  });
  const call = handoffCalls();
  await call(observe, page.execute, direct);
  const [first, second] = await Promise.all([
    call({ operation: "click", pageId, elementId: page.first() }, page.execute, direct),
    call(observe, page.execute, direct)
  ]);
  assert.deepEqual(page.operations(), ["observe", "click", "observe", "observe"]);
  assert.notEqual(first.snapshot.controls[0].id, JSON.parse(second.text).controls[0].id);
  await assert.rejects(call({ operation: "show", pageId }, page.execute, direct), /closed/);
  assert.equal((await call(observe, page.execute, direct)).ok, true);
});

test("only the application with cua_script is told to use it for several steps", () => {
  for (const windows of [false, true]) {
    assert.match(handoffDescription({ windows, scripts: true }), /For several steps use cua_script/);
    assert.doesNotMatch(handoffDescription({ windows }), /cua_script/);
  }
});
