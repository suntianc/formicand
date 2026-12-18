import assert from "node:assert/strict";
import { test } from "node:test";
import { PNG } from "pngjs";
import { setTimeout as delay } from "node:timers/promises";
import { ComputerUse, ComputerUseError, computerAction } from "../dist/src/kit/computer/computer-use.js";

const target = {
  pid: 100,
  windowId: 200,
  bundleId: "org.formicand.fixture",
  application: "Fixture",
  title: "Probe"
};
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const node = (fields = {}) => ({
  elementId: "root",
  role: "AXButton",
  name: "Save",
  enabled: true,
  actions: ["press"],
  path: [],
  identity: "native-1",
  fingerprint: "state-1",
  ...fields
});
const frame = (elements = [node()], fields = {}) => ({
  width: 1,
  height: 1,
  image,
  frame: { x: 0, y: 0, width: 1, height: 1 },
  accessibilityText: "AXButton · Save",
  accessibility: { elements, available: true, truncated: false },
  ...fields
});
function fixture(overrides = {}, clock) {
  const effects = [];
  const driver = {
    status: async () => ({ available: true, screenRecording: true, accessibility: true, windows: [target] }),
    observe: async () => frame(),
    act: async (_target, action) => {
      effects.push(action);
    },
    ...overrides
  };
  return { computer: new ComputerUse(driver, clock), effects };
}
const authorize = (computer, mode = "control") => {
  computer.connect(true);
  return computer.select("task", target.pid, target.windowId, mode);
};

test("coordinate clicks, AX presses and keys request settled feedback against the consumed frame", async () => {
  let inputs = 0;
  const { computer } = fixture({
    act: async () => {
      inputs++;
    },
    observe: async (_target, _signal, _limit, _start, sampling) => {
      const changed = inputs > 0 && sampling?.beforeAction === String(inputs - 1).repeat(64);
      const pixels = new PNG({ width: 1, height: 1 });
      pixels.data.set([changed ? inputs : 0, 0, 0, 255]);
      return frame([node()], {
        image: PNG.sync.write(pixels).toString("base64"),
        pixelDigest: String(changed ? inputs : 0).repeat(64),
        previousImageHash: changed ? String(inputs).repeat(64) : undefined,
        accessibilityText: changed ? "destination " + inputs : "old page"
      });
    }
  });
  const { sessionId } = await authorize(computer);
  let observed = await computer.observe("task", sessionId);
  for (const type of ["click", "press", "key"]) {
    const action =
      type === "click"
        ? { type, x: 0, y: 0, button: "left" }
        : type === "press"
          ? { type, elementId: observed.accessibility.elements[0].elementId }
          : { type, keys: ["PageDown"] };
    const result = await computer.act("task", sessionId, observed.observationId, action, undefined, true);
    assert.equal(result.dispatchStatus, "sent");
    assert.equal(Object.hasOwn(result, "effectVerified"), false);
    assert.notEqual(result.observation.image, observed.image);
    observed = result.observation;
    assert.equal(observed.accessibilityText, "destination " + inputs);
    assert.equal(observed.renderStability, "verified");
    assert.equal(observed.renderEvidence, "pixels_settled");
    assert.equal(observed.pixelDigest, undefined);
  }
  assert.equal(inputs, 3);
});

test("web screenshot verification requires matching consecutive images and readable page content", async () => {
  for (const [previousImageHash, pageLoadState, expected] of [
    ["static", "content_present", "verified"],
    ["different", "content_present", "unverified"],
    ["static", "loading", "unverified"],
    ["static", "empty", "unverified"],
    ["static", "unknown", "unverified"],
    [undefined, "content_present", "unverified"],
    ["static", undefined, "verified"]
  ]) {
    const { computer, effects } = fixture({
      observe: async () =>
        frame([], { pixelDigest: "static", previousImageHash, pageLoadState, documentId: "legacy-private" })
    });
    const { sessionId } = await authorize(computer);
    const before = await computer.observe("task", sessionId);
    const result = await computer.act(
      "task",
      sessionId,
      before.observationId,
      { type: "click", button: "left", x: 0, y: 0 },
      undefined,
      true
    );
    for (const observed of [before, result.observation, computer.preview("task")]) {
      assert.equal(observed.renderStability, expected);
      assert.equal(observed.pageLoadState, pageLoadState);
      assert.equal(observed.renderEvidence, expected === "verified" ? "pixels_settled" : undefined);
      assert.equal(Object.hasOwn(observed, "previousImageHash"), false);
      assert.equal(Object.hasOwn(observed, "documentId"), false);
    }
    assert.equal(effects.length, 1);
    computer.finishTask("task");
  }
});

test("AX element IDs stay stable for one control, act only on the latest observation, and never expose native references", async () => {
  let elements = [node()];
  const { computer, effects } = fixture({ observe: async () => frame(elements) });
  const grant = await authorize(computer);
  const first = await computer.observe("task", grant.sessionId);
  const element = first.accessibility.elements[0];
  assert.equal(element.elementId, "e1");
  assert.equal(element.path, undefined);
  assert.equal(element.identity, undefined);
  assert.equal(element.fingerprint, undefined);
  // The same native control keeps its ID; a new one gets the next ID.
  elements = [
    node(),
    node({ elementId: "0", parentId: "root", path: [0], identity: "native-2", name: "Cancel" })
  ];
  const second = await computer.observe("task", grant.sessionId);
  assert.deepEqual(
    second.accessibility.elements.map(({ elementId, parentId }) => [elementId, parentId]),
    [
      ["e1", undefined],
      ["e2", "e1"]
    ]
  );
  await assert.rejects(
    computer.act("task", grant.sessionId, first.observationId, { type: "press", elementId: "e1" }),
    { errorCode: "stale_observation", dispatchStatus: "not_sent" }
  );
  await computer.act("task", grant.sessionId, second.observationId, { type: "press", elementId: "e1" });
  assert.deepEqual(effects, [{ type: "press", elementId: "root" }]);
  await assert.rejects(
    computer.act("task", grant.sessionId, second.observationId, { type: "press", elementId: "e1" }),
    { errorCode: "stale_observation" }
  );
  // A control the latest observation no longer lists cannot be pressed by its old ID.
  elements = [node({ identity: "native-3", name: "Done" })];
  const third = await computer.observe("task", grant.sessionId);
  assert.equal(third.accessibility.elements[0].elementId, "e3");
  await assert.rejects(
    computer.act("task", grant.sessionId, third.observationId, { type: "press", elementId: "e2" }),
    { errorCode: "stale_element", dispatchStatus: "not_sent" }
  );
});

test("a slow AX action reobserves the same control once and refuses a replaced control or a timed-out coordinate", async () => {
  let now = 1000,
    state = "first",
    captures = 0;
  const { computer, effects } = fixture(
    {
      observe: async () => {
        captures++;
        return frame([node({ role: "AXTextField", actions: ["set_value"], fingerprint: state })]);
      }
    },
    () => now
  );
  const grant = await authorize(computer);
  const observe = () => computer.observe("task", grant.sessionId);
  const act = (obs, action) => computer.act("task", grant.sessionId, obs.observationId, action);
  const fill = (obs) =>
    act(obs, { type: "set_value", value: "updated", elementId: obs.accessibility.elements[0].elementId });
  const first = await observe();
  now += 100_000;
  await fill(first);
  await assert.rejects(fill(first), { errorCode: "stale_observation" });
  assert.equal(captures, 2);
  const second = await observe();
  now += 100_000;
  state = "changed";
  await assert.rejects(fill(second), { errorCode: "stale_element", dispatchStatus: "not_sent" });
  const third = await observe();
  now += 31_000;
  await assert.rejects(act(third, { type: "click", button: "left", x: 0, y: 0 }), {
    errorCode: "stale_observation",
    dispatchStatus: "not_sent"
  });
  assert.deepEqual(effects, [{ type: "set_value", elementId: "root", value: "updated" }]);
});

test("AX actions reject unsupported/disabled/secure controls and observation-only grants", async () => {
  for (const fields of [
    { enabled: false },
    { actions: [] },
    { role: "AXSecureTextField", value: "DO_NOT_EXPOSE", actions: ["set_value"] }
  ]) {
    const { computer, effects } = fixture({ observe: async () => frame([node(fields)]) });
    const grant = await authorize(computer);
    const observed = await computer.observe("task", grant.sessionId);
    const element = observed.accessibility.elements[0];
    const type = fields.role ? "set_value" : "press";
    await assert.rejects(
      computer.act("task", grant.sessionId, observed.observationId, {
        type,
        elementId: element.elementId,
        value: "replacement"
      }),
      { errorCode: "element_unavailable", dispatchStatus: "not_sent" }
    );
    assert.equal(effects.length, 0);
    if (fields.role) {
      assert.equal(element.value, undefined);
      assert.deepEqual(element.actions, []);
      assert.equal(JSON.stringify(computer.preview("task")).includes("DO_NOT_EXPOSE"), false);
    }
  }
  const { computer } = fixture();
  const grant = await authorize(computer, "observe");
  const observed = await computer.observe("task", grant.sessionId);
  await assert.rejects(
    computer.act("task", grant.sessionId, observed.observationId, {
      type: "press",
      elementId: observed.accessibility.elements[0].elementId
    }),
    { status: 403 }
  );
});

test("wait polls a changing AX control until enabled, returns fresh IDs, and does not send input", async () => {
  let captures = 0;
  const { computer, effects } = fixture({ observe: async () => frame([node({ enabled: ++captures >= 3 })]) });
  const grant = await authorize(computer);
  const old = await computer.observe("task", grant.sessionId);
  const result = await computer.wait(
    "task",
    grant.sessionId,
    { type: "element", role: "AXButton", name: "Save", state: "enabled" },
    1000
  );
  assert.equal(result.status, "condition_met");
  assert.ok(captures >= 3);
  assert.notEqual(result.observation.observationId, old.observationId);
  assert.equal(result.observation.accessibility.elements[0].enabled, true);
  assert.deepEqual(effects, []);
  await assert.rejects(computer.act("task", grant.sessionId, old.observationId, { type: "activate" }), {
    errorCode: "stale_observation"
  });
  await computer.act("task", grant.sessionId, result.observation.observationId, {
    type: "press",
    elementId: result.observation.accessibility.elements[0].elementId
  });
});

test("text/value waits and timeout supply current observation without claiming task success", async () => {
  const { computer } = fixture({
    observe: async () =>
      frame([node({ role: "AXTextField", name: "Filename", value: "report.pdf", actions: ["set_value"] })], {
        accessibilityText: "Export complete"
      })
  });
  const grant = await authorize(computer);
  for (const condition of [
    { type: "accessibility_text", text: "Export complete", state: "present" },
    { type: "element", name: "Filename", value: "report.pdf", state: "present" },
    { type: "element", name: "Missing dialog", state: "absent" }
  ])
    assert.equal((await computer.wait("task", grant.sessionId, condition, 100)).status, "condition_met");
  const timeout = await computer.wait(
    "task",
    grant.sessionId,
    { type: "element", name: "Export failed", state: "present" },
    30
  );
  assert.equal(timeout.status, "timeout");
  assert.equal(timeout.timeoutReason, "condition_not_met");
  assert.equal(typeof timeout.observation.observationId, "string");
  assert.equal(timeout.observation.image, image);
  assert.equal(Object.hasOwn(timeout, "effectVerified"), false);
  assert.ok(timeout.waitedMs < 300, "polling must respect the deadline");
});

test("deep window text and actionable controls beyond the first 200 remain reachable", async () => {
  let now = 1;
  const tree = Array.from({ length: 520 }, (_, i) =>
    node({
      elementId: String(i),
      ...(i ? { parentId: "0" } : {}),
      path: i ? [i - 1] : [],
      identity: "node-" + i,
      name: i === 440 ? "默认收藏夹" : "row " + i,
      role: i === 440 ? "AXLink" : "AXGroup"
    })
  );
  const limits = [];
  let slow = false;
  const { computer, effects } = fixture(
    {
      observe: async (_target, _signal, limit = 200) => {
        limits.push(limit);
        return frame([], {
          accessibilityText: "summary prefix",
          accessibility: {
            available: true,
            truncated: tree.length > limit,
            elements: tree.slice(0, slow && limit === 200 ? 33 : limit)
          }
        });
      }
    },
    () => now
  );
  const grant = await authorize(computer);
  const initial = await computer.observe("task", grant.sessionId);
  assert.equal(initial.accessibility.elements.length, 200);
  const expanded = await computer.observe("task", grant.sessionId, undefined, 600);
  assert.equal(expanded.accessibility.elements.length, 520);
  await assert.rejects(async () => computer.observe("task", grant.sessionId, undefined, 1201), /maxElements/);
  slow = true;
  const waited = await computer.wait(
    "task",
    grant.sessionId,
    { type: "accessibility_text", text: "默认收藏夹", state: "present" },
    1500
  );
  assert.equal(waited.status, "condition_met");
  const result = waited.observation;
  assert.deepEqual(waited.scan, { elementCount: 520, available: true, truncated: false });
  assert.equal(result.accessibility.truncated, true);
  assert.ok(result.accessibility.elements.length <= 200);
  assert.ok(result.accessibilityText.includes("默认收藏夹"));
  const link = result.accessibility.elements.find((el) => el.name === "默认收藏夹");
  assert.equal(result.accessibility.elements[0].elementId, link.parentId);
  now += 100_000;
  await computer.act("task", grant.sessionId, result.observationId, {
    type: "press",
    elementId: link.elementId
  });
  assert.deepEqual(effects, [{ type: "press", elementId: "440" }]);
  assert.ok(limits.at(-1) > 440);
  const joined = "默认收藏夹\nAXGroup · row 441";
  const multiline = await computer.wait(
    "task",
    grant.sessionId,
    { type: "accessibility_text", text: joined, state: "present" },
    1500
  );
  assert.equal(multiline.status, "condition_met");
  assert.ok(multiline.observation.accessibilityText.includes(joined));
  assert.ok(multiline.observation.accessibility.elements.some((el) => el.name === "row 441"));
});

test("incomplete/unavailable AX observations cannot prove text or element absence", async () => {
  for (const fields of [
    { available: false, truncated: false },
    { available: true, truncated: true }
  ]) {
    const { computer } = fixture({
      observe: async () =>
        frame([], { accessibilityText: "visible prefix", accessibility: { elements: [], ...fields } })
    });
    const grant = await authorize(computer, "observe");
    for (const condition of [
      { type: "element", name: "missing", state: "absent" },
      { type: "accessibility_text", text: "not in visible prefix", state: "absent" }
    ]) {
      const timeout = await computer.wait("task", grant.sessionId, condition, 10);
      assert.equal(timeout.status, "timeout");
      assert.equal(
        timeout.timeoutReason,
        fields.available ? "accessibility_truncated" : "accessibility_unavailable"
      );
    }
  }
  const { computer } = fixture({
    observe: async () =>
      frame([], {
        accessibilityText: "visible prefix",
        accessibility: { elements: [], available: true, truncated: true }
      })
  });
  const grant = await authorize(computer, "observe");
  assert.equal(
    (
      await computer.wait(
        "task",
        grant.sessionId,
        { type: "accessibility_text", text: "visible prefix", state: "present" },
        10
      )
    ).status,
    "condition_met"
  );
});

test("wait deadline bounds a stuck later capture and preserves its last fresh credential", async () => {
  let captures = 0;
  const { computer } = fixture({
    observe: async (_target, signal) => {
      if (++captures > 1) await delay(10_000, undefined, { signal });
      return frame();
    }
  });
  const grant = await authorize(computer);
  const result = await computer.wait(
    "task",
    grant.sessionId,
    { type: "element", name: "missing", state: "present" },
    350
  );
  assert.equal(result.status, "timeout");
  assert.ok(result.waitedMs < 1000);
  await computer.act("task", grant.sessionId, result.observation.observationId, {
    type: "press",
    elementId: result.observation.accessibility.elements[0].elementId
  });
});

test("a task stop and caller abort stop wait and invalidate old observations", async () => {
  for (const stopped of [true, false]) {
    let captures = 0,
      started;
    const began = new Promise((resolve) => {
      started = resolve;
    });
    const { computer, effects } = fixture({
      observe: async (_target, signal) => {
        if (++captures > 1) {
          started();
          await delay(10_000, undefined, { signal });
        }
        return frame();
      }
    });
    const grant = await authorize(computer);
    const old = await computer.observe("task", grant.sessionId);
    const abort = new AbortController();
    const waiting = computer.wait(
      "task",
      grant.sessionId,
      { type: "element", name: "missing", state: "present" },
      1000,
      abort.signal
    );
    const rejected = assert.rejects(waiting, { name: "AbortError" });
    await began;
    if (stopped) computer.finishTask("task");
    else abort.abort();
    await rejected;
    await assert.rejects(computer.act("task", grant.sessionId, old.observationId, { type: "activate" }));
    assert.deepEqual(effects, []);
  }
});

test("wait rejects empty, overlong or invalid conditions before observing", async () => {
  let observed = 0;
  const { computer } = fixture({
    observe: async () => {
      observed++;
      return frame();
    }
  });
  const grant = await authorize(computer);
  for (const condition of [
    null,
    [],
    {},
    { type: "element", state: "present" },
    { type: "element", name: " ", state: "absent" },
    { type: "accessibility_text", text: "", state: "absent" },
    { type: "accessibility_text", text: "x".repeat(513), state: "present" }
  ])
    assert.throws(() => computer.wait("task", grant.sessionId, condition, 10), {
      errorCode: "invalid_argument"
    });
  for (const timeout of [0, -1, 30_001, 1.5, "10"])
    assert.throws(
      () =>
        computer.wait("task", grant.sessionId, { type: "element", name: "Save", state: "present" }, timeout),
      { status: 400 }
    );
  assert.equal(observed, 0);
  for (const action of [
    { type: "press", elementId: "" },
    { type: "set_value", elementId: "x", value: "a\0b" },
    { type: "set_value", elementId: "x", value: "中".repeat(6000) }
  ])
    assert.throws(() => computerAction(action));
  assert.deepEqual(computerAction({ type: "set_value", elementId: "id", value: "" }), {
    type: "set_value",
    elementId: "id",
    value: ""
  });
});

test("invalid driver AX trees fail explicitly and revoke prior observations", async () => {
  for (const nodes of [
    Array.from({ length: 201 }, (_, index) => node({ elementId: String(index) })),
    [node(), node()],
    [node({ path: [-1] })],
    [node({ name: "x".repeat(513) })]
  ]) {
    let captures = 0;
    const { computer } = fixture({ observe: async () => (++captures === 1 ? frame() : frame(nodes)) });
    const grant = await authorize(computer);
    const old = await computer.observe("task", grant.sessionId);
    await assert.rejects(computer.observe("task", grant.sessionId), {
      status: 502,
      errorCode: "invalid_driver_response"
    });
    await assert.rejects(computer.act("task", grant.sessionId, old.observationId, { type: "activate" }), {
      errorCode: "stale_observation"
    });
  }
});

test("unknown native delivery stays unknown, explicit sent failure stays sent, neither credential can be reused", async () => {
  for (const failure of [
    new Error("driver connection lost"),
    new ComputerUseError(409, "partial delivery", "native_action_failed", "sent", true)
  ]) {
    let attempts = 0;
    const { computer } = fixture({
      act: async () => {
        attempts++;
        throw failure;
      }
    });
    const grant = await authorize(computer);
    const observed = await computer.observe("task", grant.sessionId);
    const action = { type: "press", elementId: observed.accessibility.elements[0].elementId };
    await assert.rejects(computer.act("task", grant.sessionId, observed.observationId, action), {
      dispatchStatus: failure instanceof ComputerUseError ? "sent" : "unknown",
      requiresObservation: true
    });
    await assert.rejects(computer.act("task", grant.sessionId, observed.observationId, action), {
      errorCode: "stale_observation"
    });
    assert.equal(attempts, 1);
  }
});

test("confirmation is scoped to a control that explicitly supports it", async () => {
  const { computer, effects } = fixture({ observe: async () => frame([node({ actions: ["confirm"] })]) });
  const { sessionId } = await authorize(computer);
  const observed = await computer.observe("task", sessionId);
  const elementId = observed.accessibility.elements[0].elementId;
  await assert.rejects(computer.act("task", sessionId, observed.observationId, { type: "press", elementId }));
  await computer.act("task", sessionId, observed.observationId, { type: "confirm", elementId });
  assert.deepEqual(effects, [{ type: "confirm", elementId: "root" }]);
});

test("window cursors resume past 1200, expire on replacement and preserve deep AX credentials", async () => {
  let now = 1;
  const total = 1505;
  const budgets = [];
  const { computer, effects } = fixture(
    {
      observe: async (_target, _signal, limit, cursor) => {
        const start = cursor?.path[0] ?? 0;
        budgets.push(limit);
        const end = Math.min(total, start + limit);
        const elements = Array.from({ length: end - start }, (_, n) => {
          const i = start + n;
          return node({ elementId: String(i), path: [i], name: i === total - 1 ? "下一页" : "row " + i });
        });
        return frame(elements, {
          accessibilityText: "",
          accessibility: {
            available: true,
            elements,
            truncated: end < total,
            ...(end < total
              ? { next: { path: [end], identities: ["root", String(end)] }, incomplete: false }
              : {})
          }
        });
      }
    },
    () => now
  );
  const { sessionId } = await authorize(computer);
  const first = await computer.observe("task", sessionId, undefined, 1200);
  assert.equal(typeof first.nextCursor, "string");
  const last = await computer.observe("task", sessionId, undefined, 1200, first.nextCursor);
  assert.equal(last.accessibility.elements[0].name, "row 1200");
  assert.equal(last.nextCursor, undefined);
  await assert.rejects(computer.observe("task", sessionId, undefined, 10, first.nextCursor), {
    errorCode: "stale_cursor"
  });
  const result = await computer.wait(
    "task",
    sessionId,
    { type: "element", name: "下一页", state: "present" },
    2000
  );
  assert.equal(result.scan.elementCount, total);
  assert.equal(result.status, "condition_met");
  now += 60000;
  await computer.act("task", sessionId, result.observation.observationId, {
    type: "press",
    elementId: result.observation.accessibility.elements.find((e) => e.name === "下一页").elementId
  });
  assert.deepEqual(effects, [{ type: "press", elementId: "1504" }]);
  assert.equal(budgets.at(-1), 1200);
  for (const [name, expected] of [
    ["row 10", "timeout"],
    ["不存在", "condition_met"]
  ]) {
    assert.equal(
      (await computer.wait("task", sessionId, { type: "element", name, state: "absent" }, 350)).status,
      expected
    );
  }
});

test("stalled pages keep the same continuation and never invent cross-page text", async () => {
  const anchor = { path: [1], identities: ["root", "node"] };
  let stall = true;
  const { computer } = fixture({
    observe: async (_target, _signal, _limit, start) => {
      const elements = start && stall ? [] : [node({ name: start ? "B" : "A" })];
      const next = (!start || stall) && anchor;
      return frame(elements, {
        accessibilityText: "",
        accessibility: { available: true, elements, truncated: !!next, ...(next ? { next } : {}) }
      });
    }
  });
  const { sessionId } = await authorize(computer);
  const page = await computer.observe("task", sessionId);
  await assert.rejects(computer.observe("task", sessionId, undefined, 200, page.nextCursor), {
    errorCode: "scan_stalled"
  });
  stall = false;
  assert.equal(
    (await computer.observe("task", sessionId, undefined, 200, page.nextCursor)).accessibility.elements[0]
      .name,
    "B"
  );
  const cond = (text) => ({ type: "accessibility_text", text, state: "present" });
  stall = true;
  const timeout = await computer.wait("task", sessionId, cond("A\n\nAXButton · B"), 100);
  assert.equal(timeout.timeoutReason, "accessibility_truncated");
  stall = false;
  assert.equal(
    (await computer.wait("task", sessionId, cond("A\nAXButton · B"), 200)).status,
    "condition_met"
  );
  assert.equal((await computer.wait("task", sessionId, cond("A\n\nAXButton · B"), 100)).status, "timeout");
});

test("wait restarts at the root after navigation invalidates a native page anchor", async () => {
  const starts = [];
  let navigated = false;
  const { computer } = fixture({
    observe: async (_target, _signal, _limit, start) => {
      starts.push(start?.path);
      if (start) {
        navigated = true;
        throw new ComputerUseError(409, "tree changed", "stale_cursor", "not_sent", true);
      }
      const elements = [node({ name: navigated ? "新页面" : "旧页面" })];
      return frame(elements, {
        accessibilityText: "",
        accessibility: {
          elements,
          available: true,
          truncated: !navigated,
          ...(!navigated ? { next: { path: [2], identities: ["old-root", "old-child"] } } : {})
        }
      });
    }
  });
  const { sessionId } = await authorize(computer);
  const result = await computer.wait(
    "task",
    sessionId,
    { type: "element", name: "新页面", state: "present" },
    500
  );
  assert.equal(result.status, "condition_met");
  assert.deepEqual(starts, [undefined, [2], undefined]);
  assert.equal(result.scan.elementCount, 1);
});

async function postAction(computer, sessionId, observationId, after, extra = {}) {
  const { runComputerOperation } = await import("../dist/src/kit/computer/computer-requests.js");
  return runComputerOperation(
    computer,
    "task",
    "act",
    { sessionId, observationId, action: { type: "press", elementId: "e1" }, after, ...extra },
    undefined,
    computer.requestEpoch("task")
  );
}
const receiptCondition = {
  kind: "condition",
  condition: { type: "accessibility_text", text: "receipt 73", state: "present" },
  timeoutMs: 100
};
test("an after condition distinguishes new evidence, preexisting notices and an expired check", async () => {
  for (const state of ["condition_met", "preexisting", "timeout"]) {
    let n = 0;
    const { computer, effects } = fixture({
      observe: async () =>
        frame([node()], {
          accessibilityText:
            state === "preexisting" || (++n > 1 && state === "condition_met") ? "receipt 73" : "Ready"
        })
    });
    const { sessionId } = await authorize(computer);
    const before = await computer.observe("task", sessionId);
    const result = await postAction(computer, sessionId, before.observationId, receiptCondition);
    assert.equal(result.dispatchStatus, "sent");
    assert.equal(result.check.status, state === "preexisting" ? "unavailable" : state);
    if (state === "preexisting") assert.equal(result.check.reason, "preexisting");
    assert.equal(result.requiresObservation, state !== "condition_met");
    assert.equal(effects.length, 1);
    if (result.requiresObservation) {
      await assert.rejects(
        computer.act("task", sessionId, result.observation?.observationId, { type: "activate" }),
        { errorCode: "stale_observation" }
      );
      assert.equal(effects.length, 1);
    }
  }
});
test("post-action options are validated before input, including conflicting legacy options and insufficient time", async () => {
  const { computer, effects } = fixture();
  const { sessionId } = await authorize(computer);
  const { observationId } = await computer.observe("task", sessionId);
  for (const [after, extra] of [
    [{ kind: "field" }, {}],
    [{ kind: "bad" }, {}],
    [{ kind: "dispatch", timeoutMs: 4 }, {}],
    [receiptCondition, { observeAfter: true }],
    [{ kind: "condition", condition: {} }, {}],
    [receiptCondition, { budgetMs: 25 }],
    [{ ...receiptCondition, timeoutMs: 2000 }, { budgetMs: 1500 }]
  ]) {
    await assert.rejects(postAction(computer, sessionId, observationId, after, extra), {
      dispatchStatus: "not_sent"
    });
  }
  assert.deepEqual(effects, []);
});
test("request IDs retain dispatch across observation loss and window changes, and do not allow replay", async () => {
  const { randomUUID } = await import("node:crypto");
  const requestId = randomUUID();
  let n = 0;
  const { computer, effects } = fixture({
    observe: async () => {
      if (n++ === 1) {
        assert.equal(computer.access("task").inputReceipts.at(-1).dispatchStatus, "sent");
        throw Error("post-dispatch capture failed");
      }
      return frame();
    }
  });
  const { sessionId } = await authorize(computer);
  const before = await computer.observe("task", sessionId);
  const r = await postAction(computer, sessionId, before.observationId, { kind: "settled" }, { requestId });
  assert.equal(r.requestId, requestId);
  assert.equal(r.requiresObservation, true);
  computer.release("task", sessionId);
  const next = await authorize(computer);
  const current = await computer.observe("task", next.sessionId);
  assert.equal(computer.access("task").inputReceipts.at(-1).dispatchStatus, "sent");
  assert.ok(!JSON.stringify(computer.access("other")).includes(requestId));
  assert.ok(!JSON.stringify(computer.access()).includes(requestId));
  await assert.rejects(
    postAction(computer, next.sessionId, current.observationId, { kind: "dispatch" }, { requestId }),
    { errorCode: "duplicate_input" }
  );
  assert.equal(effects.length, 1);
  await assert.rejects(
    computer.select("task", target.pid, target.windowId, "control", undefined, sessionId),
    { errorCode: "session_changed" }
  );
  assert.equal(computer.current("task").sessionId, next.sessionId);
});
test("field checks rely on the driver's complete comparison without trusting a truncated AX value", async () => {
  for (const match of [true, false]) {
    const long = "x".repeat(240);
    const { computer } = fixture({
      observe: async () =>
        frame([node({ role: "AXTextField", actions: ["set_value"], value: long })], { pixelDigest: "same" }),
      act: async () => ({ fieldMatches: match })
    });
    const { sessionId } = await authorize(computer);
    const before = await computer.observe("task", sessionId);
    const result = await postAction(
      computer,
      sessionId,
      before.observationId,
      { kind: "field" },
      { action: { type: "set_value", elementId: "e1", value: long + "end" } }
    );
    assert.equal(result.check.status, match ? "condition_met" : "mismatch");
    assert.equal(JSON.stringify(result).includes(long + "end"), false);
  }
});

test("a new window interrupts a pending condition and invalidates the old observation", async () => {
  let reads = 0;
  const popup = { ...target, windowId: 201 };
  const { computer, effects } = fixture({
    status: async () => ({
      available: true,
      screenRecording: true,
      accessibility: true,
      windows: reads >= 2 ? [target, popup] : [target]
    }),
    observe: async () => {
      reads++;
      return frame();
    }
  });
  const { sessionId } = await authorize(computer);
  const before = await computer.observe("task", sessionId);
  const result = await postAction(computer, sessionId, before.observationId, {
    ...receiptCondition,
    timeoutMs: 1500
  });
  assert.equal(result.check.reason, "window_changed");
  assert.equal(result.check.status, "unavailable");
  assert.deepEqual(result.openedWindows, [popup]);
  assert.equal(result.observation, undefined);
  assert.equal(result.requiresObservation, true);
  assert.equal(reads, 2);
  assert.equal(effects.length, 1);
});
test("an incomplete pre-action tree cannot establish that a receipt is new", async () => {
  let first = true;
  const { computer } = fixture({
    observe: async () => {
      if (!first) return frame([node()], { accessibilityText: "receipt 73" });
      first = false;
      return frame([node()], { accessibility: { elements: [node()], available: true, truncated: true } });
    }
  });
  const { sessionId } = await authorize(computer);
  const before = await computer.observe("task", sessionId);
  const result = await postAction(computer, sessionId, before.observationId, receiptCondition);
  assert.equal(result.check.status, "unavailable");
  assert.equal(result.check.reason, "incomplete_baseline");
  assert.equal(result.requiresObservation, true);
});
test("a proven field match survives loss of the post-action frame", async () => {
  let reads = 0;
  const { computer } = fixture({
    observe: async () => {
      if (reads++) throw Error("capture failed");
      return frame([node({ actions: ["set_value"], role: "AXTextField" })]);
    },
    act: async () => ({ fieldMatches: true })
  });
  const { sessionId } = await authorize(computer);
  const before = await computer.observe("task", sessionId);
  const result = await postAction(
    computer,
    sessionId,
    before.observationId,
    { kind: "field" },
    { action: { type: "set_value", elementId: "e1", value: "done" } }
  );
  assert.equal(result.dispatchStatus, "sent");
  assert.equal(result.check.status, "condition_met");
  assert.equal(result.requiresObservation, true);
  assert.equal(result.observation, undefined);
});
test("cancellation after typing prevents the trailing key and preserves the typed part", async () => {
  const stop = new AbortController();
  const inputs = [];
  const { computer } = fixture({
    act: async (_window, input) => {
      inputs.push(input.type);
      stop.abort();
    }
  });
  const { sessionId } = await authorize(computer);
  const before = await computer.observe("task", sessionId);
  await assert.rejects(
    computer.act(
      "task",
      sessionId,
      before.observationId,
      { type: "type", text: "ready", keys: ["Enter"] },
      stop.signal,
      true
    ),
    { dispatchStatus: "sent", requiresObservation: true }
  );
  assert.deepEqual(inputs, ["type"]);
});

test("observation and wait advertise only actions the selected mode and driver permit", async () => {
  for (const mode of ["observe", "control"]) {
    const { computer } = fixture({
      actionTypes: ["press", "key", "click"],
      observe: async () =>
        frame([node({ actions: ["press", "confirm"] })], { coordinateClick: false, supportedKeys: [] })
    });
    const { sessionId } = await authorize(computer, mode);
    const observed = await computer.observe("task", sessionId);
    const waited = await computer.wait(
      "task",
      sessionId,
      { type: "element", name: "Save", state: "present" },
      200
    );
    for (const view of [observed, waited.observation]) {
      const permitted = mode === "observe" ? [] : ["press"];
      assert.deepEqual(view.actionTypes, permitted);
      assert.deepEqual(view.accessibility.elements[0].actions, permitted);
    }
  }
});
