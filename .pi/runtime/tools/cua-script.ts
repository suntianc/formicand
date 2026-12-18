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
      "Run bounded async JavaScript in QuickJS with the active CUA tools. Await every operation. Only state persists. state.win = await cua.computer.select({pid,windowId,mode}) includes the first observation. Use win.act(action,{after}), win.wait, win.observe, cua.computer.status({requestId}). state.tab = await cua.browser.open(url) supports getByRole/Label/Text/TestId, nth and frame. state.page = cua.chrome.use(pageId) or await cua.chrome.open(url). Use page.observe({query,target,cursor}), find(query), waitFor(query,{checked,timeoutMs}), click(idOrTarget,{desiredChecked,expectDownload}), fill, select, press, scroll, paste and show. Targets accept name, role, exact, nth or within. Ordinary observe binds a working copy. To read the original use target='source' with an explicit query and no per-tab confirmation. Use aria or controls for text models. wait/waitFor throw on timeout unless allowTimeout:true. No shell, filesystem, Node or network APIs. 64 MiB, 64 calls, 15 s default, 60 s max including queue time. Uncaught errors reset state. Check calls and dispatchStatus, never replay sent or unknown input. Returns up to four images.",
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
