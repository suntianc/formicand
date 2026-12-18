import assert from "node:assert/strict";
import { test } from "node:test";
import { CuaScriptController } from "../dist/src/tools/cua-script.js";

function controller(t) {
  const vm = new CuaScriptController();
  t.after(() => vm.dispose());
  return vm;
}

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
