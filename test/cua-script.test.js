import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CuaScriptController, CUA_SCRIPT_LIMITS } from "../dist/src/tools/cua-script.js";
import { ComputerUse } from "../dist/src/kit/computer/computer-use.js";
import { handoffFeedback } from "../dist/src/kit/browser/browser-observation.js";

const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const imageRef = "img_11111111-1111-4111-8111-111111111111";
const result = (details, images = []) => ({
  content: [{ type: "text", text: JSON.stringify(details) }, ...images],
  details
});
const unavailable = async () => {
  throw new Error("unexpected host call");
};
function controller(t) {
  const value = new CuaScriptController();
  t.after(() => value.dispose());
  return value;
}

test("a silent Chrome lookup can return selected state without listing tabs again", async (t) => {
  const vm = controller(t);
  let reads = 0;
  const first = await vm.execute(
    { code: "const r=await cua.chrome.list(); state.pages=r.pages; r.pages.map(p=>p.title);" },
    async (_, params) => {
      assert.equal(params.operation, "list");
      reads++;
      return result({ pages: [{ title: "Example", url: "https://private.invalid/" }] });
    }
  );
  assert.equal(first.details.vmReset, false);
  assert.equal(first.details.value, null);
  assert.match(first.details.nextStep, /return/);
  assert.match(first.details.nextStep, /state/);
  assert.doesNotMatch(JSON.stringify(first.content), /private\.invalid|Example/);
  const selected = await vm.execute({ code: "return state.pages.map(p=>p.title);" }, unavailable);
  assert.deepEqual(selected.details.value, ["Example"]);
  assert.equal(reads, 1);
  assert.ok(!("nextStep" in selected.details));
});

test("no return hint for intentional null, logged output, images or dispatched actions", async (t) => {
  const vm = controller(t);
  for (const code of [
    "return null;",
    "console.log(42);",
    `await cua.emitImage("${imageRef}");`,
    'await cua.chrome.use("work").click("button-id");'
  ]) {
    const out = await vm.execute({ code }, async (name) =>
      name === "read_image"
        ? result({}, [{ type: "image", data: image, mimeType: "image/png" }])
        : result({ dispatchStatus: "sent" })
    );
    assert.equal(out.details.vmReset, false, out.details.error);
    assert.equal(out.details.value, null);
    assert.ok(!("nextStep" in out.details), code);
  }
});

test("an unsupported method reveals the SDK surface without hiding the last action or retrying it", async (t) => {
  const vm = controller(t);
  const calls = [];
  const failed = await vm.execute(
    {
      code: `const t=cua.browser.use("page");
      await t.getByRole("button",{name:"Save"}).click();
      return await t.getByText("Done").unknown();`
    },
    async (name) => {
      calls.push(name);
      return result({ dispatchStatus: "sent" });
    }
  );
  assert.deepEqual(calls, ["browser_act"]);
  assert.equal(failed.details.errorCode, "script_error");
  assert.equal(failed.details.vmReset, true);
  assert.equal(failed.details.dispatchStatus, "sent");
  assert.equal(failed.details.requiresObservation, true);
  assert.match(failed.details.nextStep, /Do not replay/);
  const feedback = JSON.parse(failed.content[0].text);
  assert.match(feedback.apiHint, /ariaSnapshot/);
  assert.match(feedback.apiHint, /waitFor/);
  assert.match(feedback.apiHint, /pages/);
  const syntax = await vm.execute({ code: "return !;" }, unavailable);
  assert.equal(syntax.details.apiHint, undefined);
  const ok = await vm.execute({ code: "return 42;" }, unavailable);
  assert.equal(ok.details.apiHint, undefined);
});

test("QuickJS counts UTF-8 receipt bytes without dispatch and never splits a character", async (t) => {
  const vm = controller(t);
  const sample = "A\u007f\u0080\u07ff\u0800差异😀\ud800!\udc00\u{10ffff}";
  const native = new TextEncoder();
  const bytes = native.encode(sample);
  const expected = Array.from({ length: bytes.length + 1 }, (_, length) => {
    const output = new Uint8Array(length).fill(255);
    return [native.encodeInto(sample, output), [...output]];
  });
  const encoded = await vm.execute(
    {
      code: `const text = ${JSON.stringify(sample)};
        const encoder = new TextEncoder();
        const bytes = encoder.encode(text);
        return {
          encoding:encoder.encoding, empty:encoder.encode().length, bytes:[...bytes],
          prefixes:Array.from({length:bytes.length+1},(_,size)=>{
            const output=new Uint8Array(size).fill(255);
            return [encoder.encodeInto(text,output),[...output]];
          })
        };`
    },
    unavailable
  );
  assert.equal(encoded.details.vmReset, false, encoded.details.error);
  assert.deepEqual(encoded.details.calls, []);
  assert.deepEqual(encoded.details.value, {
    encoding: "utf-8",
    empty: 0,
    bytes: [...bytes],
    prefixes: expected
  });
});

test("QuickJS state persists explicit variables and real SDK objects; local declarations do not", async (t) => {
  const vm = controller(t),
    calls = [];
  const dispatch = async (name, params) => {
    calls.push({ name, params });
    if (name === "browser_open") return result({ pageId: "page-1", imageRef });
    if (name === "browser_act")
      return result({
        dispatchStatus: "sent",
        observation: { pageId: "page-1", url: "https://fixture.invalid/next" }
      });
    return result({ status: "condition_met", observation: { pageId: "page-1" } });
  };
  const first = await vm.execute(
    {
      code: "let local=4; state.n=local; state.tab=await cua.browser.open('https://fixture.invalid'); console.log('opened',state.tab.pageId); return state.tab.pageId;"
    },
    dispatch
  );
  assert.equal(first.isError, undefined);
  assert.equal(first.details.value, "page-1");
  assert.deepEqual(first.details.logs, ['["opened","page-1"]']);
  const second = await vm.execute(
    {
      code: "state.n++; await state.tab.getByRole('button',{name:'Export'}).click({expectDownload:true}); await state.tab.goto('https://fixture.invalid/next'); return {n:state.n,local:typeof local,pageId:state.tab.pageId};"
    },
    dispatch
  );
  assert.deepEqual(second.details.value, { n: 5, local: "undefined", pageId: "page-1" });
  assert.deepEqual(calls[1].params, {
    pageId: "page-1",
    action: { type: "click", target: { kind: "role", role: "button", name: "Export" }, expectDownload: true }
  });
  assert.deepEqual(calls[2].params.action, { type: "navigate", url: "https://fixture.invalid/next" });
  await vm.reset();
  assert.equal(
    (await vm.execute({ code: "return typeof state.tab;" }, unavailable)).details.value,
    "undefined"
  );
});

test("Window SDK executes continuous actions with successive real ComputerUse credentials", async (t) => {
  const vm = controller(t),
    effects = [],
    credentials = [];
  const target = {
    pid: 1,
    windowId: 2,
    application: "Fixture",
    title: "Local",
    bundleId: "org.formicand.fixture"
  };
  const computer = new ComputerUse({
    status: async () => ({ available: true, screenRecording: true, accessibility: true, windows: [target] }),
    observe: async (_target, _signal, _limit, start) => ({
      width: 1,
      height: 1,
      image,
      frame: { x: 0, y: 0, width: 1, height: 1 },
      accessibilityText: "Ready",
      accessibility: {
        elements: [],
        available: true,
        truncated: !start,
        ...(!start ? { next: { path: [1], identities: ["root", "next"] } } : {})
      }
    }),
    act: async (_target, action) => effects.push(action)
  });
  computer.connect(true);
  const dispatch = async (name, params, signal) => {
    if (name === "computer_select")
      return result({
        session: await computer.select("script", params.pid, params.windowId, params.mode, signal)
      });
    if (name === "computer_observe") {
      assert.equal(params.maxElements, 800);
      return result(
        await computer.observe("script", params.sessionId, signal, params.maxElements, params.cursor)
      );
    }
    if (name === "computer_wait")
      return result(
        await computer.wait("script", params.sessionId, params.condition, params.timeoutMs, signal)
      );
    if (name === "computer_act") {
      credentials.push(params.observationId);
      return result(
        await computer.act("script", params.sessionId, params.observationId, params.action, signal, true)
      );
    }
    throw new Error(name);
  };
  const first = await vm.execute(
    {
      code: "state.win=await cua.computer.select({pid:1,windowId:2,mode:'control'}); const page=await state.win.observe({maxElements:800}); if (!page.nextCursor) throw Error('missing cursor'); await state.win.observe({maxElements:800,cursor:page.nextCursor}); await state.win.act({type:'activate'}); await state.win.act({type:'type',text:'fixture input'}); return state.win.observation.observationId;"
    },
    dispatch
  );
  assert.equal(first.isError, undefined, JSON.stringify(first.details));
  const second = await vm.execute(
    {
      code: "await state.win.wait({type:'accessibility_text',text:'Ready',state:'present'},{timeoutMs:100}); await state.win.act({type:'key',keys:['Enter']}); return state.win.sessionId;"
    },
    dispatch
  );
  assert.equal(second.isError, undefined, JSON.stringify(second.details));
  assert.equal(new Set(credentials).size, 3);
  assert.deepEqual(
    effects.map((action) => action.type),
    ["activate", "type", "key"]
  );
  assert.equal(first.details.dispatchStatus, "sent");
  assert.ok(first.details.calls.every((call) => !JSON.stringify(call).includes("fixture input")));
});

test("Tab maps label/text/testId operations with current observations", async (t) => {
  const vm = controller(t),
    calls = [];
  const dispatch = async (name, params) => {
    calls.push({ name, params });
    return result(
      name === "browser_act"
        ? { dispatchStatus: "sent", observation: { pageId: "page-2" } }
        : { status: "condition_met", observation: { pageId: "page-2" } }
    );
  };
  const output = await vm.execute(
    {
      code: "state.tab=cua.browser.use('page-2'); await state.tab.getByLabel('Title').fill('Private value'); await state.tab.getByText('Save').press('Enter'); await state.tab.getByTestId('format').select('PDF'); await state.tab.getByRole('button',{name:'Done'}).waitFor({state:'enabled',timeoutMs:25}); await state.tab.act({type:'navigate',url:'https://fixture.invalid'}); return state.tab.observation;"
    },
    dispatch
  );
  assert.deepEqual(output.details.value, { pageId: "page-2" });
  assert.equal(calls[0].params.action.type, "fill");
  assert.equal(calls[1].params.action.type, "press");
  assert.equal(calls[2].params.action.type, "select");
  assert.deepEqual(calls[3].params, {
    pageId: "page-2",
    condition: { type: "element", target: { kind: "role", role: "button", name: "Done" }, state: "enabled" },
    timeoutMs: 25
  });
  assert.equal(JSON.stringify(output.details.calls).includes("Private value"), false);
});

for (const dispatchStatus of ["sent", "unknown", "not_sent"])
  test(`CUA tool errors retain ${dispatchStatus} metadata, can be caught, and never retry`, async (t) => {
    const vm = controller(t);
    let attempts = 0;
    const dispatch = async () => {
      attempts++;
      return {
        ...result({
          error: "capture failed",
          errorCode: "driver_failed",
          dispatchStatus,
          requiresObservation: dispatchStatus !== "not_sent"
        }),
        isError: true
      };
    };
    const output = await vm.execute(
      { code: "state.tab=cua.browser.use('page'); await state.tab.getByText('Send').click();" },
      dispatch
    );
    assert.equal(output.isError, true);
    assert.equal(output.details.errorCode, "driver_failed");
    assert.equal(output.details.dispatchStatus, dispatchStatus);
    assert.equal(output.details.requiresObservation, dispatchStatus !== "not_sent");
    assert.equal(output.details.vmReset, true);
    assert.equal(attempts, 1);
    const caught = await vm.execute(
      {
        code: "state.tab=cua.browser.use('page'); try {await state.tab.getByText('Send').click();} catch(e) {return {errorCode:e.errorCode,dispatchStatus:e.dispatchStatus,observation:state.tab.observation};}"
      },
      dispatch
    );
    assert.deepEqual(caught.details.value, { errorCode: "driver_failed", dispatchStatus, observation: null });
    assert.equal(caught.details.vmReset, false);
    assert.equal(attempts, 2);
  });

test("a not-sent action can still require observation, including across cells", async (t) => {
  const vm = controller(t);
  const calls = [];
  const dispatch = async (_, params) => {
    calls.push(params.operation);
    if (params.operation === "observe")
      return result({ pageKind: "working", pageId: "w", text: '{"controls":[]}' });
    return {
      ...result({
        error: "Refresh this target",
        errorCode: "stale_target",
        dispatchStatus: "not_sent",
        requiresObservation: true
      }),
      isError: true
    };
  };
  const click = 'state.p=cua.chrome.use("w"); await state.p.click("old")';
  const failed = await vm.execute({ code: click }, dispatch);
  assert.equal(failed.details.dispatchStatus, "not_sent");
  assert.equal(failed.details.requiresObservation, true);
  assert.equal(failed.details.calls[0].requiresObservation, true);
  assert.match(failed.details.nextStep, /observe/i);
  const caught = await vm.execute({ code: `try{${click}}catch(e){return e.errorCode}` }, dispatch);
  assert.equal(caught.details.value, "stale_target");
  const blocked = await vm.execute({ code: 'await state.p.click("old")' }, dispatch);
  assert.equal(blocked.details.errorCode, "observation_required");
  assert.equal(blocked.details.dispatchStatus, "not_sent");
  assert.equal(blocked.details.requiresObservation, true);
  assert.deepEqual(calls, ["click", "click"]);
  const observed = await vm.execute(
    { code: `try{${click}}catch(e){await state.p.observe()} await state.p.click({name:"Absent"})` },
    dispatch
  );
  assert.equal(observed.details.errorCode, "element_not_found");
  assert.equal(observed.details.requiresObservation, false);
  assert.deepEqual(calls, ["click", "click", "click", "observe"]);
});

test("post-dispatch oversized image/metadata errors preserve known sent certainty", async (t) => {
  const vm = controller(t);
  for (const kind of ["image", "metadata"]) {
    let attempts = 0;
    const output = await vm.execute(
      { code: "await cua.browser.use('page').getByText('Send').click();" },
      async () => {
        attempts++;
        return result(
          {
            dispatchStatus: "sent",
            ...(kind === "metadata" ? { text: "x".repeat(CUA_SCRIPT_LIMITS.metadataBytes) } : {})
          },
          kind === "image"
            ? [
                {
                  type: "image",
                  mimeType: "image/png",
                  data: Buffer.alloc(CUA_SCRIPT_LIMITS.imageBytes + 1).toString("base64")
                }
              ]
            : []
        );
      }
    );
    assert.equal(output.details.errorCode, "output_limit");
    assert.equal(output.details.dispatchStatus, "sent");
    assert.equal(output.details.calls[0].dispatchStatus, "sent");
    assert.equal(output.details.requiresObservation, true);
    assert.equal(attempts, 1);
  }
});

test("known sent metadata survives cancellation in the dispatcher completion microtask", async (t) => {
  const vm = controller(t),
    abort = new AbortController();
  const output = await vm.execute(
    { code: "await cua.browser.use('page').getByText('Send').click();" },
    async () => {
      abort.abort();
      return result({ dispatchStatus: "sent", requiresObservation: true });
    },
    abort.signal
  );
  assert.equal(output.details.dispatchStatus, "sent");
  assert.equal(output.details.requiresObservation, true);
  assert.equal(output.details.vmReset, true);
});

test("deep guest exceptions cannot destroy structured error output or completed action evidence", async (t) => {
  const vm = controller(t);
  for (const code of [
    "let x={};for(let i=0;i<30;i++)x={x};throw x;",
    "let x={};for(let i=0;i<30;i++)x={x};const e=new Error('deep');e.payload=x;throw e;",
    "const x={};x.cycle=x;throw x;"
  ]) {
    const output = await vm.execute(
      { code: `await cua.browser.open('https://fixture.invalid');${code}` },
      async () => result({ pageId: "page", dispatchStatus: "sent" })
    );
    assert.equal(output.isError, true);
    assert.equal(output.details.vmReset, true);
    assert.equal(output.details.dispatchStatus, "sent");
    assert.equal(output.details.requiresObservation, true);
    assert.equal(output.details.calls[0].dispatchStatus, "sent");
    assert.ok(Buffer.byteLength(output.content[0].text) <= CUA_SCRIPT_LIMITS.outputBytes);
  }
});

test("recursive stacks and 5000-level results/errors fail safely in an independent Node process", async () => {
  const moduleUrl = new URL("../dist/src/tools/cua-script.js", import.meta.url).href;
  const program = `
    import assert from 'node:assert/strict';
    import {CuaScriptController} from ${JSON.stringify(moduleUrl)};
    const vm=new CuaScriptController();
    const cases=[
      "let x={};for(let i=0;i<5000;i++)x={x};return x;",
      "let x={};for(let i=0;i<5000;i++)x={x};throw x;",
      "function recur(){return recur()};recur();",
      "throw {get message(){while(true){}}};",
      "let x={};for(let i=0;i<5000;i++)x={x};Object.prototype.toJSON=()=>{throw x};throw Error('polluted');"
    ];
    for(const code of cases){
      let calls=0;
      const output=await vm.execute({code:"await cua.browser.open('https://fixture.invalid');"+code},async()=>{calls++;return{content:[],details:{pageId:'page',dispatchStatus:'sent'}}});
      assert.equal(output.isError,true);
      assert.equal(output.details.dispatchStatus,'sent');
      assert.equal(output.details.requiresObservation,true);
      assert.equal(output.details.vmReset,true);
      assert.equal(calls,1);
      assert.equal((await vm.execute({code:'return Object.keys(state);'},async()=>{throw Error('unexpected')})).details.value.length,0);
    }
    await vm.dispose();
    console.log('SAFE_STACK_AND_RESULT_ERRORS');
  `;
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "-e", program],
    { timeout: 5000, maxBuffer: 1024 * 1024 }
  );
  assert.match(stdout, /SAFE_STACK_AND_RESULT_ERRORS/);
  assert.equal(stderr, "", "no WASM assertion or leaked runtime is acceptable");
});

for (const mode of ["cancel", "timeout", "reset"])
  test(`${mode} aborts pending RPC and prevents its late completion from sending the next action`, async (t) => {
    const vm = controller(t),
      abort = new AbortController();
    let begun,
      finish,
      calls = 0,
      innerSignal;
    const started = new Promise((resolve) => {
      begun = resolve;
    });
    const held = new Promise((resolve) => {
      finish = resolve;
    });
    const dispatch = async (_name, _params, signal) => {
      calls++;
      innerSignal = signal;
      begun();
      await held;
      return result({ dispatchStatus: "sent", observation: { pageId: "page" } });
    };
    const work = vm.execute(
      {
        code: "state.tab=cua.browser.use('page'); await state.tab.getByText('One').click(); await state.tab.getByText('Two').click();",
        // Keep enough time for pre-dispatch checks. Expire while the driver holds the call.
        timeoutMs: mode === "timeout" ? 800 : 2000
      },
      dispatch,
      abort.signal
    );
    await started;
    if (mode === "cancel") abort.abort();
    if (mode === "reset") await vm.reset();
    const output = await work;
    assert.equal(output.details.vmReset, true);
    assert.equal(output.details.dispatchStatus, "unknown");
    assert.equal(innerSignal.aborted, true);
    finish();
    await delay(20);
    assert.equal(calls, 1);
    assert.equal(
      (await vm.execute({ code: "return typeof state.tab;" }, unavailable)).details.value,
      "undefined"
    );
  });

test("unawaited RPCs are cancelled before queued effects and do not survive the cell", async (t) => {
  const vm = controller(t);
  let calls = 0;
  const output = await vm.execute(
    {
      code: "cua.browser.use('page').getByText('One').click(); cua.browser.use('page').getByText('Two').click(); return 'done';"
    },
    async (_name, _params, signal) => {
      calls++;
      await delay(20);
      signal.throwIfAborted();
      return result({ dispatchStatus: "sent" });
    }
  );
  assert.equal(output.details.errorCode, "unawaited_host_call");
  assert.equal(output.details.vmReset, true);
  await delay(50);
  assert.ok(calls <= 1);
  assert.ok(output.details.calls.every((call) => call.status === "error"));
});

test("reset invalidates already queued cells before they can send input", async (t) => {
  const vm = controller(t);
  let calls = 0;
  const held = vm.execute({ code: "state.old=true;await new Promise(()=>{});" }, unavailable);
  await delay(5);
  const queued = vm.execute(
    { code: "await cua.browser.use('page').getByText('Send').click();" },
    async () => {
      calls++;
      return result({ dispatchStatus: "sent" });
    }
  );
  await vm.reset();
  assert.equal((await held).details.errorCode, "session_reset");
  assert.equal((await queued).details.errorCode, "session_reset");
  assert.equal(calls, 0);
  assert.equal(
    (await vm.execute({ code: "return typeof state.old;" }, unavailable)).details.value,
    "undefined"
  );
});

test("a failed guest error formatter does not report a CPU timeout", async (t) => {
  const vm = controller(t);
  const output = await vm.execute(
    {
      // Both the initial string exception and its fallback hit the broken formatter.
      code: 'String.prototype.slice = () => { throw "formatter failed"; }; throw "fixture";'
    },
    unavailable
  );
  assert.equal(output.details.errorCode, "script_error");
  assert.equal(output.details.vmReset, true);
  assert.equal((await vm.execute({ code: 'return "ready".slice(0, 2);' }, unavailable)).details.value, "re");
});

test("synchronous computation has a 50ms ceiling and recursive Promise jobs leave the host cancellable", async (t) => {
  const vm = controller(t);
  const before = performance.now();
  const loop = await vm.execute({ code: "while(true) {}", timeoutMs: 2000 }, unavailable);
  assert.equal(loop.details.errorCode, "cpu_budget_exceeded");
  assert.ok(performance.now() - before < 500, "loop must not block the host for the whole cell timeout");
  let heartbeat = 0;
  const timer = setInterval(() => heartbeat++, 5),
    abort = new AbortController();
  t.after(() => clearInterval(timer));
  setTimeout(() => abort.abort(), 30);
  const recursive = await vm.execute(
    {
      code: "async function recur(){await Promise.resolve();return recur();} await recur();",
      timeoutMs: 2000
    },
    unavailable,
    abort.signal
  );
  assert.equal(recursive.details.errorCode, "cancelled");
  assert.ok(heartbeat >= 1, "main-loop timers must run during guest Promise recursion");
  assert.equal(recursive.details.vmReset, true);
});

test("a pending pure Promise observes the deadline without spinning the host event loop", async (t) => {
  const vm = controller(t);
  const output = await vm.execute({ code: "await new Promise(()=>{});", timeoutMs: 25 }, unavailable);
  assert.equal(output.details.errorCode, "script_timeout");
});

test("code, RPC, output and memory limits reset the VM and permit a fresh cell", async (t) => {
  const vm = controller(t);
  const cases = [
    { code: " ".repeat(CUA_SCRIPT_LIMITS.codeBytes + 1), expected: "input_limit" },
    { code: "for(let i=0;i<65;i++) await cua.computer.status();", expected: "host_call_limit" },
    { code: "console.log('x'.repeat(140000));", expected: "output_limit" },
    { code: "state.large=new Uint8Array(80*1024*1024);", expected: "memory_limit" }
  ];
  for (const input of cases) {
    const output = await vm.execute(input, async () => result({ available: true }));
    assert.equal(output.details.errorCode, input.expected, JSON.stringify(output.details));
    assert.equal(output.details.vmReset, true);
    assert.equal(
      (await vm.execute({ code: "return Object.keys(state);" }, unavailable)).details.value.length,
      0
    );
  }
});

test("only bounded image blocks and imageRefs cross the guest boundary", async (t) => {
  const vm = controller(t),
    names = [];
  const output = await vm.execute(
    {
      code: "for(let i=0;i<5;i++) state.observation=await cua.computer.use('session').observe(); await cua.emitImage(state.observation.imageRef); return state.observation;"
    },
    async (name, params) => {
      names.push(name);
      if (name === "read_image") assert.deepEqual(params, { imageRef });
      return result({ imageRef, observationId: "obs", image, nested: { data: image } }, [
        { type: "image", mimeType: "image/png", data: image }
      ]);
    }
  );
  assert.equal(output.isError, undefined);
  assert.equal(output.content.filter((block) => block.type === "image").length, 4);
  assert.deepEqual(output.details.visualFeedback, { delivered: 4, superseded: 2 });
  assert.equal(JSON.stringify(output.details).includes(image), false);
  assert.equal(names.at(-1), "read_image");
  const invalid = await vm.execute({ code: "await cua.emitImage('/private/file.png');" }, unavailable);
  assert.equal(invalid.details.errorCode, "invalid_argument");
});

test("the isolated guest has no Node, filesystem, network or arbitrary module bridge", async (t) => {
  const vm = controller(t);
  const output = await vm.execute(
    {
      code: "return {process:typeof process,require:typeof require,fetch:typeof fetch,rpc:typeof __cuaRpc,fs:typeof fs};"
    },
    unavailable
  );
  assert.deepEqual(output.details.value, {
    process: "undefined",
    require: "undefined",
    fetch: "undefined",
    rpc: "undefined",
    fs: "undefined"
  });
  const imported = await vm.execute({ code: "await import('node:fs');" }, unavailable);
  assert.equal(imported.isError, true);
  await vm.dispose();
  assert.equal((await vm.execute({ code: "return 1;" }, unavailable)).details.errorCode, "session_reset");
});

test("script openApp sends one application request and preserves the launch receipt", async (t) => {
  const vm = controller(t);
  const run = await vm.execute(
    { code: 'return (await cua.computer.openApp({app: "Probe"})).pid;' },
    async (name, params) => {
      assert.equal(name, "computer_open_app");
      assert.deepEqual(params, { app: "Probe" });
      return result({ pid: 101, windows: [], alreadyRunning: true, dispatchStatus: "not_sent" });
    }
  );
  assert.equal(run.isError, undefined);
  assert.equal(run.details.value, 101);
  assert.equal(run.details.calls.length, 1);
  assert.equal(run.details.calls[0].dispatchStatus, "not_sent");
});

test("Chrome pages find controls by name, observe again after input and count only input as dispatch", async (t) => {
  const vm = controller(t),
    calls = [];
  const snapshot = {
    title: "Form",
    text: "Profile",
    controls: [
      { id: "a/0", role: "input", name: "Name" },
      { id: "a/1", role: "button", name: "Save" },
      { id: "a/2", role: "button", name: "Save draft" }
    ]
  };
  const dispatch = async (name, params) => {
    assert.equal(name, "browser_handoff");
    calls.push(params);
    if (params.operation === "open")
      return result({ ok: true, text: "opened", pageId: "p1", dispatchStatus: "sent" });
    if (params.operation === "observe")
      return result({ ok: true, text: JSON.stringify(snapshot), dispatchStatus: "not_sent" });
    if (params.elementId === "a/2")
      return { ...result({ ok: false, text: "response lost", dispatchStatus: "unknown" }), isError: true };
    return result({ ok: true, text: "done", dispatchStatus: "sent" });
  };
  const run = await vm.execute(
    {
      code: "state.page = await cua.chrome.open('https://fixture.invalid'); await state.page.fill({name:'Name'}, 'Ada'); await state.page.click({name:'Save', exact:true}); return (await state.page.observe()).controls.length;"
    },
    dispatch
  );
  assert.equal(run.isError, undefined);
  assert.equal(run.details.value, 3);
  assert.deepEqual(
    calls.map((call) => [call.operation, call.elementId, call.value]),
    [
      ["open", undefined, undefined],
      ["observe", undefined, undefined],
      ["fill", "a/0", "Ada"],
      ["observe", undefined, undefined],
      ["click", "a/1", undefined],
      ["observe", undefined, undefined]
    ]
  );
  assert.deepEqual(
    run.details.calls.map((call) => [call.operation, call.dispatchStatus]),
    [
      ["open", "sent"],
      ["observe", "not_sent"],
      ["fill", "sent"],
      ["observe", "not_sent"],
      ["click", "sent"],
      ["observe", "not_sent"]
    ]
  );

  calls.length = 0;
  const ambiguous = await vm.execute({ code: "await state.page.click({name:'Save'});" }, dispatch);
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.details.error, /Several controls match.*"Save draft"/);
  // The previous cell's last observation is still current, so no call was made.
  assert.equal(calls.length, 0);

  calls.length = 0;
  const lost = await vm.execute(
    {
      code: "const page = cua.chrome.use('p1'); const first = await page.click('a/2').catch((e) => [e.message, e.dispatchStatus]); const second = await page.click('a/1').catch((e) => e.errorCode); return [first, second];"
    },
    dispatch
  );
  assert.deepEqual(lost.details.value, [["response lost", "unknown"], "observation_required"]);
  assert.equal(calls.length, 1);
  assert.equal(lost.details.dispatchStatus ?? lost.details.calls[0].dispatchStatus, "unknown");
});

test("Chrome includes an immediate same-page observation with input but still caps total work", async (t) => {
  const vm = controller(t);
  const dispatch = async (_, q) =>
    result({
      pageId: q.pageId,
      pageKind: "working",
      dispatchStatus: q.operation === "click" ? "sent" : "not_sent",
      text: "{}"
    });
  const pairs = 'const p=cua.chrome.use("work"); for(let i=0;i<48;i++){await p.click("e");await p.observe()}';
  const full = await vm.execute({ code: pairs + 'return "done"' }, dispatch);
  assert.equal(full.details.value, "done", full.details.error);
  assert.equal(full.details.calls.length, 96);
  const overflow = await vm.execute({ code: pairs + 'await p.click("extra")' }, dispatch);
  assert.equal(overflow.details.errorCode, "host_call_limit");
  assert.equal(overflow.details.calls.length, 96);
  assert.equal(overflow.details.dispatchStatus, "sent");
});

test("Chrome observation allowance never covers writes, unrelated reads, timers or unconfirmed input", async (t) => {
  const vm = controller(t);
  for (const [code, status] of [
    ['await p.click("e");await other.observe()', "sent"],
    ['await p.click("e");await p.observe({query:{role:"button"}})', "sent"],
    ['await p.click("e");await p.observe()', "unknown"],
    ['await p.click("e");await p.observe()', "not_sent"],
    ['await p.click("e");await p.click("f")', "sent"],
    ['await p.click("e");await p.wait(1)', "sent"]
  ]) {
    let sent = 0;
    const out = await vm.execute(
      {
        code:
          'const p=cua.chrome.use("work"),other=cua.chrome.use("other");for(let i=0;i<32;i++){' +
          code +
          '} await p.click("extra")'
      },
      async (_, q) => {
        if (q.operation === "click") sent++;
        return result({
          pageId: q.pageId,
          pageKind: "working",
          dispatchStatus: q.operation === "click" ? status : "not_sent",
          text: "{}"
        });
      }
    );
    assert.equal(out.details.errorCode, "host_call_limit", code + ":" + out.details.error);
    assert.ok(sent <= 64);
  }
});

test("Chrome select accepts a single option value without losing the next form action", async (t) => {
  const vm = controller(t);
  const sent = [];
  const out = await vm.execute(
    {
      code: `const p=state.p=cua.chrome.use("w");
        await p.select({role:"combobox",name:"Priority"},{value:"normal"});
        await p.fill({role:"textbox",name:"Memo"},"confirmed");
        return (await p.observe()).text`
    },
    async (_, q) => {
      if (q.operation === "observe") {
        const controls = [
          { role: "combobox", name: "Priority", id: "priority" },
          { role: "textbox", name: "Memo", id: "memo" }
        ];
        return result({ pageKind: "working", pageId: "w", text: JSON.stringify({ text: "Form", controls }) });
      }
      sent.push([q.operation, q.elementId, q.value]);
      return result({ dispatchStatus: "sent" });
    }
  );
  assert.equal(out.details.value, "Form", out.details.error);
  assert.deepEqual(sent, [
    ["select", "priority", "normal"],
    ["fill", "memo", "confirmed"]
  ]);
  assert.equal(out.details.vmReset, false);
});

test("Chrome select refuses ambiguous choices without reading getters or dispatching input", async (t) => {
  const out = await controller(t).execute(
    {
      code: `const p=cua.chrome.use("w"), errors=[];
        let accessed=false;
        for(const choice of [{label:"High"},{value:"high",index:1},{value:12},["high"],
                              Object.create({value:"high"}),{get value(){accessed=true;return "high"}}]){
          await p.select({name:"Priority"},choice).catch(e=>errors.push([e.errorCode,e.dispatchStatus]));
        }
        return {errors,accessed}`
    },
    unavailable
  );
  assert.deepEqual(out.details.value, {
    errors: Array.from({ length: 6 }, () => ["invalid_argument", "not_sent"]),
    accessed: false
  });
  assert.deepEqual(out.details.calls, []);
});

test("Chrome paste sends text to the page's terminal or a named field and counts as input", async (t) => {
  const vm = controller(t),
    calls = [];
  const dispatch = async (name, params) => {
    calls.push(params);
    if (params.operation === "observe")
      return result({
        ok: true,
        text: JSON.stringify({ controls: [{ id: "a/0", role: "textarea", name: "Notes" }] })
      });
    return result({ ok: true, text: "粘贴已发出", dispatchStatus: "sent" });
  };
  const run = await vm.execute(
    {
      code: "const page = cua.chrome.use('p1'); await page.paste('ls -la', {enter: true}); await page.paste('a\\nb', {target: {name: 'Notes'}});"
    },
    dispatch
  );
  assert.equal(run.isError, undefined);
  assert.deepEqual(calls, [
    { operation: "paste", text: "ls -la", enter: true, pageId: "p1" },
    { operation: "observe", pageId: "p1" },
    { operation: "paste", text: "a\nb", elementId: "a/0", pageId: "p1" }
  ]);
  assert.deepEqual(
    run.details.calls.map((call) => [call.operation, call.dispatchStatus]),
    [
      ["paste", "sent"],
      ["observe", undefined],
      ["paste", "sent"]
    ]
  );
});

test("Chrome SDK reads a source without changing it, binds the copy and uses bounded queries in the same cell", async (t) => {
  const vm = controller(t),
    trace = [];
  let observed = 0;
  const dispatch = async (_, p) => {
    trace.push(p);
    if (p.target === "source")
      return result({
        pageKind: "source",
        pageId: "original",
        dispatchStatus: "not_sent",
        text: JSON.stringify({ value: "draft" })
      });
    if (p.operation === "observe") {
      const found =
        ++observed === 1 ? [] : [{ id: "k" + observed, role: "checkbox", name: "Notify", checked: false }];
      return result({
        pageKind: "working",
        pageId: "copy",
        sourcePageId: "original",
        stateOrigin: "url_reload",
        dispatchStatus: "not_sent",
        text: JSON.stringify({ controls: found, coverage: { matches: found.length } })
      });
    }
    return result({
      pageId: "copy",
      currentTarget: { kind: "page", pageId: "copy" },
      dispatchStatus: "sent",
      check: { status: "condition_met" },
      ...(p.expectDownload && { download: { path: "report", sha256: "fixed" } })
    });
  };
  const run = await vm.execute(
    {
      code: `const p=cua.chrome.use("original");
 const original=await p.observe({target:"source",query:{name:"Notes",read:"value"}});
 const query={scope:"document",name:"Notify",within:{role:"row",name:"Order 120"}};
 const missing=await p.find(query);
 const found=await p.waitFor(query,{timeoutMs:750});
 await p.click(found.controls[0].id,{desiredChecked:true});
 await p.press("Enter");
 await p.scroll("down",{amount:2});
 const file=await p.click("link",{expectDownload:true});
 return [original.value,original.pageKind,missing.count,found.count,p.pageId,p.sourcePageId,file.download.sha256];`
    },
    dispatch
  );
  assert.deepEqual(
    run.details.value,
    ["draft", "source", 0, 1, "copy", "original", "fixed"],
    run.details.error
  );
  assert.deepEqual(
    trace.map((p) => p.operation),
    ["observe", "observe", "observe", "click", "press", "scroll", "click"]
  );
  assert.equal(trace[1].pageId, "original");
  assert.equal(trace[1].query.within.name, "Order 120");
  assert.equal(trace[3].desiredChecked, true);
  assert.ok(trace.slice(2).every((p) => p.pageId === "copy"));
  assert.equal(run.details.calls[3].checkStatus, "condition_met");
  assert.deepEqual(run.details.calls[3].currentTarget, { kind: "page", pageId: "copy" });
  assert.equal(run.details.calls[3].step, 4);
  assert.equal(run.details.calls[3].pageId, "copy");
});

test("an explicit source observation reads the linked original without rebinding the working handle", async (t) => {
  const vm = controller(t);
  const trace = [];
  const output = await vm.execute(
    {
      code: `const p=cua.chrome.use("original");
        const first=await p.observe({target:"source"});
        const work=await p.observe();
        const source=await p.observe({target:"source",query:{read:"value",name:"Title"}});
        await p.click({name:"Edit"});
        return [first.text,work.pageId,source.value,source.pageId,p.pageId];`
    },
    async (_, p) => {
      trace.push(p);
      if (p.operation === "click") return result({ dispatchStatus: "sent" });
      if (p.target === "source")
        return result({
          pageId: "original",
          pageKind: "source",
          text: JSON.stringify(p.query?.read === "value" ? { value: "draft" } : { text: "Home" })
        });
      return result({
        pageKind: "working",
        sourcePageId: "original",
        pageId: "copy",
        text: JSON.stringify({ controls: [{ name: "Edit", id: "edit" }] })
      });
    }
  );
  assert.deepEqual(output.details.value, ["Home", "copy", "draft", "original", "copy"], output.details.error);
  assert.deepEqual(trace[0].query, { read: "text" });
  assert.deepEqual(trace[2].query, { read: "value", name: "Title" });
  assert.deepEqual(
    trace.map((p) => [p.operation, p.pageId]),
    [
      ["observe", "original"],
      ["observe", "original"],
      ["observe", "original"],
      ["click", "copy"]
    ]
  );
});

test("a linked read rejects a different original and never substitutes the working page", async (t) => {
  const vm = controller(t);
  const trace = [];
  const output = await vm.execute(
    {
      code: `const p=cua.chrome.use("original");await p.observe();
      return (await p.observe({target:"source",query:{read:"text"}})).text;`
    },
    async (_, p) => {
      trace.push(p.pageId);
      return p.target === "source"
        ? result({ pageId: "unrelated", pageKind: "source", text: '{"text":"other"}' })
        : result({ pageId: "copy", pageKind: "working", sourcePageId: "original", text: '{"text":"copy"}' });
    }
  );
  assert.equal(output.details.errorCode, "source_required");
  assert.equal(output.details.dispatchStatus, "not_sent");
  assert.deepEqual(trace, ["original", "original"]);
});

test("Chrome waitFor accepts the same exact name as click without replaying a sent navigation", async (t) => {
  const vm = controller(t);
  const trace = [];
  const out = await vm.execute(
    {
      code: `const p=cua.chrome.use("copy");
      await p.click("next");
      const q={role:"button", name:"Previous", exact:true};
      const seen=await p.waitFor(q,{timeoutMs:400});
      return [seen.status,q.exact];`
    },
    async (_, p) => {
      trace.push(p);
      if (p.operation === "click") return result({ dispatchStatus: "sent" });
      if ("exact" in p.query) throw new Error("Unexpected query key");
      return result({
        text: JSON.stringify({ controls: [{ role: "button", name: "Previous", id: "prev" }] })
      });
    }
  );
  assert.deepEqual(out.details.value, ["condition_met", true], out.details.error);
  assert.deepEqual(
    trace.map((p) => p.operation),
    ["click", "observe"]
  );
  assert.deepEqual(trace[1].query, { role: "button", name: "Previous" });
});

test("Chrome list exposes the same pages through either result shape without a second request or output", async (t) => {
  const vm = controller(t);
  const pages = [{ pageId: "p", pageKind: "source", title: "Inbox" }];
  const listing = { ok: true, pages, browsers: [{ name: "Chrome" }] };
  const requests = [];
  const out = await vm.execute(
    {
      code: `const tabs=state.tabs=await cua.chrome.list({groupName:"Inbox"});
 return [tabs.value.pages.map(p=>p.title),tabs.value.pages===tabs.pages,tabs];`
    },
    async (name, params) => {
      requests.push([name, params]);
      return result(listing);
    }
  );
  assert.deepEqual(out.details.value, [["Inbox"], true, listing], out.details.error);
  assert.deepEqual(requests, [["browser_handoff", { operation: "list", groupName: "Inbox" }]]);
  assert.deepEqual(
    (await vm.execute({ code: "return state.tabs.value.pages;" }, unavailable)).details.value,
    pages
  );
  const occupied = await vm.execute({ code: "return (await cua.chrome.list()).value;" }, async () =>
    result({ ...listing, value: "supplied" })
  );
  assert.equal(occupied.details.value, "supplied");
});

test("reading original text distinguishes field values without an extra read", async (t) => {
  const vm = controller(t);
  const trace = [];
  const output = await vm.execute(
    {
      code: `const p=cua.chrome.use("original");
    const page=await p.observe({target:"source"});
    const selected=await p.observe({target:"source",query:{read:"selection"}});
    const draft=await p.observe({target:"source",query:{read:"value",name:"Notes"}});
    const work=await p.observe();
    return [page.text,page.fieldReadHint,"value" in page,selected.fieldReadHint||null,draft.fieldReadHint||null,draft.value,work.fieldReadHint||null];`
    },
    async (_, params) => {
      trace.push(params.query?.read);
      return result(
        handoffFeedback(params, {
          ok: true,
          pageKind: params.target === "source" ? "source" : "working",
          pageId: params.target === "source" ? "original" : "copy",
          text: JSON.stringify(
            params.query?.read === "value" ? { value: "only after a named read" } : { text: "Notes" }
          )
        })
      );
    }
  );
  const [text, hint, ...rest] = output.details.value;
  assert.equal(text, "Notes");
  assert.match(hint, /target.*source.*query.*read.*value.*name.*limit/);
  assert.deepEqual(rest, [false, null, null, "only after a named read", null]);
  assert.deepEqual(trace, ["text", "selection", "value", undefined]);
});

test("working observations expose their payload once and preserve original field values", async (t) => {
  const vm = controller(t);
  const snapshot = { text: "Drafts", controls: [{ role: "button", name: "Open" }], coverage: { matches: 1 } };
  const output = await vm.execute(
    {
      code: `const p=cua.chrome.use("source");
      const draft=await p.observe({target:"source",query:{read:"value",name:"Title"}});
      const original=await p.observe({target:"source",query:{read:"text"}});
      const r=await p.observe();
      return [draft.value, "value" in original, r.value.text, r.value.controls[0].name,
        r.value.coverage.matches, r.value.pageId, r.value.pageKind, r, (await p.observe()).value];`
    },
    async (_, p) => {
      if (p.target === "source")
        return result({
          pageKind: "source",
          text: JSON.stringify(p.query.read === "value" ? { value: "unsaved" } : { text: "Notes" })
        });
      return result({
        pageKind: "working",
        pageId: "copy",
        text: JSON.stringify(p.pageId === "copy" ? { ...snapshot, value: "existing" } : snapshot)
      });
    }
  );
  assert.deepEqual(
    output.details.value,
    [
      "unsaved",
      false,
      "Drafts",
      "Open",
      1,
      "copy",
      "working",
      { ...snapshot, pageKind: "working", pageId: "copy" },
      "existing"
    ],
    output.details.error
  );
});

test("short waits after a click keep the page, execute one input and deliver only live timers", async (t) => {
  const vm = controller(t);
  const trace = [];
  const output = await vm.execute(
    {
      code: `state.page=cua.chrome.use("p");
        await state.page.click("button");
        const bad=setTimeout(()=>state.page.click("again"), 5);
        clearTimeout(bad);
        await state.page.wait(10);
        await cua.computer.wait(5);
        const answer=await new Promise(resolve=>setTimeout(resolve, 10, "ready"));
        const next=await state.page.waitFor({name:"Next"});
        return [answer, next.status, next.controls[0].name];`
    },
    async (_, p) => {
      trace.push(p.operation);
      return p.operation === "click"
        ? result({ dispatchStatus: "sent" })
        : result({ text: JSON.stringify({ controls: [{ id: "next", name: "Next" }] }) });
    }
  );
  assert.deepEqual(output.details.value, ["ready", "condition_met", "Next"], output.details.error);
  assert.deepEqual(trace, ["click", "observe"]);
  assert.equal(output.details.dispatchStatus, "sent");
  assert.equal((await vm.execute({ code: "return state.page.pageId" }, unavailable)).details.value, "p");
});

test("timer callbacks end with the cell and cannot escape its invocation budget", async (t) => {
  const vm = controller(t);
  const calls = [];
  const dispatch = async (_, p) => {
    calls.push(p.operation);
    return result({ dispatchStatus: "sent" });
  };
  const detached = await vm.execute(
    { code: 'setTimeout(()=>cua.chrome.use("p").click("late"), 15)' },
    dispatch
  );
  assert.equal(detached.details.errorCode, "unawaited_host_call");
  const interrupted = await vm.execute(
    {
      code: 'await new Promise(resolve=>setTimeout(resolve,500));await cua.chrome.use("p").click("late")',
      timeoutMs: 45
    },
    dispatch
  );
  assert.equal(interrupted.details.errorCode, "script_timeout");
  const limited = await vm.execute(
    { code: "for(let i=0;i<65;i++)clearTimeout(setTimeout(()=>{},10))" },
    dispatch
  );
  assert.equal(limited.details.errorCode, "host_call_limit");
  const aborted = new AbortController();
  const work = vm.execute(
    { code: 'await cua.chrome.use("p").wait(2000); await cua.chrome.use("p").click("late")' },
    dispatch,
    aborted.signal
  );
  await delay(20);
  aborted.abort();
  assert.equal((await work).details.errorCode, "cancelled");
  assert.deepEqual(calls, []);
  assert.equal((await vm.execute({ code: "return 42" }, unavailable)).details.value, 42);
});

test("one timer can cancel another due timer and callback errors stop the cell", async (t) => {
  const vm = controller(t);
  const order = await vm.execute(
    {
      code: `return await new Promise(resolve=>{
    const log=[];
    setTimeout(()=>{log.push("first");clearTimeout(late)},0);
    const late=setTimeout(()=>log.push("cancelled"),0);
    setTimeout(()=>resolve(log),10);
  })`
    },
    unavailable
  );
  assert.deepEqual(order.details.value, ["first"]);
  const failed = await vm.execute(
    {
      code: `await new Promise(resolve=>{
    setTimeout(()=>{throw new Error("timer failed")},0);
    setTimeout(resolve,20);
  })`
    },
    unavailable
  );
  assert.equal(failed.details.errorCode, "script_error");
  assert.match(failed.details.error, /timer failed/);
  assert.equal(failed.details.vmReset, true);
});

test("a script error after dispatch gives the recovery step and never replays input", async (t) => {
  const vm = controller(t);
  for (const status of ["sent", "unknown"]) {
    const output = await vm.execute(
      { code: 'await cua.chrome.use("p").click("save"); throw Error("after click");' },
      async () => result({ dispatchStatus: status })
    );
    assert.equal(output.details.dispatchStatus, status);
    assert.equal(output.details.calls.length, 1);
    assert.equal(output.details.requiresObservation, true);
    assert.match(output.details.nextStep, /observe/i);
    assert.equal(output.details.vmReset, true);
  }
});

test("a filtered Chrome observation can find a different control once without leaving its row", async (t) => {
  const vm = controller(t);
  const trace = [];
  const within = { role: "row", name: "Account B" };
  const output = await vm.execute(
    {
      code: `const page=cua.chrome.use("original");
      const query={role:"textbox",name:"Title",scope:"viewport",within:{role:"row",name:"Account B"}};
      await page.find(query);
      query.within.name="Account A";
      return (await page.click({role:"checkbox",name:"Notify"},{desiredChecked:true})).checked;`
    },
    async (_, p) => {
      trace.push(p);
      if (p.operation === "click") return result({ checked: true, dispatchStatus: "sent" });
      const controls =
        trace.length === 1
          ? [{ id: "field", role: "textbox", name: "Title" }]
          : [{ id: "choice", role: "checkbox", name: "Notify" }];
      return result({
        pageId: "working",
        pageKind: "working",
        text: JSON.stringify({ controls, coverage: { matches: 1 } })
      });
    }
  );
  assert.equal(output.details.value, true, output.details.error);
  assert.deepEqual(
    trace.map((x) => x.operation),
    ["observe", "observe", "click"]
  );
  assert.deepEqual(trace[1].query.within, within);
  assert.equal(trace[1].query.scope, "viewport");
  assert.equal(trace[1].pageId, "working");
  assert.equal(trace[2].elementId, "choice");
  assert.equal(trace[2].desiredChecked, true);
});

test("a Chrome requery refuses ambiguity, stale continuations and missing targets before dispatch", async (t) => {
  const vm = controller(t);
  for (const [count, expected] of [
    [0, "element_not_found"],
    [2, "ambiguous_target"]
  ]) {
    const trace = [];
    const out = await vm.execute(
      {
        code: `const p=cua.chrome.use("p");await p.find({name:"Name"});
        await p.click({name:"Save"});`
      },
      async (_, p) => {
        trace.push(p.operation);
        const controls =
          trace.length === 1
            ? [{ id: "a", name: "Name" }]
            : Array.from({ length: count }, (_, i) => ({ id: String(i), name: "Save " + i }));
        return result({ text: JSON.stringify({ controls }) });
      }
    );
    assert.equal(out.details.errorCode, expected);
    assert.deepEqual(trace, ["observe", "observe"]);
    assert.equal(out.details.dispatchStatus, "not_sent");
  }
  const out = await vm.execute(
    {
      code: 'const p=cua.chrome.use("p");await p.observe({cursor:"opaque"});await p.click({name:"Save",exact:true});'
    },
    async () => result({ text: JSON.stringify({ controls: [], coverage: { matches: 10 } }) })
  );
  assert.equal(out.details.calls.length, 1);
  assert.equal(out.details.dispatchStatus, "not_sent");
});

test("a new handle can check the field just filled on its verified copy without reading the original", async (t) => {
  const vm = controller(t);
  const start = 'const p=cua.chrome.use("original");';
  const edit =
    start +
    'await p.fill({name:"Memo"},"draft");await p.click({name:"Reviewed"},{desiredChecked:true});await p.observe()';
  const trace = [];
  let mode;
  const rpc = async (_, q) => {
    trace.push([q.operation, q.pageId, q.target]);
    const copy = { pageId: "copy", pageKind: "working", sourcePageId: "original" };
    if (q.operation !== "observe")
      return result({ ...copy, dispatchStatus: mode === "unknown" ? "unknown" : "sent" });
    if (q.target)
      return result({ pageId: "original", pageKind: "source", text: '{"value":"original note"}' });
    if (q.query?.read === "value") {
      if (q.pageId === "original")
        return {
          ...result({ errorCode: "working_page_required", dispatchStatus: "not_sent" }),
          isError: true
        };
      return result({
        ...copy,
        ...(mode === "detached" && { sourcePageId: "different" }),
        text: '{"value":"live copy"}'
      });
    }
    return result({
      ...copy,
      text: JSON.stringify({
        controls: [
          { id: "e1", role: mode === "selected" ? "combobox" : "textbox", name: "Memo" },
          { id: "e2", role: "checkbox", name: "Reviewed" }
        ]
      })
    });
  };
  for (mode of ["confirmed", "selected", "original", "other", "unknown", "detached", "navigated"]) {
    const actions = mode === "selected" ? edit.replace("p.fill(", "p.select(") : edit;
    const prepared = await vm.execute(
      { code: actions + (mode === "navigated" ? ';await p.press("Enter")' : "") },
      rpc
    );
    assert.ok(!prepared.details.errorCode, prepared.details.error);
    trace.length = 0;
    const opts = {
      query: { read: "value", name: mode === "other" ? "Else" : "Memo" },
      ...(mode === "original" && { target: "source" })
    };
    const check = await vm.execute(
      { code: start + "return await p.observe(" + JSON.stringify(opts) + ")" },
      rpc
    );
    const linked = mode === "confirmed" || mode === "selected";
    const useCopy = linked || mode === "detached";
    assert.deepEqual(trace, [["observe", useCopy ? "copy" : "original", opts.target]], mode);
    if (linked || mode === "original") {
      assert.equal(check.details.value?.value, linked ? "live copy" : "original note");
      assert.equal(check.details.vmReset, false);
      if (linked) {
        const repeat = await vm.execute(
          { code: start + "return await p.observe(" + JSON.stringify(opts) + ")" },
          rpc
        );
        assert.equal(repeat.details.errorCode, "working_page_required");
      }
    } else {
      assert.equal(check.details.errorCode, "working_page_required", mode);
      assert.doesNotMatch(JSON.stringify(check.details), /live copy|original note/);
    }
  }
});

test("working field reads require an actual value from the requested copy and never clear recovery", async (t) => {
  const vm = controller(t);
  const read = 'await p.observe({query:{read:"value",name:"Notes"}})';
  for (const extra of [{ pageId: "other" }, { pageKind: "source" }, { text: '{"text":"no field"}' }]) {
    const out = await vm.execute({ code: 'const p=cua.chrome.use("w"); return ' + read }, async () =>
      result({ pageKind: "working", pageId: "w", text: '{"value":"wrong"}', ...extra })
    );
    assert.equal(out.details.errorCode, "working_page_required");
    assert.doesNotMatch(JSON.stringify(out.details), /wrong/);
    assert.equal(out.details.dispatchStatus, "not_sent");
  }
  const ops = [];
  const out = await vm.execute(
    {
      code:
        'const p=cua.chrome.use("w");await p.click("toggle");const field=' +
        read +
        ';return [field.value,await p.click("save").catch(e=>e.errorCode)]'
    },
    async (_, q) => {
      ops.push(q.operation);
      return result(
        q.operation === "observe"
          ? { pageKind: "working", pageId: "w", text: '{"value":""}' }
          : { dispatchStatus: "sent", requiresObservation: true }
      );
    }
  );
  assert.deepEqual(out.details.value, ["", "observation_required"], out.details.error);
  assert.deepEqual(ops, ["click", "observe"]);
});

test("a caught field miss lets the next named input reacquire a unique target on the same copy", async (t) => {
  const vm = controller(t);
  const observations = [];
  const sent = [];
  const dispatch = async (_, q) => {
    if (q.operation !== "observe") {
      sent.push([q.operation, q.elementId]);
      return result({ dispatchStatus: "sent" });
    }
    observations.push(q.query);
    if (q.query?.read === "value" && q.query.name === "Priority")
      return {
        ...result({ ok: false, errorCode: "field_unreadable", dispatchStatus: "not_sent" }),
        isError: true
      };
    const page =
      q.query?.read === "value"
        ? { value: "3" }
        : { controls: [{ role: "combobox", name: "Priority", id: q.query ? "new" : "old" }] };
    return result({ pageKind: "working", pageId: "w", text: JSON.stringify(page) });
  };
  const read = await vm.execute(
    {
      code: `const p=state.page=cua.chrome.use("w");await p.observe();
        const within={role:"row",name:"Order 1"};
        const miss=await p.observe({query:{within,read:"value",name:"Priority"}}).catch(e=>e.errorCode);
        const notes=await p.observe({query:{within:{role:"row",name:"Order 2"},read:"value",name:"Notes"}});
        return [miss,notes.value]`
    },
    dispatch
  );
  assert.deepEqual(read.details.value, ["field_unreadable", "3"]);
  const next = await vm.execute(
    {
      code: `const p=state.page;
        const blocked=await p.click("old").catch(e=>e.errorCode);
        const selected=await p.select({role:"combobox",name:"Priority"},"High");
        return [blocked,selected.dispatchStatus]`
    },
    dispatch
  );
  assert.deepEqual(next.details.value, ["observation_required", "sent"], next.details.error);
  assert.equal(observations.length, 4);
  assert.equal(observations[3].scope, "viewport");
  assert.deepEqual(observations[3].within, { role: "row", name: "Order 2" });
  assert.deepEqual(sent, [["select", "new"]]);
});

test("a field lookup cannot bypass uncertain input, change copies or pick a duplicate", async (t) => {
  for (const mode of ["pending", "stale", "unknown", "requires", "changed", "ambiguous", "missing"]) {
    const vm = controller(t);
    const actions = [];
    let lookups = 0;
    const out = await vm.execute(
      {
        code: `const p=cua.chrome.use("w"); await p.observe();
          ${mode === "pending" ? 'await p.click("toggle");' : ""}
          await p.observe({query:{read:"value",name:"Priority"}}).catch(()=>{});
          return p.click({role:"button",name:"Save"}).catch(e=>e.errorCode)`
      },
      async (_, q) => {
        if (q.operation === "click") {
          actions.push(q.elementId);
          return result({ dispatchStatus: "sent", requiresObservation: true });
        }
        if (q.query?.read)
          return {
            ...result({
              ok: false,
              errorCode: mode === "stale" ? "stale_page" : "field_unreadable",
              dispatchStatus: mode === "unknown" ? "unknown" : "not_sent",
              requiresObservation: mode === "requires"
            }),
            isError: true
          };
        if (q.query) lookups++;
        const controls =
          q.query && mode === "missing" ? [] : [{ role: "button", name: "Save", id: "button" }];
        if (q.query && mode === "ambiguous") controls.push({ ...controls[0], id: "second" });
        return result({
          pageKind: "working",
          pageId: q.query && mode === "changed" ? "other" : "w",
          text: JSON.stringify({ controls })
        });
      }
    );
    assert.deepEqual(actions, mode === "pending" ? ["toggle"] : [], mode);
    assert.equal(lookups, ["changed", "ambiguous", "missing"].includes(mode) ? 1 : 0, mode);
    assert.equal(
      out.details.value,
      mode === "missing"
        ? "element_not_found"
        : mode === "ambiguous"
          ? "ambiguous_target"
          : "observation_required",
      mode
    );
  }
});

test("a partial wait never chooses a single ambiguous row and keeps scoped substring queries", async (t) => {
  const vm = controller(t);
  const calls = [];
  const out = await vm.execute(
    {
      code: `const p=cua.chrome.use("copy");
 const q={role:"button",name:"Item  2",exact:false};
 const w=await p.waitFor(q);
 const stopped=await p.click("pending").catch(e=>e.errorCode);
 await p.observe();
 const blank=await p.click({name:"  ",exact:false}).catch(e=>e.errorCode);
 const r=await p.click({...q,within:{role:"region",name:"Panel"}});
 return [w.status,stopped,blank,r.dispatchStatus]`
    },
    async (_, q) => {
      calls.push(q);
      if (q.operation === "click") return result({ dispatchStatus: "sent" });
      return result({
        pageKind: "working",
        pageId: "copy",
        text: JSON.stringify({
          coverage: { matches: 1 },
          controls: [{ id: "v", role: "button", name: "Edit Item 2", ambiguous: calls.length === 1 }]
        })
      });
    }
  );
  assert.deepEqual(
    out.details.value,
    ["ambiguous_target", "observation_required", "invalid_argument", "sent"],
    out.details.error
  );
  assert.deepEqual(
    calls.map((c) => c.operation),
    ["observe", "observe", "observe", "click"]
  );
  assert.equal(calls[0].query.exact, false);
  assert.equal(calls[2].query.exact, false);
  assert.deepEqual(calls[2].query.within, { role: "region", name: "Panel" });
});

test("a control present on both pages must come from the updated observation", async (t) => {
  const vm = controller(t);
  const clicks = [],
    reads = [];
  const out = await vm.execute(
    {
      code: `const p=cua.chrome.use("copy");
 await p.click({role:"button",name:"Page 2",exact:true});
 const q={scope:"viewport",read:"text"};
 const o=await p.observe({query:q});
 await p.click({role:"button",name:"Page 3",exact:true});
 return o.text;`
    },
    async (_, p) => {
      if (p.operation === "click") {
        clicks.push(p.elementId);
        return result({ dispatchStatus: "sent" });
      }
      reads.push(p);
      const fresh = reads.length > 2;
      return result({
        pageId: "copy",
        pageKind: "working",
        text: JSON.stringify({
          text: fresh ? "Second" : "First",
          controls: [
            { id: "two", name: "Page 2", role: "button" },
            { id: fresh ? "current" : "stale", name: "Page 3", role: "button" }
          ]
        })
      });
    }
  );
  assert.equal(out.details.value, "Second", out.details.error);
  assert.deepEqual(clicks, ["two", "current"]);
  assert.deepEqual(reads[2], reads[1]);
});

function pageTurnFixture(options = {}) {
  const clicks = [],
    reads = [];
  const dispatch = async (_, p) => {
    if (p.operation === "click") {
      clicks.push(p.elementId);
      return result({ dispatchStatus: options.dispatch ?? "sent" });
    }
    assert.equal(p.operation, "observe");
    reads.push(p);
    const refreshed = reads.length > 2;
    const controls = refreshed
      ? Array.from({ length: options.count ?? 1 }, (_, i) => ({
          id: "row" + i,
          role: "button",
          name: "Open"
        }))
      : [{ id: "page", role: "button", name: "Next" }];
    return result({
      pageKind: "working",
      pageId: refreshed && options.changed ? "other" : "copy",
      text: JSON.stringify({
        text: p.query?.name
          ? ""
          : refreshed
            ? "Second"
            : reads.length === 2 && options.loaded
              ? "Different list"
              : "First",
        controls
      })
    });
  };
  return { clicks, reads, dispatch };
}
const nextPage = `const p=state.p=cua.chrome.use("copy");
  await p.click({role:"button",name:"Next",exact:true});`;
const turnPage = nextPage + "await p.observe();";
const openItem = 'return await p.click({role:"button",name:"Open",exact:true});';

test("Chrome rechecks an unchanged page after a button click and dispatches each input once", async (t) => {
  const vm = controller(t);
  const { clicks, reads, dispatch } = pageTurnFixture();
  const out = await vm.execute({ code: turnPage + openItem }, dispatch);
  assert.equal(out.details.value?.dispatchStatus, "sent", out.details.error);
  assert.deepEqual(clicks, ["page", "row0"]);
  assert.equal(reads.length, 3);
  assert.deepEqual(reads[2], reads[1]);
});

test("Chrome recognizes the previous button when a name lookup omitted the old page text", async (t) => {
  const vm = controller(t);
  const { clicks, reads, dispatch } = pageTurnFixture();
  const out = await vm.execute(
    {
      code:
        'const p=cua.chrome.use("copy"); await p.find({name:"Next"}); await p.click({name:"Next"}); await p.observe();' +
        openItem
    },
    dispatch
  );
  assert.equal(out.details.value?.dispatchStatus, "sent", out.details.error);
  assert.deepEqual(clicks, ["page", "row0"]);
  assert.equal(reads.length, 3);
  assert.deepEqual(reads[2], reads[1]);
});

test("Chrome checks for a named field after a button before sampling its value once", async (t) => {
  const vm = controller(t);
  const query = { name: "Memo", role: "textbox", within: { role: "region", name: "Order" } };
  const code =
    nextPage +
    'return (await p.observe({query:{read:"value",role:"textbox",name:"Memo",within:{role:"region",name:"Order"}}})).value';
  for (const mode of ["appears", "replaced", "private", "cancel"]) {
    const { clicks, dispatch } = pageTurnFixture();
    const abort = new AbortController();
    const probes = [];
    let samples = 0;
    const out = await vm.execute(
      { code },
      async (name, p) => {
        if (!clicks.length || p.operation !== "observe") return dispatch(name, p);
        if (p.query?.read === "value") {
          samples++;
          if (!probes.length || mode === "private")
            return {
              ...result({ ok: false, errorCode: "field_unreadable", dispatchStatus: "not_sent" }),
              isError: true
            };
          return result({ pageKind: "working", pageId: "copy", text: '{"value":"entered"}' });
        }
        probes.push(p.query);
        if (mode === "cancel") setTimeout(() => abort.abort(), 10);
        return result({
          pageKind: "working",
          pageId: mode === "replaced" ? "other" : "copy",
          text: JSON.stringify({ controls: [], coverage: { matches: 0 } })
        });
      },
      abort.signal
    );
    assert.deepEqual(clicks, ["page"]);
    assert.deepEqual(probes, [query]);
    assert.equal(samples, mode === "cancel" || mode === "replaced" ? 0 : 1);
    if (mode === "appears") assert.equal(out.details.value, "entered");
    else
      assert.equal(
        out.details.errorCode,
        { replaced: "observation_required", private: "field_unreadable", cancel: "cancelled" }[mode]
      );
  }
});

test("Chrome stops on a missing, ambiguous or replaced page after one post-click recheck", async (t) => {
  const vm = controller(t);
  for (const [options, code] of [
    [{ count: 0 }, "element_not_found"],
    [{ count: 2 }, "ambiguous_target"],
    [{ changed: true }, "observation_required"]
  ]) {
    const { clicks, reads, dispatch } = pageTurnFixture(options);
    const out = await vm.execute({ code: turnPage + openItem }, dispatch);
    assert.equal(out.details.errorCode, code);
    assert.equal(out.details.dispatchStatus, "sent");
    assert.deepEqual(clicks, ["page"]);
    assert.equal(reads.length, 3);
  }
});

test("Chrome skips the post-click recheck across cells and on changed or uncertain targets", async (t) => {
  const vm = controller(t);
  for (const options of [
    { loaded: true },
    { dispatch: "not_sent" },
    { dispatch: "unknown" },
    { nextCell: true }
  ]) {
    const { clicks, reads, dispatch } = pageTurnFixture(options);
    if (options.nextCell) await vm.execute({ code: nextPage }, dispatch);
    const code = (options.nextCell ? "const p=state.p;await p.observe();" : turnPage) + openItem;
    const out = await vm.execute({ code }, dispatch);
    assert.equal(out.details.errorCode, "element_not_found");
    assert.equal(reads.length, 2);
    assert.deepEqual(clicks, ["page"]);
  }
});

test("cancelling a Chrome post-click recheck prevents the dependent input", async (t) => {
  const vm = controller(t);
  const abort = new AbortController();
  const { clicks, reads, dispatch } = pageTurnFixture();
  const out = await vm.execute(
    { code: turnPage + openItem },
    async (name, p) => {
      const response = await dispatch(name, p);
      if (reads.length === 2) setTimeout(() => abort.abort(), 20);
      return response;
    },
    abort.signal
  );
  assert.equal(out.details.errorCode, "cancelled");
  assert.equal(out.details.dispatchStatus, "sent");
  assert.equal(reads.length, 2);
  assert.deepEqual(clicks, ["page"]);
});

test("Chrome reports a changed form after a busy button, even from a control-only lookup", async (t) => {
  const vm = controller(t);
  const requests = [];
  const out = await vm.execute(
    {
      code: `const p=cua.chrome.use("copy");
 const q={role:"button",name:"Send",exact:true};
 await p.find(q);
 await p.click(q);
 const view=await p.observe();
 return [view.text,view.controls[0].id];`
    },
    async (_, params) => {
      requests.push(params);
      if (params.operation === "click") return result({ dispatchStatus: "sent" });
      const initial = requests.length === 1;
      const busy = requests.length === 3;
      return result({
        pageKind: "working",
        pageId: "copy",
        text: JSON.stringify({
          text: initial ? "" : busy ? "In progress" : "Amount changed, please review",
          controls: [
            { role: "button", name: "Send", ...(busy ? { disabled: true } : { id: initial ? "a" : "b" }) }
          ]
        })
      });
    }
  );
  assert.deepEqual(out.details.value, ["Amount changed, please review", "b"], out.details.error);
  assert.deepEqual(
    requests.map((p) => p.operation),
    ["observe", "click", "observe", "observe"]
  );
  assert.equal(requests[1].elementId, "a");
  assert.deepEqual(requests[3], requests[2]);
});

test("Chrome never guesses a busy button from a different, ambiguous or filtered target", async (t) => {
  const vm = controller(t);
  for (const variant of ["different", "duplicate", "ambiguous", "filtered", "incomplete"]) {
    const busy = { role: "button", name: variant === "different" ? "Cancel" : "Next", disabled: true };
    const steps = [];
    const out = await vm.execute(
      {
        code:
          nextPage +
          (variant === "filtered" ? 'return await p.find({name:"Next"});' : "return await p.observe();")
      },
      async (_, params) => {
        steps.push(params.operation);
        if (params.operation === "click") return result({ dispatchStatus: "sent" });
        return result({
          pageKind: "working",
          pageId: "copy",
          text: JSON.stringify(
            steps.length === 1
              ? { text: "First", controls: [{ role: "button", name: "Next", id: "start" }] }
              : {
                  text: "Done",
                  controls:
                    variant === "duplicate"
                      ? [busy, busy]
                      : [{ ...busy, ambiguous: variant === "ambiguous" }],
                  coverage: { matches: variant === "incomplete" ? 2 : 1 }
                }
          )
        });
      }
    );
    assert.equal(out.details.value?.text, "Done", out.details.error);
    assert.deepEqual(steps, ["observe", "click", "observe"], variant);
  }
});

test("Chrome backs off on a missing control and preserves the last observation and timeout", async (t) => {
  const vm = controller(t);
  let reads = 0;
  const out = await vm.execute(
    {
      code: `const p=cua.chrome.use("copy");
 const w=await p.waitFor({name:"Continue"},{timeoutMs:1500,allowTimeout:true});
 return [w.status,w.text,await p.click({name:"Continue"}).catch(e=>e.errorCode)];`
    },
    async (_, params) => {
      assert.equal(params.operation, "observe");
      return result({
        pageKind: "working",
        pageId: "copy",
        text: JSON.stringify({ text: "View " + ++reads, controls: [] })
      });
    }
  );
  assert.deepEqual(
    out.details.value,
    ["timeout", "View " + reads, "observation_required"],
    out.details.error
  );
  assert.ok(reads >= 2 && reads <= 8, reads);
  assert.equal(out.details.dispatchStatus, "not_sent");
});

test("Chrome checks a newly found control promptly through disabled and unchecked states", async (t) => {
  const vm = controller(t);
  let reads = 0;
  const out = await vm.execute(
    {
      code: `const p=cua.chrome.use("copy");
 const w=await p.waitFor({role:"checkbox",name:"Ready"},{checked:true,timeoutMs:1400});
 return [w.status,w.controls[0].id];`
    },
    async (_, params) => {
      assert.equal(params.operation, "observe");
      reads++;
      // The form arrives in stages. Only the last observation has a usable, checked control.
      const control = { name: "Ready", role: "checkbox", disabled: reads < 6, checked: reads >= 8 };
      if (!control.disabled) control.id = "choice-" + reads;
      return result({
        pageKind: "working",
        pageId: "copy",
        text: JSON.stringify({ controls: reads < 3 ? [] : [control] })
      });
    }
  );
  assert.deepEqual(out.details.value, ["condition_met", "choice-8"], out.details.error);
  assert.equal(out.details.dispatchStatus, "not_sent");
});

test("Chrome wait polls observations only, keeps ambiguity and refuses a dependent click", async (t) => {
  const vm = controller(t);
  let attempts = 0;
  const run = await vm.execute(
    {
      code: `const p=cua.chrome.use("p");
 const ambiguous=await p.find({name:"Save",limit:1});
 const cancelled=await p.click({name:"Save",exact:true}).catch(e=>e.errorCode);
 const wait=await p.waitFor({name:"Missing"},{timeoutMs:170,allowTimeout:true});
 return [ambiguous.count,cancelled,wait.status];`
    },
    async (_, p) => {
      assert.equal(p.operation, "observe");
      const found = p.query?.name === "Save";
      if (!found) attempts++;
      return result({
        ok: true,
        text: JSON.stringify({
          controls: found ? [{ id: "k", name: "Save" }] : [],
          coverage: { matches: found ? 2 : 0 }
        })
      });
    }
  );
  assert.deepEqual(run.details.value, [2, "ambiguous_target", "timeout"], run.details.error);
  assert.ok(attempts >= 2 && attempts <= 5, attempts);
  assert.equal(run.details.dispatchStatus, "not_sent");
});

test("a later input cannot consume the time reserved for an explicit condition or the cell's queue", async (t) => {
  const vm = controller(t);
  const trace = [];
  const dispatch = async (name) => {
    trace.push(name);
    if (name === "computer_observe") await delay(200);
    return result({ observationId: "o" });
  };
  const first = vm.execute(
    {
      code: `const win=cua.computer.use('a');await win.act({type:"activate"},{after:{kind:"condition",condition:{type:"accessibility_text",text:"ready",state:"present"},timeoutMs:2000}});`,
      timeoutMs: 1800
    },
    dispatch
  );
  const second = vm.execute({ code: "await cua.chrome.use('p').press('Enter')", timeoutMs: 80 }, dispatch);
  assert.equal((await first).details.errorCode, "budget_exhausted");
  const output = await second;
  assert.equal(output.details.errorCode, "budget_exhausted");
  assert.equal(output.details.dispatchStatus, "not_sent");
  assert.deepEqual(trace, ["computer_observe"]);
});

test("a scoped exact name can recover a later match but an ambiguous wait blocks dependent input", async (t) => {
  const vm = controller(t),
    trace = [];
  const dispatch = async (_, params) => {
    trace.push(params);
    if (params.operation !== "observe") return result({ ok: true, dispatchStatus: "sent" });
    const name = params.query?.name;
    const selected = name === "Later";
    return result({
      ok: true,
      pageKind: "working",
      pageId: "copy",
      text: JSON.stringify({
        coverage: { matches: selected ? 1 : 2 },
        controls: [{ id: selected ? "target" : "other", role: "button", name: selected ? "Later" : "Other" }]
      })
    });
  };
  const r = await vm.execute(
    {
      code: `const p=cua.chrome.use('copy');
    await p.observe();
    await p.click({name:"Later",exact:true});
    const wait=await p.waitFor({name:"Other"});
    const blocked=await p.press("Enter").catch(e=>e.errorCode);
    return [wait.status,blocked];`
    },
    dispatch
  );
  assert.deepEqual(r.details.value, ["ambiguous_target", "observation_required"], r.details.error);
  assert.deepEqual(
    trace.filter((p) => p.operation !== "observe"),
    [{ operation: "click", pageId: "copy", elementId: "target" }]
  );
});
