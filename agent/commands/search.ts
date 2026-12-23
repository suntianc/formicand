import { RequestInputError } from "../../src/kit/request-input-error.js";
import type { SearchServiceStatus } from "../../src/kit/web/search-settings.js";
import {
  isSearchServiceId,
  restWords,
  SEARCH_SERVICE_IDS,
  type SearchServiceId
} from "../../src/kit/web/search-services.js";
import type { CommandContext } from "./context.js";
import { UsageError, type Words } from "./usage.js";

export interface SearchStatus {
  enabled: boolean;
  managedByEnvironment: boolean;
  services: SearchServiceStatus[];
}

type Change = { enabled?: boolean; apiKey?: string; clearApiKey?: true; reuseModelKey?: boolean };

function stateOf(service: SearchServiceStatus): string {
  if (service.resting) return restWords(service.resting.reason, service.hasKey);
  if (service.reuseModelKey && service.modelKeyAvailable && !service.hasKey) return "用模型的 Key";
  if (service.hasKey) return "已填 Key";
  return service.keyless ? "不用 Key" : `要 Key：${service.keyUrl}`;
}

export function searchLines({ enabled, managedByEnvironment, services }: SearchStatus): string[] {
  return [
    `联网搜索：${enabled ? "开" : "关"}${managedByEnvironment ? "（用哪几家由启动环境指定）" : ""}`,
    ...services.map(
      (service, index) =>
        `  ${String(index + 1)}  ${service.enabled ? "●" : "○"} ${service.label}（${service.id}）  ${stateOf(service)}`
    )
  ];
}

const save = (ctx: CommandContext, body: { enabled?: boolean; services?: Record<string, Change> }) =>
  ctx.settings<SearchStatus>("/search", "PUT", body);

/** Turning one on; DeepSeek can search with the model's own key, when the owner lets it. */
async function turnedOn(ctx: CommandContext, service: SearchServiceStatus): Promise<Change> {
  if (service.hasKey || service.keyless) return { enabled: true };
  const reuseModelKey =
    service.modelKeyAvailable === true &&
    (await ctx.prompt.yes(`${service.label} 用模型的 Key 来搜索吗？`, true));
  if (reuseModelKey) return { enabled: true, reuseModelKey };
  const apiKey = await ctx.prompt.line(`${service.label} 的 Key（输入时不显示，${service.keyUrl}）：`, {
    hidden: true
  });
  return {
    enabled: true,
    ...(service.modelKeyAvailable ? { reuseModelKey } : {}),
    ...(apiKey ? { apiKey } : {})
  };
}

/** Show the services and take changes one at a time until the owner is done. */
export async function askSearch(ctx: CommandContext) {
  let status = await ctx.settings<SearchStatus>("/search");
  for (;;) {
    ctx.print(searchLines(status).join("\n"));
    if (status.managedByEnvironment) return;
    const said = await ctx.prompt.line(
      `输入编号启用或停用，k 加编号填 Key（如 k2），0 ${status.enabled ? "关掉" : "打开"}联网搜索，回车完成：`
    );
    if (!said) return;
    const [, key, digits] = /^(k)?(\d+)$/i.exec(said) ?? [];
    const service = digits ? status.services[Number(digits) - 1] : undefined;
    try {
      if (digits === "0" && !key) status = await save(ctx, { enabled: !status.enabled });
      else if (!service) ctx.print("没有这个编号。");
      else if (key) {
        const apiKey = await ctx.prompt.line(`${service.label} 的 Key（输入时不显示，回车不改）：`, {
          hidden: true
        });
        if (apiKey) status = await save(ctx, { services: { [service.id]: { apiKey } } });
      } else {
        const change = service.enabled ? { enabled: false } : await turnedOn(ctx, service);
        status = await save(ctx, { services: { [service.id]: change } });
      }
    } catch (error) {
      if (!(error instanceof RequestInputError) || ctx.prompt.left) throw error;
      ctx.print(error.message);
    }
  }
}

function serviceIds(names: string[]): SearchServiceId[] {
  return names.map((name) => {
    if (!isSearchServiceId(name))
      throw new RequestInputError(`没有叫 ${name} 的搜索服务，可以是 ${SEARCH_SERVICE_IDS.join("、")}`);
    return name;
  });
}

async function setKey(ctx: CommandContext, args: string[]): Promise<SearchStatus> {
  const clear = args.includes("--clear");
  const ids: [SearchServiceId?, ...SearchServiceId[]] = serviceIds(args.filter((arg) => arg !== "--clear"));
  const [id, ...extra] = ids;
  if (!id || extra.length) throw new UsageError("search");
  if (clear) return save(ctx, { services: { [id]: { clearApiKey: true } } });
  const apiKey = (await ctx.secret(`${id} 的 Key（输入时不显示）：`)).trim();
  if (!apiKey) throw new RequestInputError("没有输入 Key，没有改动");
  return save(ctx, { services: { [id]: { apiKey } } });
}

export async function searchCommand(ctx: CommandContext, args: string[]) {
  const words: Words = args;
  const [action] = words;
  const rest = args.slice(1);
  let status: SearchStatus;
  if (action === undefined && ctx.interactive) {
    await askSearch(ctx);
    return;
  }
  if (action === undefined || (action === "show" && !rest.length)) status = await ctx.settings("/search");
  else if ((action === "on" || action === "off") && !rest.length)
    status = await save(ctx, { enabled: action === "on" });
  else if ((action === "enable" || action === "disable") && rest.length)
    status = await save(ctx, {
      services: Object.fromEntries(serviceIds(rest).map((id) => [id, { enabled: action === "enable" }]))
    });
  else if (action === "key") status = await setKey(ctx, rest);
  else throw new UsageError("search");
  ctx.print(searchLines(status).join("\n"));
}
