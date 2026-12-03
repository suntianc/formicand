import { RequestInputError } from "../domain/request-input-error.js";
import type { HumanRequest, McpOutcome } from "../runtime/human.js";
import { fillMcpSecrets, mcpSecretValues } from "../runtime/mcp-secrets.js";
import { HttpError } from "./http.js";
import type { McpService } from "./mcp-service.js";

/**
 * Add the MCP server a card confirms, before the answer is recorded.
 *
 * The entry saved is the one the card showed, with the secrets the user typed
 * on it filled in here; they arrive beside the answer, never in it, so the
 * question record and Main see only the outcome. Secrets sent with any other
 * answer are refused rather than dropped, so a page that sends them by
 * mistake learns of it.
 */
export async function applyMcpAnswer(
  mcp: McpService | undefined,
  request: HumanRequest,
  answer: string,
  secrets: unknown
): Promise<McpOutcome | undefined> {
  const card = request.proposal;
  const confirming = card?.kind === "mcp" && answer.trim() === request.options?.[0];
  if (!confirming) {
    if (secrets !== undefined) throw new RequestInputError("只有确认添加 MCP 服务时才能提交密钥");
    return undefined;
  }
  // An answer already recorded stands; the store returns it unchanged.
  if (request.status === "answered" || request.status === "cancelled") return undefined;
  if (!mcp) throw new HttpError(503, "MCP 服务不可用");
  const typed = mcpSecretValues(card.secrets, secrets);
  if ("error" in typed) throw new RequestInputError(typed.error);
  return mcp.addTested(
    card.name,
    fillMcpSecrets(card.config, typed.values),
    card.onTestFailure,
    typed.values
  );
}
