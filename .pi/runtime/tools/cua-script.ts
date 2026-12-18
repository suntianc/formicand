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
      "Run async QuickJS with active CUA tools. Batch known steps into one script. For a form, combine several field updates, their checks and the authorized save in one call. Await each input and stop on a failed check. Keep handles on state. " +
      "Signed-in Chrome: start with await cua.chrome.list() for existing tabs. Use const page = state.page = cua.chrome.use(pageId) or await cua.chrome.open(url). const {text, controls} = await page.observe() binds a working copy. On an original ID use page.observe({target:'source',query}) with {read:'text'}, {read:'selection'} or {read:'value',name}. No per-tab confirmation. " +
      "Use page.find(query), page.waitFor({role,name},{checked,timeoutMs}), click(idOrTarget,{desiredChecked,expectDownload}), fill(target,text), select(target,value), press, scroll, paste and show. Check valueMatchesInput on the fill result and check.status on a guarded click result. Name targets refresh after input. Use name, role, exact, nth or within. Prefer a visible condition over page.wait(ms). " +
      "Isolated browser: state.tab = await cua.browser.open(url), then getByRole/Label/Text/TestId, nth or frame. Native windows (computer group only): state.win = await cua.computer.select({pid,windowId,mode}) includes the first observation. Use win.act(action,{after}), win.wait(condition), win.observe, cua.computer.status({requestId}). " +
      "Condition timeouts throw unless allowTimeout:true. Uncaught errors reset state. Check calls and dispatchStatus before continuing. Never replay sent or unknown input. No shell, files, Node or network. 64 MiB, 64 calls including timers, 15 s default, 60 s max including queue time. Up to four images.",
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
