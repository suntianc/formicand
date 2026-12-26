import { isHttpServer } from "../kit/mcp/mcp-config.js";
import { LocalFailure } from "./launch.js";
import type { LocalTools } from "./tools.js";

const credential = /(?:^|[\s?&_-])(?:(?:api[_-]?)?key|token|password|secret|authorization)(?:$|[\s=:])/i;

/** Keep credentials out of argv and give only the selected servers to each CLI. */
export function* visibleServers(tools: LocalTools) {
  for (const { name, config } of tools.servers) {
    if (name.toLowerCase() === "formicand")
      throw new LocalFailure("MCP 服务名 formicand 已由本机工具占用，请修改服务名。");
    if (
      config.exposure === "hidden" &&
      !Object.values(config.toolExposure ?? {}).some((value) => value !== "hidden")
    )
      continue;
    if (isHttpServer(config)) {
      const url = new URL(config.url);
      if (url.username || url.password || [...url.searchParams.keys()].some((key) => credential.test(key)))
        throw new LocalFailure("请将 MCP 服务 " + name + " 地址中的密钥改为请求头。");
    } else {
      if (
        config.args?.some(
          (arg) =>
            credential.test(arg) ||
            Object.entries(config.env ?? {}).some(
              ([key, value]) => credential.test(key) && value.length >= 4 && arg.includes(value)
            )
        )
      )
        throw new LocalFailure("请将 MCP 服务 " + name + " 命令行中的密钥改为环境变量。");
    }
    yield { name, config };
  }
}
