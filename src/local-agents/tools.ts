import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ListToolsRequestSchema,
  ToolSchema,
  type Tool
} from "@modelcontextprotocol/sdk/types.js";
import { Check } from "typebox/value";
import { formicandHome } from "../../scripts/data-home.cjs";
import { isRecord } from "../kit/is-record.js";
import { enabledMcpServers, sameMcpServerName } from "../kit/mcp/mcp-config.js";
import { createLoadSkillTool, skillCatalogPrompt } from "../kit/skills/skill-catalog.js";
import type { RuntimeTool } from "../kit/tool.js";
import { createWebTools } from "../kit/web/web-tools.js";
import { agentToolNames } from "../runtime/agent-definitions.js";
import { capabilityProvider } from "../runtime/capability-provider.js";
import type { FormicandConfig } from "../runtime/config.js";
import { readMcpServers } from "../runtime/mcp-config.js";
import { LOCAL_TOOLS } from "../runtime/role-models.js";
import { configuredSubagentQuestionTimeout, runtimeSettingsEnv } from "../runtime/runtime-settings.js";
import type { SubagentContext } from "../runtime/subagent-context.js";
import { subagentRolePrompt } from "../runtime/subagent-prompt.js";
import { parseReviewScope, type ReviewConclusion } from "../runtime/subagent-review.js";
import { capabilityToolNames, subagentToolNames } from "../runtime/subagent-roles.js";
import { defineSubagentTools } from "../runtime/subagent-tools.js";
import { configuredWebTools } from "../runtime/web-search-config.js";
import { attachmentCapabilityProvider } from "../workspace/attachment-capabilities.js";
import type { LocalControls } from "./controls.js";

export type LocalTools = Awaited<ReturnType<typeof localTools>>;

async function selectedServers(names: SubagentContext["servers"]) {
  if (names !== "all" && !names.length) return [];
  return enabledMcpServers(await readMcpServers(formicandHome())).filter(
    ({ name }) => names === "all" || names.some((selected) => sameMcpServerName(selected, name))
  );
}

export async function localTools(
  context: SubagentContext,
  config: FormicandConfig,
  controls: LocalControls,
  abort: AbortController
) {
  const { role, agent, builtin, grants, harnessRoot } = context;
  const additions = builtin?.localTools ?? LOCAL_TOOLS;
  const disabled = new Set<string>(LOCAL_TOOLS.filter((tool) => !additions.includes(tool)));
  const allowed = agent
    ? [...agentToolNames(agent), ...capabilityToolNames(grants)]
    : subagentToolNames(role, grants).filter((name) => !disabled.has(name));
  const env = runtimeSettingsEnv(config);
  const tools = new Map<string, RuntimeTool>();
  let review: ReviewConclusion | undefined;
  defineSubagentTools(
    {
      ...context,
      customAgent: Boolean(agent),
      reviewScope:
        role === "reviewer" && !agent && process.env.FORMICAND_REVIEW_SCOPE
          ? parseReviewScope(process.env.FORMICAND_REVIEW_SCOPE)
          : undefined,
      submitReview(value) {
        review = value;
      }
    },
    env,
    (tool) => {
      if (!allowed.includes(tool.name)) return;
      tools.set(tool.name, {
        description: tool.description,
        parameters: tool.parameters,
        execute: async (input, signal) => {
          if (!Check(tool.parameters, input)) throw new Error("Invalid arguments for " + tool.name);
          return tool.execute(input, signal, () => abort.abort());
        }
      });
    }
  );
  const catalog = allowed.includes("load_skill") ? await context.skillCatalogNow() : [];
  if (allowed.includes("load_skill")) tools.set("load_skill", createLoadSkillTool(catalog));
  const web = configuredWebTools(config);
  if (web) for (const [name, tool] of createWebTools(web)) if (allowed.includes(name)) tools.set(name, tool);
  const provided = await capabilityProvider(
    new Map([["attachments", attachmentCapabilityProvider(harnessRoot)]])
  )(grants, {
    ...context,
    supportsImages: true
  });
  for (const [name, tool] of provided.tools) tools.set(name, tool);
  const prompt = [
    skillCatalogPrompt(catalog),
    subagentRolePrompt({
      ...context,
      activeTools: [...tools.keys()],
      extraPrompt: builtin?.prompt,
      capabilityPrompt: provided.prompt
    }),
    "Work directly and wait for your background commands before finishing."
  ]
    .filter(Boolean)
    .join("\n\n");
  const servers = await selectedServers(context.servers);
  const service = await serve(tools, controls, abort.signal);
  return {
    ...service,
    names: [...tools.keys()],
    prompt,
    allowed,
    servers,
    get review() {
      return review;
    },
    // ask_main may wait an hour and its clock pauses while Maestro waits for a human.
    timeout: Math.max(65 * 60_000, configuredSubagentQuestionTimeout(env) + 5 * 60_000)
  };
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError };
}

/** Each request gets a stateless transport. A long ask_main must not block another tool. */
async function serve(tools: Map<string, RuntimeTool>, controls: LocalControls, signal: AbortSignal) {
  const authorization = "Bearer " + randomBytes(32).toString("hex");
  type PreToolUse = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  let preToolUse: PreToolUse | undefined;
  // agy has no server-status method. Its authenticated tools/list request
  // confirms discovery before we send the assignment.
  let discovered!: () => void;
  const listed = new Promise<void>((resolve) => {
    discovered = resolve;
  });
  const list: Tool[] = [...tools].map(([name, tool]) =>
    ToolSchema.parse({ name, description: tool.description, inputSchema: tool.parameters })
  );
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (
      req.headers.host !== "127.0.0.1:" + req.socket.localPort ||
      req.headers.origin ||
      req.headers.authorization !== authorization
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === "POST" && req.url === "/pre-tool-use" && preToolUse) return preToolUse(req, res);
    if (req.url !== "/mcp" || req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    const server = new Server({ name: "formicand", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      discovered();
      return { tools: list };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const tool = tools.get(request.params.name);
      if (!tool) return textResult("Tool unavailable", true);
      try {
        await controls.beforeTool();
        const result = await tool.execute(
          request.params.arguments ?? {},
          AbortSignal.any([signal, extra.signal])
        );
        if (isRecord(result) && Array.isArray(result.content))
          return CallToolResultSchema.parse({ content: result.content, isError: result.isError });
        return textResult(
          isRecord(result) && typeof result.text === "string" ? result.text : JSON.stringify(result)
        );
      } catch (error) {
        return textResult(error instanceof Error ? error.message : "Formicand tool failed", true);
      }
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    res.once("close", () => void server.close().catch(report));
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }
  function report(error: unknown) {
    console.error("[formicand] MCP 请求失败", error instanceof Error ? error.name : "Error");
  }
  const http = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      report(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("本机工具服务无法启动");
  return {
    url: "http://127.0.0.1:" + address.port + "/mcp",
    headers: { Authorization: authorization },
    setPreToolUse(handler?: PreToolUse) {
      preToolUse = handler;
    },
    listed,
    async close() {
      const closed = once(http, "close");
      http.close();
      http.closeAllConnections();
      await closed;
    }
  };
}
