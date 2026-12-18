import { Type } from "typebox";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { CuaScriptController, type CuaScriptDispatcher } from "../../../dist/src/tools/cua-script.js";

export function registerCuaScriptTools(
  pi: ExtensionAPI,
  dispatcher: (
    name: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    ctx: ExtensionToolContext
  ) => ReturnType<CuaScriptDispatcher>
) {
  const controller = new CuaScriptController();
  pi.registerTool({
    name: "cua_script",
    label: "CUA JavaScript",
    description:
      "Async QuickJS. Use return for results. Save reusable handles in state. Batch related actions and checks. Stop on mismatch. " +
      "For Chrome use const {pages}=await cua.chrome.list(). Choose tab from pages. const p=state.page=cua.chrome.use(tab.pageId) (sync) or await cua.chrome.open(url). const {text,controls,pageId:copy}=await p.observe() binds a working copy. Reuse state.page in later scripts. Original text via await p.observe({target:'source'}) without per-tab prompts. Requested draft via (await p.observe({target:'source',query:{read:'value',name}})).value. Omit target on copies. Check selectedOptions. For selections use query:{read:'selection'}. " +
      "Await actions. For optional controls use (await p.find(q)).count. Use p.waitFor(q,{checked,timeoutMs}), p.click(q,{desiredChecked,expectDownload}), p.fill(q,text), p.select(q,value), press, scroll, paste, show. q={role,name,exact:true}, exact:false for substrings. Discard old control IDs. Narrow via nth or within. Check fill.valueMatchesInput and click check.status. After buttons await p.observe() in the same script. Verify results. Avoid sleeps. Return download.path unchanged. Outside JS use browse_workspace (mode 'read', Task-relative path) or read (absolute path). " +
      "Isolate via await cua.browser.open(url), getByRole/Label/Text/TestId. const win=await cua.computer.select({pid,windowId,mode}), win.act/observe/wait. " +
      "Timeouts throw unless allowTimeout:true. Check wait status. On vmReset state is empty. Rebind a known pageId and observe. List if missing or stale. Check calls, dispatchStatus and requiresObservation. Never replay sent or unknown input. No shell, files, Node or network. 64 MiB, 64 calls + 32 Chrome checks, 15 s default, 60 s max.",
    parameters: Type.Object(
      {
        code: Type.String({ maxLength: 65536 }),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 60000 }))
      },
      { additionalProperties: false }
    ),
    async execute(_id, params, signal, _update, ctx) {
      return controller.execute(
        params,
        (name, body, innerSignal) => dispatcher(name, body, innerSignal, ctx),
        signal
      );
    }
  });
  pi.registerTool({
    name: "cua_reset",
    label: "Reset CUA JavaScript",
    description:
      "Cancel the current CUA cell and discard persistent JavaScript state and pending callbacks. Does not restore human desktop authorization or reset backend browser/desktop ownership. Rebind live windows/tabs before continuing.",
    parameters: Type.Object({}),
    async execute() {
      await controller.reset();
      const details = { vmReset: true };
      return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
    }
  });
  return controller;
}
