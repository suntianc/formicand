import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserUse } from "../dist/src/gui/browser-use.js";
import { browserFixture, browserTestOptions } from "./browser-fixture.mjs";
import { CuaScriptController } from "../dist/src/tools/cua-script.js";

const result = (details) => ({ content: [{ type: "text", text: JSON.stringify(details) }], details });
for (const surface of ["browser", "computer"])
  test(`${surface} SDK wait timeout rejects before the subsequent input; tolerance is explicit`, async (t) => {
    const vm = new CuaScriptController();
    t.after(() => vm.dispose());
    const calls = [];
    const dispatch = async (name) => {
      calls.push(name);
      return result({
        status: "timeout",
        ...(surface === "computer" ? { timeoutReason: "accessibility_truncated" } : {}),
        observation: { observationId: "fresh", pageId: "owned" }
      });
    };
    const binding = surface === "browser" ? "cua.browser.use('owned')" : "cua.computer.use('owned')";
    const condition =
      surface === "browser"
        ? "{type:'url',url:'https://fixture.invalid'}"
        : "{type:'accessibility_text',text:'Ready',state:'present'}";
    const output = await vm.execute(
      {
        code: `state.target=${binding}; await state.target.wait(${condition}); await state.target.act({type:'activate'});`
      },
      dispatch
    );
    assert.equal(output.isError, true);
    assert.equal(output.details.errorCode, "wait_timeout");
    if (surface === "computer") assert.equal(output.details.timeoutReason, "accessibility_truncated");
    assert.deepEqual(calls, [`${surface}_wait`]);
    const tolerant = await vm.execute(
      { code: `const target=${binding}; return await target.wait(${condition},{allowTimeout:true});` },
      dispatch
    );
    assert.equal(tolerant.isError, undefined);
    assert.equal(tolerant.details.value.status, "timeout");
  });

test("SDK stops on sent input with missing observation, preserves sent evidence and never resends", async (t) => {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  const calls = [];
  const output = await vm.execute(
    {
      code: "state.tab=cua.browser.use('owned'); await state.tab.getByLabel('Title').fill('draft'); await state.tab.getByText('Submit').click();"
    },
    async (name) => {
      calls.push(name);
      return result({
        dispatchStatus: "sent",
        requiresObservation: true,
        observationError: "capture_failed"
      });
    }
  );
  assert.equal(output.isError, true);
  assert.equal(output.details.errorCode, "observation_required");
  assert.equal(output.details.dispatchStatus, "sent");
  assert.deepEqual(calls, ["browser_act"]);
});

test("invalid SDK role options cannot silently lose the requested name", async (t) => {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  const calls = [];
  const out = await vm.execute(
    {
      code: `const p=cua.browser.use("owned");
      const errors=[];
      for(const options of [{name:undefined},{naem:"Save"}]) {
        try {await p.getByRole("button",options).click()} catch(e){errors.push(e.errorCode)}
      }
      return errors;`
    },
    async (name) => {
      calls.push(name);
      return result({});
    }
  );
  assert.deepEqual(out.details.value, ["invalid_argument", "invalid_argument"]);
  assert.deepEqual(calls, []);
});

test("isolated actions retain all targeting constraints and reject unsupported input before dispatch", async (t) => {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  const sent = [];
  const out = await vm.execute(
    {
      code: `const t=cua.browser.use("owned"),f=t.frame("child");
      const b=f.getByRole("button",{name:"Save"}), c=t.getByLabel("Checked");
      const errors=[];
      for(const act of [
        ()=>b.click({trial:true}),
        ()=>b.click({button:undefined}),
        ()=>b.click({modifiers:["Control"]}),
        ()=>c.click({desiredChecked:undefined}),
        ()=>c.click({checked:true}),
        ()=>b.nth(undefined).click(),
        ()=>t.locator({kind:"role",role:"region",frameId:undefined}).getByText("Save").click(),
        ()=>t.locator({kind:"role",role:"region",frameId:""}).getByText("Save").click(),
        ()=>t.clickAt(2,3,{observationId:undefined}),
        ()=>f.getByRole("button",{name:"Save",within:{role:"region",name:"West"}}).click(),
        ()=>t.act({type:"click",target:{kind:"role",role:"button",name:undefined}}),
        ()=>t.act({type:"click",target:{kind:"role",role:"button",frameId:undefined}}),
        ()=>t.act({type:"click",target:b.target,button:"right"},{button:"left"}),
        ()=>f.locator({...b.target,frameId:"other"}).click()
      ]){
        try {await act();errors.push("sent")} catch(e){errors.push([e.errorCode,e.dispatchStatus])}
      }
      await f.getByRole("button",{name:"Save",exact:true,nth:1}).click({button:"right",timeoutMs:500});
      await b.click({double:true});
      return errors;`
    },
    async (name, params) => {
      sent.push([name, params]);
      return result({ dispatchStatus: "sent" });
    }
  );
  assert.deepEqual(out.details.value, Array(14).fill(["invalid_argument", "not_sent"]), out.details.error);
  const target = { kind: "role", role: "button", name: "Save", frameId: "child" };
  assert.deepEqual(sent, [
    [
      "browser_act",
      {
        pageId: "owned",
        frameId: "child",
        timeoutMs: 500,
        action: { type: "click", target: { ...target, nth: 1 }, button: "right" }
      }
    ],
    ["browser_act", { pageId: "owned", frameId: "child", action: { type: "click", target, double: true } }]
  ]);
});

test("caught isolated misses allow a corrected semantic action only with explicit no-input evidence", async (t) => {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  for (const [dispatchStatus, requiresObservation, safe] of [
    ["not_sent", false, true],
    ["not_sent", true, false],
    ["not_sent", undefined, false],
    ["sent", false, false],
    ["unknown", false, false]
  ]) {
    const trace = [];
    const out = await vm.execute(
      {
        code: `const t=cua.browser.use("owned");
      const first=await t.getByText("First").click().catch(e=>e.dispatchStatus);
      const next=await t.getByText("Second").click().then(r=>r.dispatchStatus,e=>e.errorCode);
      return [first,next];`
      },
      async (_, params) => {
        trace.push(params.action.target.text);
        if (trace.length === 1)
          return {
            content: [],
            isError: true,
            details: { errorCode: "target_not_found", dispatchStatus, requiresObservation }
          };
        return result({ dispatchStatus: "sent" });
      }
    );
    assert.deepEqual(
      out.details.value,
      [dispatchStatus, safe ? "sent" : "observation_required"],
      out.details.error
    );
    assert.deepEqual(trace, safe ? ["First", "Second"] : ["First"]);
  }
});

test("a missing SDK frame ID never falls back to a control on the main page", async (t) => {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  const calls = [];
  for (const id of ["undefined", "''"]) {
    const output = await vm.execute(
      { code: `await cua.browser.use("owned").frame(${id}).getByRole("button",{name:"Save"}).click()` },
      async (name) => {
        calls.push(name);
        return result({});
      }
    );
    assert.equal(output.details.errorCode, "invalid_argument");
    assert.equal(output.details.dispatchStatus, "not_sent");
  }
  assert.deepEqual(calls, []);
});

test(
  "isolated locators honor explicit partial text without silently choosing a duplicate",
  browserTestOptions,
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-sdk-partial-"));
    const fixture = await browserFixture();
    const browser = new BrowserUse({ taskDirectory: root });
    const vm = new CuaScriptController();
    t.after(async () => {
      await vm.dispose();
      await browser.dispose();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    });
    const opened = await browser.execute("browser_open", { url: fixture.url, observation: "aria" });
    const page = browser.context.pages()[0];
    await page.setContent(`
      <p>Current count 24</p>
      <button onclick="record('exact')">Export</button>
      <section aria-label="Primary account">
        <label>Color scheme<select><option>Dark</option><option>Light</option></select></label>
        <button onclick="record('scoped')">Export CSV</button>
      </section>
      <script>window.hits=[];function record(key){window.hits.push(key)}</script>`);
    const dispatch = async (name, params, signal) => result(await browser.execute(name, params, signal));
    const prefix = `const t=cua.browser.use(${JSON.stringify(opened.pageId)});`;
    const out = await vm.execute(
      {
        code:
          prefix +
          `
      const status=await t.getByText("current count",{exact:false}).waitFor({timeoutMs:300,observation:"none"});
      const errors=[];
      for(const action of [
        ()=>t.getByText("Export",{exact:false}).click(),
        ()=>t.getByRole("button",{name:"export",exact:false}).click(),
        ()=>t.getByLabel("Color",{exact:undefined}).click(),
        ()=>t.getByText("Export",{exat:false}).click(),
        ()=>t.getByTestId("Export",{exact:false}).click(),
      ]){try{await action()}catch(e){errors.push([e.errorCode,e.dispatchStatus])}}
      await t.getByText("Export").click({observation:"none"});
      const section=t.getByRole("region",{name:"primary",exact:false});
      await section.getByLabel("scheme",{exact:false}).select("Light",{observation:"none"});
      await section.getByRole("button",{name:"CSV",exact:false}).click({observation:"aria"});
      return {match:status.status,errors};`
      },
      dispatch
    );
    assert.equal(out.isError, undefined, JSON.stringify(out.details));
    assert.equal(out.details.value.match, "condition_met");
    assert.deepEqual(out.details.value.errors, [
      ["ambiguous_target", "not_sent"],
      ["ambiguous_target", "not_sent"],
      ["invalid_argument", "not_sent"],
      ["invalid_argument", "not_sent"],
      ["invalid_argument", "not_sent"]
    ]);
    assert.deepEqual(await page.evaluate(() => window.hits), ["exact", "scoped"]);
    assert.equal(await page.locator("select").inputValue(), "Light");
    await assert.rejects(
      browser.execute("browser_act", {
        pageId: opened.pageId,
        action: { type: "click", target: { kind: "text", text: "  ", exact: false, nth: 0 } }
      }),
      (e) => e.errorCode === "invalid_argument" && e.dispatchStatus === "not_sent"
    );
  }
);

test(
  "real Chromium SDK composes scoped/nth/frame locators, cheap actions and fresh coordinate input",
  browserTestOptions,
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-sdk-browser-"));
    const fixture = await browserFixture();
    const browser = new BrowserUse({ taskDirectory: root });
    const vm = new CuaScriptController();
    t.after(async () => {
      await vm.dispose();
      await browser.dispose();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    });
    const calls = [];
    const dispatch = async (name, params, signal) => {
      calls.push({ name, params });
      return result(await browser.execute(name, params, signal));
    };
    const output = await vm.execute(
      {
        code: `
    state.tab=await cua.browser.open(${JSON.stringify(fixture.url)}+'advanced',{observation:'aria'});
    const kept=await state.tab.getByRole("checkbox",{name:"Show sizes"}).click({desiredChecked:true,observation:"aria"});
    if (kept.dispatchStatus!=="not_sent"||!kept.checked||!kept.observation.ariaSnapshot.includes("Window clicks 0"))
      throw Error("A matching checkbox must stay checked without a click");
    const dup=await state.tab.getByRole("button").click().catch(e=>e.errorCode);
    const menu=state.tab.getByRole("region",{name:"Settings"}).getByRole("combobox");
    const sort=await menu.select("size",{observation:"aria"});
    await state.tab.getByRole('region',{name:'Second'}).getByRole('button',{name:'Save'}).click({observation:'none'});
    await state.tab.getByRole('button',{name:'Save'}).nth(0).click({observation:'none'});
    const observed=await state.tab.observe({observation:'aria'});
    const frame=observed.frames.find(f=>f.name==='editor');
    const inFrame=await state.tab.frame(frame.frameId).getByRole('button',{name:'Save'}).click({observation:'aria'});
    await state.tab.observe({observation:'screenshot'});
    const clicked=await state.tab.clickAt(50,330,{observation:'aria'});
    return {dup,sort:sort.observation.ariaSnapshot,frame:inFrame.observation.ariaSnapshot, canvas:clicked.observation.ariaSnapshot};
  `
      },
      dispatch
    );
    assert.equal(output.isError, undefined, JSON.stringify(output.details));
    assert.equal(output.details.value.dup, "ambiguous_target");
    assert.match(output.details.value.sort, /Sorting size/);
    assert.match(output.details.value.frame, /Frame saved/);
    assert.match(output.details.value.canvas, /Canvas clicked/);
    assert.equal(calls.filter((c) => c.params.observation === "none").length, 2);
    assert.ok(calls.at(-1).params.observationId);
  }
);

test(
  "VM reset and a fresh Tab cannot bypass the real browser feedback gate",
  browserTestOptions,
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-sdk-browser-gate-"));
    const fixture = await browserFixture();
    const browser = new BrowserUse({ taskDirectory: root });
    const vm = new CuaScriptController();
    t.after(async () => {
      await vm.dispose();
      await browser.dispose();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    });
    const dispatch = async (name, params, signal) => result(await browser.execute(name, params, signal));
    const { pageId } = await browser.execute("browser_open", { url: fixture.url });
    const missing = await vm.execute(
      {
        code: `state.tab=cua.browser.use(${JSON.stringify(pageId)}); await state.tab.getByRole('button',{name:'Remove body'}).click({timeoutMs:5000});`
      },
      dispatch
    );
    assert.equal(missing.isError, true);
    assert.equal(missing.details.errorCode, "observation_required");
    assert.equal(missing.details.dispatchStatus, "sent");
    assert.equal(missing.details.vmReset, true);
    const blocked = await vm.execute(
      {
        code: `state.tab=cua.browser.use(${JSON.stringify(pageId)}); await state.tab.goto(${JSON.stringify(fixture.url)},{observation:'none'});`
      },
      dispatch
    );
    assert.equal(blocked.details.errorCode, "observation_required");
    assert.equal(blocked.details.dispatchStatus, "not_sent");
    assert.equal(blocked.details.requiresObservation, true);
    assert.match(blocked.details.nextStep, /observe/i);
    const recovered = await vm.execute(
      {
        code: `state.tab=cua.browser.use(${JSON.stringify(pageId)}); await state.tab.observe({observation:'screenshot'}); return await state.tab.goto(${JSON.stringify(fixture.url)},{observation:'aria'});`
      },
      dispatch
    );
    assert.equal(recovered.isError, undefined, JSON.stringify(recovered.details));
    assert.match(recovered.details.value.observation.ariaSnapshot, /Browser fixture|Save/);
  }
);

test(
  "a lost page ID cannot turn a single tab close into closing every isolated page",
  browserTestOptions,
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-sdk-close-"));
    const fixture = await browserFixture();
    const browser = new BrowserUse({ taskDirectory: root });
    const vm = new CuaScriptController();
    t.after(async () => {
      await vm.dispose();
      await browser.dispose();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    });
    const dispatch = async (name, params, signal) => result(await browser.execute(name, params, signal));
    const open = await vm.execute(
      {
        code: `const a=await cua.browser.open(${JSON.stringify(fixture.url)},{observation:"aria"});
    await a.getByLabel("Name").fill("keep my draft",{observation:"aria"});
    const b=await cua.browser.open(${JSON.stringify(fixture.url + "popup")},{observation:"aria"});
    return [a.pageId,b.pageId]`
      },
      dispatch
    );
    const [a, b] = open.details.value;
    assert.ok(a && b && a !== b);
    for (const code of [
      `const tab={pageId:${JSON.stringify(b)}};return await cua.browser.use(tab.id).close()`,
      `const tab=cua.browser.use(${JSON.stringify(b)});delete tab.pageId;return await tab.close()`
    ]) {
      const failure = await vm.execute({ code }, dispatch);
      assert.equal(failure.details.errorCode, "invalid_argument");
      assert.match(failure.details.error, /pageId/);
      assert.equal(failure.details.dispatchStatus, "not_sent");
      assert.equal(failure.details.calls.length, 0);
    }
    const closed = await vm.execute(
      { code: `return await cua.browser.use(${JSON.stringify(b)}).close()` },
      dispatch
    );
    assert.equal(closed.details.value.closed, b);
    const draft = await browser.execute("browser_observe", { pageId: a, observation: "aria" });
    assert.match(draft.ariaSnapshot, /keep my draft/);
    assert.equal((await browser.execute("browser_close", {})).closed, "all");
  }
);

test("invalid window and isolated browser handles are repairable before contacting the host", async (t) => {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  const trace = [];
  const output = await vm.execute(
    {
      code: `const errors=[];
    for(const api of [cua.computer,cua.browser]){
      for(const bad of [null,undefined,"  ",41,{}]){
        try{api.use(bad)}catch(e){errors.push([e.errorCode,e.message])}
      }
    }
    const {session}=await cua.computer.status();
    const win=cua.computer.use(session.sessionId);
    return [errors,(await win.observe()).observationId];`
    },
    async (name, params) => {
      trace.push([name, params.sessionId]);
      return result(
        name === "computer_status" ? { session: { sessionId: "current" } } : { observationId: "view" }
      );
    }
  );
  assert.deepEqual(trace, [
    ["computer_status", undefined],
    ["computer_observe", "current"]
  ]);
  const [errors, view] = output.details.value;
  assert.equal(view, "view");
  assert.equal(errors.length, 10);
  for (const [i, [code, message]] of errors.entries()) {
    assert.equal(code, "invalid_argument");
    assert.match(message, i < 5 ? /sessionId/ : /pageId/);
  }
});
