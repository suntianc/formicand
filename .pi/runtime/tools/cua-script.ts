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
      "Async QuickJS. Use return for results. Only state persists. Batch fields, checks and authorized save. Await actions. Stop on mismatch. " +
      "const {pages}=await cua.chrome.list(). const p=state.page=cua.chrome.use(pageId) (sync) or await cua.chrome.open(url). const {text,controls}=await p.observe() binds a working copy. Original text via p.observe({target:'source'}) without screenshots or per-tab prompts. Requested drafts only via (await p.observe({target:'source',query:{read:'value',name}})).value. Omit target on copies. Check selectedOptions. Use query:{read:'selection'} on originals. " +
      "p.find(q), p.waitFor(q,{checked,timeoutMs}), p.click(q,{desiredChecked,expectDownload}), p.fill(q,text), p.select(q,value), press, scroll, paste, show. Use q={role,name,exact:true} across inputs (IDs expire, narrow via nth or within), exact:false for substrings. Check fill.valueMatchesInput and click check.status. After button clicks await p.observe() in the same script. Check results. Avoid sleeps. Wait for one match. Return download.path unchanged. Outside JS use browse_workspace (mode 'read', Task-relative path) or read (absolute path). " +
      "Isolate via await cua.browser.open(url), getByRole/Label/Text/TestId. Bind const win=await cua.computer.select({pid,windowId,mode}), win.act/observe/wait. " +
      "Waits throw unless allowTimeout:true. Uncaught errors reset state. Re-list and rebind on vmReset. Check calls and dispatchStatus. Never replay sent or unknown input. No shell, files, Node or network. 64 MiB, 64 calls, 15 s default, 60 s max.",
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
