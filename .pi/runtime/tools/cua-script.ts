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
      "Async QuickJS. Use return. Batch, verify, stop on mismatch. " +
      "const {pages}=await cua.chrome.list(). const p=state.page=cua.chrome.use(tab.pageId) or await cua.chrome.open(url). await p.observe() binds the working copy. For originals use await p.observe({target:'source'}). Add query {read:'selection'} or {read:'value',name} for selected text or drafts. On copies omit target. Read a table row with {read:'region',keyColumn,name}. Find regions with {read:'regionList',role,name} then {read:'region',regionRef}. Pass cursor alone. " +
      "Await p.waitFor(q,{checked,timeoutMs}), p.click(q,{desiredChecked,expectDownload}), p.fill(q,text), p.select(q,value), press, scroll, paste, show. q={role,name}, exact:false for substrings, within or nth to narrow. Check (await p.find(q)).count, valueMatchesInput, selectedOptions or check.status. After buttons await p.observe() in the same script. Return download.path unchanged. Outside JS use browse_workspace (mode 'read') or read (absolute). " +
      "Isolated const t=state.tab=await cua.browser.open(url). Reuse state.tab or cua.browser.use(pageId) from cua.browser.list(). t.getByRole/Label/Text/TestId. Native const win=await cua.computer.select({pid,windowId,mode}), win.act/observe/wait. " +
      "Timeouts throw unless allowTimeout:true. vmReset clears state. Rebind and observe. Check dispatchStatus and targetCheck. On requiresObservation call t.observe(). Verify uncertain input without replay. No files, shell, Node or network. 64 MiB, 64 calls + 32 Chrome checks, 15 s default, 60 s max.",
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
