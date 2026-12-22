import assert from "node:assert/strict";
import { test } from "node:test";
import { CuaScriptController } from "../dist/src/tools/cua-script.js";
import { computerPreview } from "../dist/src/kit/session/computer-preview.js";

function controller(t) {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  return vm;
}

test("a rebound source read follows only one link and preserves uncertain input on the copy", async (t) => {
  const vm = controller(t);
  const trace = [];
  const result = await vm.execute(
    {
      code: `const p=cua.chrome.use("working");
        await p.press("Enter").catch(()=>{});
        const source=await p.observe({target:"source"});
        const blocked=await p.press("Enter").catch(e=>e.errorCode);
        const stale=await cua.chrome.use("gone").observe({target:"source"}).catch(e=>e.errorCode);
        return [p.pageId,source.pageId,blocked,stale];`
    },
    async (_, { operation, pageId, target }) => {
      trace.push([operation, pageId]);
      if (operation === "press")
        return {
          content: [],
          isError: true,
          details: { dispatchStatus: "unknown", requiresObservation: true }
        };
      assert.equal(target, "source");
      if (pageId === "original")
        return { content: [], details: { pageId, pageKind: "source", text: '{"text":"A"}' } };
      return {
        content: [],
        isError: true,
        details: {
          errorCode: "source_required",
          dispatchStatus: "not_sent",
          sourcePageId: pageId === "gone" ? "stale" : "original"
        }
      };
    }
  );
  assert.deepEqual(result.details.value, ["working", "original", "observation_required", "source_required"]);
  assert.deepEqual(trace, [
    ["press", "working"],
    ["observe", "working"],
    ["observe", "original"],
    ["observe", "gone"],
    ["observe", "stale"]
  ]);
});

test("a missing Chrome pageId fails at use and can be corrected without listing twice", async (t) => {
  const vm = controller(t);
  const trace = [];
  const result = await vm.execute(
    {
      code: `const {pages:[tab]}=await cua.chrome.list();
        const failures=[];
        for(const value of [tab.id,null,"  ",{},42]){
          try{cua.chrome.use(value)}catch(e){failures.push([e.errorCode,e.message])}
        }
        const p=state.page=cua.chrome.use(tab.pageId);
        const o=await p.observe();
        return {failures,copy:o.pageId,sync:p===(await p)}`
    },
    async (_, params) => {
      trace.push(params);
      const details =
        params.operation === "list"
          ? { pages: [{ pageId: "source", title: "Research" }] }
          : { pageId: "copy", pageKind: "working", sourcePageId: "source", text: '{"controls":[]}' };
      return { content: [], details };
    }
  );
  const { copy, sync, failures } = result.details.value;
  assert.equal(failures.length, 5);
  for (const [code, message] of failures) {
    assert.equal(code, "invalid_argument");
    assert.match(message, /use\(.*\.pageId\)/);
  }
  assert.equal(sync, true);
  assert.equal(copy, "copy");
  assert.deepEqual(trace, [{ operation: "list" }, { operation: "observe", pageId: "source" }]);
  assert.equal(result.details.vmReset, false);
});

const back = { role: "button", name: "Back to inbox", id: "old-control" };
const view = (pageId, controls, extra = {}) => ({
  content: [],
  details: {
    pageId,
    pageKind: "working",
    dispatchStatus: "not_sent",
    text: JSON.stringify({
      text: "private body",
      coverage: { scope: "document", matches: controls.length },
      controls,
      ...extra
    })
  }
});
const missing = 'await state.a.click({role:"button",name:"Missing",exact:true})';

test("a duplicate wait can be narrowed by a fresh container lookup without reusing the old button", async (t) => {
  const vm = controller(t);
  const trace = [];
  const rpc = async (_, params) => {
    trace.push(params);
    if (params.operation === "observe")
      return view(
        "A",
        params.query?.within
          ? [{ ...back, id: "fresh", row: "B" }]
          : [
              { ...back, row: "A" },
              { ...back, id: "other", row: "B" }
            ]
      );
    return { content: [], details: { dispatchStatus: "sent" } };
  };
  const out = await vm.execute(
    {
      code: `const p=cua.chrome.use("A"),q={role:"button",name:"Back to inbox"},within={role:"row",name:"B"};
      const w=await p.waitFor(q);
      const denied=[];
      for(const t of ["other",q,{...q,within,name:"Delete"},{...q,within,nth:0}])
        denied.push(await p.click(t).catch(e=>e.errorCode));
      const clicked=await p.click({...q,within});
      await p.waitFor(q,{checked:true});
      denied.push(await p.click({...q,within}).catch(e=>e.errorCode));
      return [w.status,clicked.dispatchStatus,denied];`
    },
    rpc
  );
  assert.deepEqual(
    out.details.value,
    ["ambiguous_target", "sent", Array(5).fill("observation_required")],
    out.details.error
  );
  assert.deepEqual(
    trace.map((c) => c.operation),
    ["observe", "observe", "click", "observe"]
  );
  assert.deepEqual(trace[1].query.within, { role: "row", name: "B" });
  assert.equal(trace[2].elementId, "fresh");
});

test("a Chrome wait timeout reports the same observation requirement as the live handle", async (t) => {
  const vm = controller(t);
  const trace = [];
  const rpc = async (_, params) => {
    trace.push(params.operation);
    if (params.operation === "observe") return view("A", params.query?.name === "Later" ? [] : [back]);
    return { content: [], details: { dispatchStatus: "sent" } };
  };
  const failed = await vm.execute(
    {
      code: 'const p=cua.chrome.use("A");await p.waitFor({name:"Later"},{timeoutMs:30});await p.click("stale")'
    },
    rpc
  );
  const tolerant = await vm.execute(
    {
      code: 'const p=state.p=cua.chrome.use("A");const w=await p.waitFor({name:"Later"},{timeoutMs:30,allowTimeout:true});return [w.status,w.requiresObservation,await p.click("stale").catch(e=>e.errorCode)]'
    },
    rpc
  );
  assert.ok(trace.every((op) => op === "observe"));
  assert.equal(failed.details.errorCode, "wait_timeout");
  assert.equal(failed.details.dispatchStatus, "not_sent");
  assert.equal(failed.details.requiresObservation, true);
  assert.match(failed.details.nextStep, /observe/i);
  assert.equal(tolerant.details.vmReset, false);
  assert.deepEqual(tolerant.details.value, ["timeout", true, "observation_required"]);
  const resumed = await vm.execute(
    {
      code: 'const p=state.p;await p.observe();return (await p.click({name:"Back to inbox",exact:true})).dispatchStatus'
    },
    rpc
  );
  assert.equal(resumed.details.value, "sent");
  assert.equal(trace.filter((op) => op === "click").length, 1);
});

test("a miss uses the failed working view even when the last host call read another tab", async (t) => {
  const vm = controller(t);
  const calls = [];
  const dispatch = async (_, args) => {
    calls.push(args.pageId);
    assert.equal(args.operation, "observe");
    if (args.pageId === "B") return view("B", [{ ...back, name: "Other tab" }]);
    return view("A", [
      back,
      { ...back, name: "Private row", row: "customer" },
      { ...back, name: "Inactive", disabled: true },
      { ...back, name: "Duplicate", ambiguous: true },
      { ...back, role: "textbox", name: "Notes", value: "draft" },
      { ...back, role: "link", name: "Index" }
    ]);
  };
  const start = await vm.execute(
    {
      code: 'state.a=cua.chrome.use("original");const o=await state.a.observe();o.controls[0].name="edited";return o.pageId'
    },
    dispatch
  );
  assert.equal(start.details.value, "A");
  const failed = await vm.execute({ code: `await cua.chrome.use("B").observe();${missing}` }, dispatch);
  const d = failed.details;
  assert.equal(d.errorCode, "element_not_found");
  assert.equal(d.vmReset, true);
  assert.equal(d.dispatchStatus, "not_sent");
  assert.equal(d.requiresObservation, false);
  assert.deepEqual(calls, ["original", "B"]);
  assert.equal(d.calls[0].pageId, "B");
  assert.equal(d.recovery.pageId, "A");
  assert.equal(d.recovery.pageKind, "working");
  assert.equal(d.recovery.scope, "document");
  assert.deepEqual(d.recovery.controls, [
    { role: "button", name: back.name },
    { role: "link", name: "Index" }
  ]);
  assert.doesNotMatch(
    JSON.stringify(d.recovery),
    /edited|Private|Inactive|Duplicate|draft|old-control|private body|Other tab/
  );
  assert.match(d.nextStep, /observe/i);
  const preview = computerPreview("cua_script", d, "test-output");
  assert.equal(JSON.parse(preview.split("\n")[0]).recovery.pageId, "A");
  assert.doesNotMatch(preview, /Back to inbox|Index|old-control|private body/);
  const resumed = await vm.execute(
    {
      code: `return [typeof state.a,(await cua.chrome.use(${JSON.stringify(d.recovery.pageId)}).observe()).pageId]`
    },
    dispatch
  );
  assert.deepEqual(resumed.details.value, ["undefined", "A"]);
});

test("Chrome matches the requested row and control ID even when only one other control is visible", async (t) => {
  const vm = controller(t);
  const single = { role: "button", name: "Open", row: "North", id: "one" };
  const pair = [single, { ...single, row: "South Branch", id: "two" }];
  const sent = [];
  const dispatch = async (_, params) => {
    if (params.operation === "observe") return view("page", params.query ? [single] : pair);
    sent.push(params.elementId);
    return { content: [], details: { dispatchStatus: "sent" } };
  };
  const d = await vm.execute(
    {
      code: `const p=cua.chrome.use("page");
      await p.observe({query:{name:"Open"}});
      const outcomes=[];
      for(const t of [{name:"Open",row:"South Branch"}, {id:"old"}, {elementId:"old"}, {name:"Open",id:"old"}, {name:undefined}, {text:"Other"}, {query:{}}, {scope:"document"}, {id:"one",elementId:"two"}]){
        try {await p.click(t);outcomes.push("sent")}catch(e){outcomes.push(e.dispatchStatus)}
      }
      await p.observe();
      await p.click({name:"Open",row:"South  Branch"});
      const next = await p.observe();
      await p.click(next.controls[1]);
      await p.observe();
      await p.click({elementId:"one"});
      return outcomes;`
    },
    dispatch
  );
  assert.deepEqual(d.details.value, Array(9).fill("not_sent"), d.details.error);
  assert.deepEqual(sent, ["two", "two", "one"]);
});

test("Chrome keeps the current view when a cursor conflicts with an option or has expired", async (t) => {
  const vm = controller(t);
  const trace = [];
  const result = await vm.execute(
    {
      code: `const p=cua.chrome.use("page");
      const initial=await p.observe();
      const rejected=[];
      for(const options of [
        {cursor:"a",cursorKind:"detail"}, {cursor:"b",target:"source"},
        {cursor:"c",query:{read:"regionList"}}, {cursor:"d",groupName:"named"},
        {cursor:"e",frameRef:"f"}, {refs:true}, {frameRef:"f"}, {cursor:"expired"}
      ]) rejected.push(await p.observe(options).catch(e=>[e.errorCode,e.dispatchStatus]));
      const kept=p.snapshot===initial && !p.requiresObservation;
      await p.click(initial.controls[0]);
      return [kept,rejected];`
    },
    async (_, params) => {
      trace.push(params);
      if (params.cursor)
        return {
          content: [],
          isError: true,
          details: { errorCode: "stale_cursor", dispatchStatus: "not_sent", requiresObservation: true }
        };
      if (params.operation === "observe") return view("page", [{ role: "button", name: "Read", id: "read" }]);
      return { content: [], details: { dispatchStatus: "sent" } };
    }
  );
  assert.deepEqual(
    result.details.value,
    [true, [...Array(7).fill(["invalid_argument", "not_sent"]), ["stale_cursor", "not_sent"]]],
    result.details.error
  );
  assert.deepEqual(trace, [
    { pageId: "page", operation: "observe" },
    { pageId: "page", operation: "observe", cursor: "expired" },
    { pageId: "page", operation: "click", elementId: "read" }
  ]);
});

test("Chrome click honors inline options and rejects a lossy or conflicting target before input", async (t) => {
  const vm = controller(t);
  const sent = [];
  const result = await vm.execute(
    {
      code: `const p=cua.chrome.use("page");
      const o=await p.observe();
      const blocked=[];
      for(const [target,options] of [
        [{role:"button",text:"Cancel"}],
        [{role:"button",name:undefined}],
        [{role:"button",query:{name:"Send",within:{role:"row",name:"One"}},within:{role:"row",name:"Two"}}],
        [{name:"News",desiredChecked:true},{desiredChecked:false}],
        [{name:"News"},{checked:true}],
        [{id:o.controls[1].id,checked:true}],
        [{name:"News",desiredChecked:undefined}]
      ]) blocked.push(await p.click(target,options).catch(e=>[e.errorCode,e.dispatchStatus]));
      await p.click(o.controls[1],{desiredChecked:true});
      await p.click(Object.freeze({name:"News",desiredChecked:false}),{desiredChecked:false});
      await p.click({role:"button",button:"right"});
      await p.click({role:"button"},{double:true});
      return blocked;`
    },
    async (_, params) => {
      if (params.operation === "observe")
        return view("page", [
          { role: "button", name: "Send", id: "send" },
          { role: "checkbox", name: "News", checked: true, tag: "input", type: "checkbox", id: "news" }
        ]);
      sent.push(params);
      return { content: [], details: { dispatchStatus: "sent" } };
    }
  );
  assert.deepEqual(
    result.details.value,
    Array(7).fill(["invalid_argument", "not_sent"]),
    result.details.error
  );
  assert.deepEqual(sent, [
    { pageId: "page", operation: "click", elementId: "news", desiredChecked: true },
    { pageId: "page", operation: "click", elementId: "news", desiredChecked: false },
    { pageId: "page", operation: "click", elementId: "send", button: "right" },
    { pageId: "page", operation: "click", elementId: "send", double: true }
  ]);
});

test("Chrome paste, press and scroll never fall back to focus when a target was supplied", async (t) => {
  const vm = controller(t);
  const sent = [];
  const result = await vm.execute(
    {
      code: `const p=cua.chrome.use("page");
      const o=await p.observe();
      const blocked=[];
      for(const act of [
        ()=>p.paste("x",{target:o.controls.find(c=>c.name==="Missing")}),
        ()=>p.press("Enter",{name:"Missing"}),
        ()=>p.press("Enter",{name:"Notes",target:{name:"Other"}}),
        ()=>p.scroll("down",{text:"Other"}),
        ()=>p.paste("x",{elementId:undefined}),
        ()=>p.press("Enter",o.controls.find(c=>c.name==="Missing")),
        ()=>p.paste("x",{target:null})
      ]) blocked.push(await act().catch(e=>e.dispatchStatus));
      await p.press("Enter",{name:"Notes",repeat:2});
      await p.paste("text",{target:{name:"Notes"},enter:true});
      await p.scroll("up",{elementId:"second",amount:5});
      await p.paste("focused");
      await p.press("Tab",{repeat:3});
      await p.scroll("down");
      return blocked;`
    },
    async (_, params) => {
      if (params.operation === "observe")
        return view("page", [
          { role: "textbox", name: "Other", focused: true, id: "first" },
          { role: "textbox", name: "Notes", id: "second" }
        ]);
      sent.push(params);
      return { content: [], details: { dispatchStatus: "sent" } };
    }
  );
  assert.deepEqual(result.details.value, Array(7).fill("not_sent"), result.details.error);
  assert.deepEqual(sent, [
    { pageId: "page", operation: "press", keys: "Enter", elementId: "second", repeat: 2 },
    { pageId: "page", operation: "paste", text: "text", elementId: "second", enter: true },
    { pageId: "page", operation: "scroll", direction: "up", elementId: "second", amount: 5 },
    { pageId: "page", operation: "paste", text: "focused" },
    { pageId: "page", operation: "press", keys: "Tab", repeat: 3 },
    { pageId: "page", operation: "scroll", direction: "down" }
  ]);
});

test("Chrome find and waitFor keep the same complete row for reads and the next input", async (t) => {
  const vm = controller(t);
  const sent = [],
    queries = [];
  const controls = ["North", "South Bay"].map((row, i) => ({
    row,
    role: "button",
    name: "Open",
    id: "b" + i
  }));
  const result = await vm.execute(
    {
      code: `const p=cua.chrome.use("page");
        const q=Object.freeze({role:"button", name:"Open", row:"South  Bay"});
        const found=await p.find(q);
        const missing=await p.find({...q,row:"South"});
        const wait=await p.waitFor(q);
        await p.click({nth:0});
        return [found.count,found.controls.map(c=>c.row),missing.count,wait.status,wait.controls[0].row,q.row]`
    },
    async (_, params) => {
      if (params.operation === "observe") {
        queries.push(params.query);
        return view("page", controls);
      }
      sent.push(params.elementId);
      return { content: [], details: { dispatchStatus: "sent" } };
    }
  );
  assert.deepEqual(
    result.details.value,
    [1, ["South Bay"], 0, "condition_met", "South Bay", "South  Bay"],
    result.details.error
  );
  assert.deepEqual(queries, Array(3).fill({ role: "button", name: "Open" }));
  assert.deepEqual(sent, ["b1"]);
});

test("Chrome row lookup stops on incomplete coverage and never uses a different row as a fallback", async (t) => {
  const vm = controller(t);
  const rpc = [];
  const rows = [
    [{ name: "Open", row: "North", id: "n" }],
    [{ name: "Open", row: "North", id: "n" }],
    [{ name: "Next", row: "South", id: "s" }],
    [{ name: "Open", row: "North", id: "n", ambiguous: true }]
  ];
  const result = await vm.execute(
    {
      code: `const p=cua.chrome.use("page");
      const q={name:"Open",row:"North"};
      const results=[];
      for(const bad of [{...q,row:" "},{...q,read:"value"}])
        results.push(await p.find(bad).catch(e=>e.errorCode));
      results.push(await p.find({...q,limit:1}).catch(e=>e.errorCode));
      results.push(await p.press("Enter").catch(e=>e.errorCode));
      await p.find(q);
      results.push(await p.click({name:"Next",exact:true}).catch(e=>e.dispatchStatus));
      results.push((await p.waitFor(q)).status);
      results.push(await p.click("n").catch(e=>e.errorCode));
      return results;`
    },
    async (_, params) => {
      rpc.push(params.operation);
      if (params.operation !== "observe") return { content: [], details: { dispatchStatus: "sent" } };
      const controls = rows.shift();
      return view(
        "page",
        controls,
        params.query.limit ? { coverage: { scope: "document", matches: 2 } } : {}
      );
    }
  );
  assert.deepEqual(
    result.details.value,
    [
      "invalid_argument",
      "invalid_argument",
      "ambiguous_target",
      "observation_required",
      "not_sent",
      "ambiguous_target",
      "observation_required"
    ],
    result.details.error
  );
  assert.deepEqual(rpc, Array(4).fill("observe"));
});

test("Chrome waits accept inline options without passing them to the browser or rewriting the query", async (t) => {
  const vm = controller(t);
  const queries = [];
  const result = await vm.execute(
    {
      code: `const p=cua.chrome.use("page");
      const q=Object.freeze({role:"checkbox",name:"Watch",checked:true,timeoutMs:20,allowTimeout:true});
      const a=await p.waitFor(q);
      const b=await p.waitFor(q,{checked:false,timeoutMs:2000});
      return [a.status,a.requiresObservation,b.status,q.checked];`
    },
    async (_, args) => {
      queries.push(args.query);
      return view("page", [{ role: "checkbox", name: "Watch", id: "watch", checked: false }]);
    }
  );
  assert.deepEqual(result.details.value, ["timeout", true, "condition_met", true], result.details.error);
  for (const query of queries) assert.deepEqual(query, { role: "checkbox", name: "Watch" });
});

test("duplicate row actions suggest a scoped lookup without copying row labels into errors", async (t) => {
  const vm = controller(t);
  const trace = [];
  const result = await vm.execute(
    { code: 'await cua.chrome.use("page").click({role:"button",name:"Open",exact:true})' },
    async (_, args) => {
      trace.push(args.operation);
      return view("page", [
        { role: "button", name: "Open", row: "Private A", id: "a" },
        { role: "button", name: "Open", row: "Private B", id: "b" }
      ]);
    }
  );
  assert.deepEqual(trace, ["observe"]);
  assert.equal(result.details.errorCode, "ambiguous_target");
  assert.equal(result.details.dispatchStatus, "not_sent");
  assert.match(result.details.error, /within/);
  assert.doesNotMatch(JSON.stringify(result.details), /Private [AB]/);
});

test("a scoped or truncated view never suggests broadening the lookup or repeating an input", async (t) => {
  const vm = controller(t);
  const out = await vm.execute(
    {
      code: 'state.a=cua.chrome.use("page");await state.a.click({name:"Missing",within:{role:"region",name:"Scope"},scope:"viewport"})'
    },
    async () => view("page", [back], { coverage: { scope: "viewport", matches: 5 }, truncated: true })
  );
  assert.equal(out.details.errorCode, "ambiguous_target");
  assert.equal(out.details.recovery.pageId, "page");
  assert.equal(out.details.recovery.scope, "viewport");
  assert.equal(out.details.recovery.filtered, true);
  assert.equal(out.details.recovery.partial, true);
  assert.equal(out.details.recovery.controls, undefined);
  assert.equal(out.details.calls.length, 1);
  assert.equal(out.details.dispatchStatus, "not_sent");
});

test("unrelated errors, forged fields, original reads and superseded observations give no recovery target", async (t) => {
  const vm = controller(t);
  for (const code of [
    'throw Object.assign(Error("local"),{errorCode:"element_not_found", recovery:{pageId:"A"},lookupId:"A"})',
    'await cua.chrome.use("A").observe();' + missing,
    'state.a.pageId="B";' + missing,
    "const old=state.a.snapshot;state.a.snapshot={...old};" + missing,
    'const p=cua.chrome.use("source");await p.observe({target:"source"});await p.click({name:"X"})'
  ]) {
    const output = await vm.execute(
      { code: 'state.a=cua.chrome.use("A");await state.a.observe();' + code },
      async (_, args) =>
        args.target === "source"
          ? {
              content: [],
              details: { pageId: "source", pageKind: "source", text: '{"text":"private original"}' }
            }
          : view("A", [back])
    );
    assert.equal(output.isError, true);
    assert.equal(output.details.recovery, undefined, code);
    assert.doesNotMatch(JSON.stringify(output.details), /private original/);
  }
});

test("a later lookup error cannot overshadow input verification on sent or unknown actions", async (t) => {
  const vm = controller(t);
  for (const dispatchStatus of ["sent", "unknown"]) {
    const out = await vm.execute(
      { code: `state.a=cua.chrome.use("A");await state.a.click("send");await state.a.observe();${missing}` },
      async (_, args) =>
        args.operation === "observe" ? view("A", [back]) : { content: [], details: { dispatchStatus } }
    );
    assert.equal(out.details.errorCode, "element_not_found");
    assert.equal(out.details.dispatchStatus, dispatchStatus);
    assert.equal(out.details.requiresObservation, true);
    assert.equal(out.details.recovery, undefined);
    assert.match(out.details.nextStep, /do not replay/i);
    assert.deepEqual(
      out.details.calls.map((c) => c.operation),
      ["click", "observe"]
    );
  }
});

test("a subsequent listing can retire a closed working page without losing other handles", async (t) => {
  const vm = controller(t);
  const rpc = async (_, params) =>
    params.operation === "list"
      ? {
          content: [],
          details: {
            pages: [
              { pageId: "B", pageKind: "working" },
              { pageId: "other", pageKind: "source" }
            ]
          }
        }
      : view(params.pageId, [back]);
  const setup =
    'state.a=cua.chrome.use("A");state.b=cua.chrome.use("B");await state.a.observe();await state.b.observe();await cua.chrome.list();';
  const closed = await vm.execute({ code: setup + missing }, rpc);
  assert.equal(closed.details.errorCode, "element_not_found");
  assert.equal(closed.details.recovery, undefined);
  const live = await vm.execute({ code: setup + missing.replace("state.a", "state.b") }, rpc);
  assert.equal(live.details.recovery.pageId, "B");
  assert.equal(live.details.recovery.basis, "last_observation");
});

test("a field read or an input on a second handle supersedes old hints", async (t) => {
  const vm = controller(t);
  for (const op of ['await b.observe({query:{read:"value",name:"Draft"}})', 'await b.click("send")']) {
    const rpc = async (_, params) => {
      if (params.operation === "click")
        return { content: [], details: { dispatchStatus: "sent", pageId: "A", pageKind: "working" } };
      return view("A", [back], params.query ? { value: "private draft" } : {});
    };
    const first = await vm.execute(
      {
        code:
          'state.a=cua.chrome.use("A");await state.a.observe();const b=cua.chrome.use("A");' +
          op +
          ";return true"
      },
      rpc
    );
    assert.equal(first.details.value, true);
    const fail = await vm.execute({ code: missing }, rpc);
    assert.equal(fail.details.errorCode, "element_not_found");
    assert.equal(fail.details.recovery, undefined);
    assert.doesNotMatch(JSON.stringify(fail.details), /private draft|Back to inbox/);
  }
});
