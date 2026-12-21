import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserUse } from "../dist/src/kit/browser/browser-use.js";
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

test("caught isolated read misses keep a prior observation requirement and otherwise allow a corrected action", async (t) => {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  for (const [prior, required, safe] of [
    [false, false, true],
    [false, true, false],
    [true, false, false],
    [true, true, false]
  ]) {
    const seen = [];
    const response = await vm.execute(
      {
        code: `
     const tab=cua.browser.use('page');
     ${prior ? `await tab.getByText('First').click().catch(e=>e.errorCode);` : ""}
     const miss=await tab.getByLabel('Email').inputValue().catch(e=>e.errorCode);
     const saved=await tab.getByText('Second').click().then(s=>s.dispatchStatus,e=>e.errorCode);
     return [miss,saved];`
      },
      async (name, params) => {
        seen.push(name);
        if (name === "browser_wait")
          return {
            content: [],
            isError: true,
            details: {
              errorCode: "ambiguous_target",
              dispatchStatus: "not_sent",
              requiresObservation: required
            }
          };
        if (params.action.target.text === "First")
          return result({ dispatchStatus: "sent", requiresObservation: true });
        return result({ dispatchStatus: "sent" });
      }
    );
    assert.deepEqual(response.details.value, ["ambiguous_target", safe ? "sent" : "observation_required"]);
    assert.deepEqual(seen, [
      ...(prior ? ["browser_act"] : []),
      "browser_wait",
      ...(safe ? ["browser_act"] : [])
    ]);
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

async function isolatedFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-sdk-locator-"));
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
  return { browser, vm, fixture, calls, dispatch };
}

test(
  "isolated tab shortcuts respect explicit scopes, field labels, frame IDs and duplicate guards",
  browserTestOptions,
  async (t) => {
    const { browser, vm, fixture, calls, dispatch } = await isolatedFixture(t);
    const output = await vm.execute(
      {
        code: `const t=await cua.browser.open(${JSON.stringify(fixture.url)}+'advanced',{observation:"aria"});
    const frame=t.frame(t.observation.frames.find(f=>f.name==="editor").frameId);
    const q={role:"button",name:"Save"};
    const errors=[];
    for(const act of [
      ()=>t.click({...q,within:undefined}),
      ()=>t.click({...q,within:{role:"region",name:undefined}}),
      ()=>t.click({...q,within:{role:"region"},scope:[]}),
      ()=>t.click({...q,name:()=>"Save",nth:0}),
      ()=>t.click({...q,name:/save/i,nth:0}),
      ()=>t.click({...q,nth:undefined}),
      ()=>frame.click(t.getByRole("button",{name:"Save",nth:0})),
      ()=>t.click(q)
    ]){try{await act();errors.push("miss")}catch(e){errors.push([e.errorCode,e.dispatchStatus])}}
    const second={...q,within:{role:"region",name:"Second"}};
    await t.waitFor(second,{state:"enabled"});
    const r=await t.click(second,{observation:"aria"});
    const child=await frame.click(q,{observation:"aria"});
    await t.select({kind:"label",text:"Sort by"},"size");
    const field={role:"textbox",name:"Deferred notes"};
    await t.click({role:"button",name:"Unlock notes"});
    await t.fill(field,"Draft");
    await t.press(field,"End");
    return {errors,one:r.observation.ariaSnapshot,two:child.observation.ariaSnapshot};`
      },
      dispatch
    );
    assert.equal(output.isError, undefined, JSON.stringify(output.details));
    assert.deepEqual(output.details.value.errors, [
      ...Array(7).fill(["invalid_argument", "not_sent"]),
      ["ambiguous_target", "not_sent"]
    ]);
    assert.match(output.details.value.one, /Second saved/);
    assert.match(output.details.value.two, /Frame saved/);
    const page = browser.context.pages()[0];
    assert.equal(await page.locator("select").inputValue(), "size");
    assert.equal(await page.locator("input#deferred-edit").inputValue(), "Draft");
    assert.deepEqual(
      calls.filter((c) => c.name === "browser_act").map((c) => c.params.action.type),
      ["click", "click", "click", "select", "click", "fill", "press"]
    );
  }
);

test(
  "isolated waits share live tab, frame and scoped locator targets without guessing a duplicate",
  browserTestOptions,
  async (t) => {
    const { vm, fixture, calls, dispatch } = await isolatedFixture(t);
    const read = await vm.execute(
      {
        code: `
      const t=state.tab=await cua.browser.open(${JSON.stringify(fixture.url)}+'advanced',{observation:"aria"});
      const f=t.frame(t.observation.frames.find(x=>x.name==="editor").frameId);
      const all=t.getByRole("button",{name:"Save"});
      const first=t.getByRole("region",{name:"First"}).getByRole("button",{name:"Save"});
      const counts=[await all.count(), await first.count(),await f.getByRole("button",{name:"Save"}).count(),await t.getByText("Nonexistent").count()];
      const matched=await t.waitFor({role:"combobox"},{timeoutMs:500});
      const ready=await t.waitFor(first,{state:"enabled"});
      const child=await f.waitFor({kind:"text",text:"ready",exact:false});
      const absent=await t.getByRole("button",{name:"Commit entry"}).waitFor({count:0});
      const duplicate=await t.waitFor({role:"button",name:"Save"}).catch(e=>e.errorCode);
      return {counts,match:matched.status,enabled:ready.status,child:child.observation.ariaSnapshot,absent:absent.count,duplicate};`
      },
      dispatch
    );
    assert.equal(read.isError, undefined, JSON.stringify(read.details));
    assert.deepEqual(read.details.value.counts, [2, 1, 1, 0]);
    assert.equal(read.details.value.match, "condition_met");
    assert.equal(read.details.value.enabled, "condition_met");
    assert.match(read.details.value.child, /Frame ready/);
    assert.equal(read.details.value.absent, 0);
    assert.equal(read.details.value.duplicate, "ambiguous_target");
    assert.equal(calls.filter((c) => c.name === "browser_act").length, 0);
    assert.ok(calls.slice(1, 5).every((c) => c.params.observation === "none"));
    const again = await vm.execute(
      {
        code: `const t=state.tab;
      await t.observe({observation:"aria"});
      await t.getByRole("button",{name:"Load entry"}).click({observation:"aria"});
      const pending=t.getByRole("button",{name:"Commit entry"});
      const found=await pending.waitFor({count:1,timeoutMs:3000,observation:"aria"});
      const expired=await pending.waitFor({count:2,timeoutMs:140,allowTimeout:true});
      return [found.status,found.count,expired.status,expired.count];`
      },
      dispatch
    );
    assert.deepEqual(again.details.value, ["condition_met", 1, "timeout", 1], JSON.stringify(again.details));
    const guarded = await vm.execute(
      {
        code: `const save=state.tab.getByRole("button",{name:"Commit entry"});
      await save.waitFor({count:2,timeoutMs:140});
      await save.click();`
      },
      dispatch
    );
    assert.equal(guarded.details.errorCode, "wait_timeout");
    assert.equal(calls.filter((c) => c.name === "browser_act").length, 1);
  }
);

test(
  "isolated cheap reads and actions keep fresh frame metadata without reusing old screenshots",
  browserTestOptions,
  async (t) => {
    const { browser, vm, fixture, dispatch } = await isolatedFixture(t);
    const result = await vm.execute(
      {
        code: `
  const p=state.page=await cua.browser.open(${JSON.stringify(fixture.url + "advanced")},{observation:"both"});
  const old=p.observation.observationId;
  const text=await p.locator('body').innerText();
  const editor=p.observation.frames.find(f=>f.name==='editor');
  const summary=()=>[p.observation.pageId===p.pageId,p.observation.observationStatus,p.observation.pages.length,p.observation.frames.length,p.observation.framesTruncated,
   'image' in p.observation,'observationId' in p.observation,'ariaSnapshot' in p.observation];
  const first=summary();
  const childText=await p.frame(editor.frameId).locator('body').innerText();
  await p.getByRole('button',{name:'Remove frame'}).click({observation:'none'});
  const removed=summary();
  await p.observe({observation:'none'});
  const refreshed=summary();
  await p.getByRole('button').count();
  const counted=summary();
  const stale=await p.clickAt(50,330,{observationId:old}).then(()=>'sent',e=>e.dispatchStatus);
  return {first,childText,removed,refreshed,counted,stale};`
      },
      dispatch
    );
    assert.equal(result.isError, undefined, JSON.stringify(result.details));
    const info = (n) => [true, "omitted", 1, n, false, false, false, false];
    const details = result.details.value;
    assert.deepEqual(details.first, info(2));
    assert.match(details.childText, /Frame ready/);
    assert.deepEqual(details.removed, info(1));
    assert.deepEqual(details.refreshed, info(1));
    assert.deepEqual(details.counted, info(1));
    assert.equal(details.stale, "not_sent");
    assert.equal(await browser.context.pages()[0].locator("#pointer").innerText(), "Pointer ready");
  }
);

test("metadata alone cannot clear an earlier action that still requires observation", async (t) => {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  let actions = 0;
  const out = await vm.execute(
    {
      code: `
   const p=cua.browser.use('owned');
   await p.getByText('First').click().catch(e=>e.errorCode);
   await p.getByRole('button').count();
   const next=await p.getByText('Second').click().then(()=>true,e=>e.errorCode);
   return {state:p.observation?.observationStatus,pending:p.observation?.requiresObservation,next};`
    },
    async (name) => {
      if (name === "browser_wait")
        return result({
          status: "condition_met",
          count: 2,
          pageId: "owned",
          observationStatus: "omitted",
          observationMode: "none",
          pages: [],
          frames: [],
          requiresObservation: false
        });
      actions++;
      return result({ dispatchStatus: "sent", requiresObservation: true });
    }
  );
  assert.deepEqual(out.details.value, { state: "omitted", pending: true, next: "observation_required" });
  assert.equal(actions, 1);
});

test(
  "isolated visible text reads use semantic targets, frames and live content without form values or hidden text",
  browserTestOptions,
  async (t) => {
    const { browser, vm, fixture, calls, dispatch } = await isolatedFixture(t);
    const { pageId } = await browser.execute("browser_open", { url: fixture.url, observation: "none" });
    const page = browser.context.pages()[0];
    await page.setContent(`
   <main>
     <h1>Status <span>board</span></h1>
     <table><tr><th>Route</th><td>West</td><td>52</td></tr></table>
     <section aria-label="Now">
       <ul><li>First <b>note</b><span hidden>private-hidden</span></li><li>Second</li></ul>
       <button>Open</button>
     </section>
     <section aria-label="Next"><button>Reserve</button><p role="status">Ready</p></section>
     <section data-private><p>private-note</p></section>
     <p aria-hidden="true">private-aria</p>
     <p style="opacity:0">private-opacity</p>
     <p style="-webkit-text-security:disc">private-mask</p>
     <textarea>private-draft</textarea><input type="password" value="private-password">
     <label>Area<select><option>private-option</option></select></label>
     <div contenteditable="true">private-edit</div>
     <script>window.example="private-script"</script>
     <style>/* private-style */</style>
     <iframe name="summary" srcdoc="<h2>Child</h2><button>Verify</button>"></iframe>
   </main>`);
    const frame = (await browser.execute("browser_observe", { pageId, observation: "aria" })).frames.find(
      (f) => f.name === "summary"
    );
    const response = await vm.execute(
      {
        code: `const p=state.page=cua.browser.use(${JSON.stringify(pageId)});
   const child=p.frame(${JSON.stringify(frame.frameId)});
   const now=p.getByRole("region",{name:"Now"});
   return {
     heading:await p.getByRole("heading").innerText(),
     items:await now.getByRole("listitem").allTextContents(),
     scoped:await now.getByRole("button").allInnerTexts(),
     second:await p.getByRole("button").nth(1).innerText({timeoutMs:700}),
     empty:await p.getByRole("link").allTextContents(),
     body:await p.locator("body").innerText(),frame:await child.locator("body").innerText(),
     child:await child.getByRole("button").allTextContents()
   };`
      },
      dispatch
    );
    assert.equal(response.isError, undefined, JSON.stringify(response.details));
    const { body, frame: child, ...value } = response.details.value;
    assert.doesNotMatch(JSON.stringify(response.details.value), /private-/);
    assert.match(body, /Status board/);
    assert.match(body, /Route\tWest\t52/);
    assert.match(body, /Ready/);
    assert.doesNotMatch(body, /Verify/);
    assert.match(child, /Child/);
    assert.doesNotMatch(child, /Reserve/);
    assert.deepEqual(value, {
      heading: "Status board",
      items: ["First note", "Second"],
      scoped: ["Open"],
      second: "Reserve",
      empty: [],
      child: ["Verify"]
    });
    assert.ok(calls.every((c) => c.name === "browser_wait" && c.params.observation === "none"));
    await page.getByRole("status").evaluate((node) => {
      node.textContent = "Done";
    });
    const read = await vm.execute(
      { code: 'return await state.page.getByRole("status").innerText()' },
      dispatch
    );
    assert.equal(read.details.value, "Done");
  }
);

test(
  "isolated visible text reads report ambiguity and size limits before a following input",
  browserTestOptions,
  async (t) => {
    const { browser, vm, fixture, dispatch } = await isolatedFixture(t);
    const { pageId } = await browser.execute("browser_open", { url: fixture.url, observation: "none" });
    const page = browser.context.pages()[0];
    await page.setContent(`<p data-testid="many">One</p><p data-testid="many">Two</p>
   <p data-testid="hidden" hidden>private-label</p>
   <p data-testid="long">${"x".repeat(33000)}</p><button onclick="document.title='clicked'">Next</button>`);
    for (const [method, expected] of [
      ["getByTestId('many').innerText()", "ambiguous_target"],
      ["getByTestId('long').allTextContents()", "text_limit"],
      ["getByTestId('hidden').innerText()", "text_unreadable"],
      ["getByText('Missing').innerText({timeoutMs:150})", "wait_timeout"],
      ["locator('.arbitrary').innerText()", "invalid_argument"],
      ["getByRole('button').innerText({nth:2})", "invalid_argument"],
      ["locator('body').click()", "invalid_argument"]
    ]) {
      const r = await vm.execute(
        {
          code: `const p=cua.browser.use(${JSON.stringify(pageId)});
     await p.${method}; await p.getByRole('button').click();`
        },
        dispatch
      );
      assert.equal(r.details.errorCode, expected, method);
      assert.equal(r.details.dispatchStatus, "not_sent");
      assert.doesNotMatch(JSON.stringify(r), /private-label/);
    }
    assert.notEqual(await page.title(), "clicked");
  }
);

test(
  "isolated field privacy follows control labels instead of draft text or unrelated options",
  browserTestOptions,
  async (t) => {
    const { browser, fixture } = await isolatedFixture(t);
    const { pageId } = await browser.execute("browser_open", { url: fixture.url, observation: "none" });
    const page = browser.context.pages()[0];
    await page.setContent(`
   <label>Notes<textarea data-testid="notes">Discuss password reset on Friday</textarea></label>
   <label>Help topic<select data-testid="topic"><option value="start">Getting started</option><option>Password reset</option></select></label>
   <input aria-label="Secretary" data-testid="person" value="Taylor">
   <input name="acc-city" data-testid="city" value="Lyon">
   <label>Authorization code<input data-testid="auth" value="masked-marker"></label>
   <span id="caption">API <b>secret</b></span><input aria-labelledby="caption" data-testid="secret" value="masked-marker">
   <input name="cardToken" data-testid="card" value="masked-marker">`);
    const read = (text) =>
      browser.execute("browser_wait", {
        pageId,
        observation: "none",
        condition: { type: "field", target: { kind: "testId", text }, read: "value" }
      });
    for (const [name, want] of [
      ["notes", "Discuss password reset on Friday"],
      ["topic", "start"],
      ["person", "Taylor"],
      ["city", "Lyon"]
    ])
      assert.equal((await read(name)).fieldValue, want);
    for (const id of ["auth", "secret", "card"])
      await assert.rejects(read(id), (e) => e.errorCode === "field_unreadable");
    const { ariaSnapshot } = await browser.execute("browser_observe", { pageId, observation: "aria" });
    assert.doesNotMatch(ariaSnapshot, /masked-marker/);
    assert.match(ariaSnapshot, /Discuss password reset on Friday/);
  }
);

test(
  "isolated field snapshots keep ordinary values without including private fields",
  browserTestOptions,
  async (t) => {
    const { browser, vm, fixture, dispatch } = await isolatedFixture(t);
    const { pageId } = await browser.execute("browser_open", { url: fixture.url, observation: "none" });
    const page = browser.context.pages()[0];
    await page.setContent(`
    <label>Order <input value="123"></label>
    <textarea aria-label="Note" placeholder="details">Checked
      in: room 5</textarea>
    <input type="password" aria-label="Password" value="masked-password">
    <input type="password" aria-label="Personal: key" placeholder="your key" value="masked-key">
    <input type="password" aria-label="Other" role="button" value="masked-custom">
    <label>验证码 <input value="masked-otp"></label>
    <div data-private><textarea>masked-notes</textarea></div>
    <input style="opacity:0" value="masked-invisible">
    <input aria-label="Receipt" value="safe text">
    <input aria-label="Key" type="password" value="safe text">
    <input aria-label="First" value="shared" placeholder="Displayed">
    <input aria-label="Second" type="password" value="shared" placeholder="Private">
    <input type="checkbox" aria-label="Toggle">
    <input aria-label="Third" type="password" value="on">
    <p>Keep [box=8,9,10,11]</p>
    <iframe name="private" style="display:none" srcdoc="<input value=masked-frame aria-label=Address>"></iframe>
    <p>Order received</p>`);
    const observation = await browser.execute("browser_observe", { pageId, observation: "aria" });
    assert.doesNotMatch(observation.ariaSnapshot, /masked-/);
    assert.match(observation.ariaSnapshot, /textbox "Password"/);
    assert.match(observation.ariaSnapshot, /Order received/);
    assert.match(observation.ariaSnapshot, /123/);
    assert.match(observation.ariaSnapshot, /Checked in: room 5/);
    assert.match(observation.ariaSnapshot, /textbox "Receipt": safe text/);
    assert.equal(observation.ariaSnapshot.split("safe text").length, 2);
    assert.match(observation.ariaSnapshot, /textbox "First":\s+- \/placeholder: Displayed\s+- text: shared/);
    assert.equal(observation.ariaSnapshot.split("shared").length, 2);
    assert.doesNotMatch(observation.ariaSnapshot, /textbox "Third": "on"/);
    assert.match(observation.ariaSnapshot, /Keep \[box=8,9,10,11\]/);
    assert.equal(observation.ariaSnapshot.split("[box=").length, 2);
    const frameId = observation.frames.find((x) => x.name === "private").frameId;
    const child = await browser.execute("browser_observe", { pageId, frameId, observation: "aria" });
    assert.doesNotMatch(child.ariaSnapshot, /masked-/);
    const result = await vm.execute(
      {
        code: `const t=cua.browser.use(${JSON.stringify(pageId)});
    return await t.frame(${JSON.stringify(frameId)}).getByLabel('Address').inputValue({timeoutMs:200});`
      },
      dispatch
    );
    assert.equal(result.details.errorCode, "field_unreadable");
    assert.doesNotMatch(JSON.stringify(result), /masked-/);
  }
);

test(
  "isolated field reads sample the live matching control without sending another input",
  browserTestOptions,
  async (t) => {
    const { browser, vm, fixture, calls, dispatch } = await isolatedFixture(t);
    const opened = await browser.execute("browser_open", { url: fixture.url, observation: "aria" });
    const page = browser.context.pages()[0];
    await page.setContent(`
    <section aria-label="North"><input aria-label="Code" value="North"></section>
    <section aria-label="South"><input aria-label="Code" oninput="this.value=this.value.toUpperCase()"></section>
    <label>Kind<select><option value="">Choose</option><option value="s">Standard</option></select></label>
    <textarea aria-label="Note">two lines</textarea>
    <input type="checkbox" aria-label="Keep">
    <button role="switch" aria-checked="true">Alert</button>
    <input type="radio" aria-label="Daily" checked>
    <iframe name="child" srcdoc="<input aria-label=Code value=Child>"></iframe>
    <script>window.changes=0;document.addEventListener('input',()=>changes++);</script>`);
    const output = await vm.execute(
      {
        code: `
    const t=state.tab=cua.browser.use(${JSON.stringify(opened.pageId)});
    const frame=t.frame((await t.observe({observation:'aria'})).frames.find(x=>x.name==='child').frameId);
    const code=t.getByRole('region',{name:'South'}).getByLabel('Code');
    const kind=t.getByRole('combobox');
    const before=[await code.inputValue(),await kind.inputValue(),await t.getByLabel('Keep').isChecked()];
    await code.fill('ab42',{observation:'none'});
    await kind.select('s',{observation:'none'});
    const scoped=await code.inputValue({timeoutMs:800});
    return [before,scoped,await t.getByLabel('Code').nth(0).inputValue(),await kind.inputValue(),
      await t.getByLabel('Note').inputValue(),await t.getByRole('switch').isChecked(),
      await t.getByRole('radio').isChecked(),await frame.getByLabel('Code').inputValue()];`
      },
      dispatch
    );
    assert.equal(output.isError, undefined, JSON.stringify(output.details));
    assert.deepEqual(output.details.value, [
      ["", "", false],
      "AB42",
      "North",
      "s",
      "two lines",
      true,
      true,
      "Child"
    ]);
    assert.equal(await page.evaluate(() => window.changes), 2);
    assert.deepEqual(
      calls.filter((x) => x.name === "browser_act").map((x) => x.params.action.type),
      ["fill", "select"]
    );
    assert.ok(calls.filter((x) => x.name === "browser_wait").every((x) => x.params.observation === "none"));
    await page.getByLabel("Code").last().fill("de57");
    const reread = await vm.execute(
      { code: `return await state.tab.getByLabel('Code').nth(1).inputValue()` },
      dispatch
    );
    assert.equal(reread.details.value, "DE57");
  }
);

test(
  "isolated field reads reject ambiguous, private, hidden or inappropriate targets before a subsequent click",
  browserTestOptions,
  async (t) => {
    const { browser, vm, fixture, dispatch } = await isolatedFixture(t);
    const opened = await browser.execute("browser_open", { url: fixture.url, observation: "none" });
    const page = browser.context.pages()[0];
    await page.setContent(`
    <input aria-label="Repeat" value="one"><input aria-label="Repeat" value="two">
    <input data-testid="password" value="masked-marker" type="password">
    <input data-testid="otp" autocomplete="one-time-code" value="masked-marker">
    <label>Card number <input data-testid="card" value="masked-marker"></label>
    <input data-testid="private" style="-webkit-text-security:disc" value="masked-marker">
    <div data-private><textarea data-testid="notes">masked-marker</textarea></div>
    <input type="hidden" data-testid="hidden" value="masked-marker">
    <input data-testid="invisible" style="opacity:0" value="masked-marker">
    <input data-testid="huge" value="${"a".repeat(16385)}">
    <button role="checkbox" aria-checked="mixed">Mixed</button>
    <button onclick="document.title='unexpected'">Continue</button>`);
    await page.evaluate(() => {
      document.title = "ready";
    });
    const start = `const t=cua.browser.use(${JSON.stringify(opened.pageId)});`;
    const reads = [
      ["t.getByLabel('Repeat').inputValue()", "ambiguous_target"],
      ...["password", "otp", "card", "private", "notes", "hidden", "invisible", "huge"].map((id) => [
        `t.getByTestId('${id}').inputValue({timeoutMs:150})`,
        "field_unreadable"
      ]),
      ["t.getByRole('checkbox').isChecked()", "field_unreadable"],
      ["t.getByRole('button').inputValue()", "field_unreadable"],
      ["t.getByLabel('Repeat').nth(0).isChecked()", "field_unreadable"],
      ["t.getByLabel('Absent').inputValue({timeoutMs:100})", "wait_timeout"],
      ["t.getByLabel('Repeat').inputValue({nth:0})", "invalid_argument"]
    ];
    for (const [read, error] of reads) {
      const out = await vm.execute(
        { code: start + `await ${read};await t.getByRole("button").click()` },
        dispatch
      );
      assert.equal(out.details.errorCode, error, read);
      assert.equal(out.details.dispatchStatus, "not_sent", read);
      assert.doesNotMatch(JSON.stringify(out), /masked-marker/);
    }
    assert.equal(await page.title(), "ready");
  }
);

test("isolated waits retain the requested count and reject incompatible bindings before action", async (t) => {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  const sent = [];
  const output = await vm.execute(
    {
      code: `const t=cua.browser.use("one");
    const b=t.getByRole("button",{name:"Save"});
    const other=cua.browser.use("two");
    const f=t.frame("frameB");
    const errors=[];
    for (const action of [
      ()=>other.waitFor(b),
      ()=>f.waitFor(b),
      ()=>t.waitFor({role:"button",name:undefined}),
      ()=>b.waitFor({count:undefined}),
      ()=>b.waitFor({count:()=>2}),
      ()=>b.waitFor({count:-1}),
      ()=>t.waitFor({role:"button",count:1},{count:2}),
      ()=>b.waitFor({count:0,state:"visible"}),
      ()=>b.waitFor({cout:2})
    ]){try{await action(); errors.push("missed")}catch(e){errors.push([e.errorCode,e.dispatchStatus])}}
    const w=await b.waitFor({count:2,timeoutMs:150});
    return {errors,count:w.count};`
    },
    async (name, params) => {
      sent.push([name, params]);
      return result({ status: "condition_met", count: 2 });
    }
  );
  assert.deepEqual(output.details.value.errors, Array(9).fill(["invalid_argument", "not_sent"]));
  assert.equal(output.details.value.count, 2);
  assert.deepEqual(sent, [
    [
      "browser_wait",
      {
        pageId: "one",
        condition: { type: "count", target: { kind: "role", role: "button", name: "Save" }, value: 2 },
        timeoutMs: 150
      }
    ]
  ]);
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
