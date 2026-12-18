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
      "Async QuickJS. Use return for results, state for reuse. Batch and verify. Stop on mismatch. " +
      "const {pages}=await cua.chrome.list(). Use const p=state.page=cua.chrome.use(tab.pageId) or await cua.chrome.open(url). const {pageId,text,controls}=await p.observe() binds the copy. Read originals without prompts via await p.observe({target:'source'}), drafts via (await p.observe({target:'source',query:{read:'value',name}})).value. Use read:'selection' for selections. Omit target on copies. " +
      "Await p.waitFor(q,{checked,timeoutMs}), p.click(q,{desiredChecked,expectDownload}), p.fill(q,text), p.select(q,value), press, scroll, paste, show. Use q={role,name,exact:true}, exact:false for substrings, within or nth to narrow. Optional controls via (await p.find(q)).count. Discard old control IDs. Check valueMatchesInput, selectedOptions or check.status. After buttons await p.observe() in the same script. Return download.path unchanged. Outside JS use browse_workspace (mode 'read', Task-relative) or read (absolute). " +
      "Isolated const t=state.tab=await cua.browser.open(url) opens a new tab. t.getByRole/Label/Text/TestId. Reuse state.tab or cua.browser.use(pageId) via cua.browser.list(). Native const win=await cua.computer.select({pid,windowId,mode}), win.act/observe/wait. " +
      "Timeouts throw unless allowTimeout:true. vmReset clears state. Rebind and observe. Check dispatchStatus and requiresObservation. Verify sent/unknown input before retrying. No files, shell, Node or network. 64 MiB, 64 calls + 32 Chrome checks, 15 s default, 60 s max.",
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
