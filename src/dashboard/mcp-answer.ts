import { RequestInputError } from "../domain/request-input-error.js";
import type { HumanRequest, McpOutcome } from "../runtime/human.js";
import { fillMcpSecrets, mcpSecretValues } from "../runtime/mcp-secrets.js";
import { HttpError } from "./http.js";
import type { McpService } from "./mcp-service.js";

/** What confirming an MCP card did: the outcome Main is told, and whether this answer wrote the entry. */
export interface AppliedMcpAnswer {
  name: string;
  outcome: McpOutcome;
  written: boolean;
}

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
): Promise<AppliedMcpAnswer | undefined> {
  const card = request.proposal;
  const confirming = card?.kind === "mcp" && answer.trim() === request.options?.[0];
  if (!confirming) {
    if (secrets !== undefined) throw new RequestInputError("只有确认添加 MCP 服务时才能提交密钥");
    return undefined;
  }
  // An answer already recorded stands; the store returns it unchanged.
  if (request.status === "answered") return undefined;
  // Main went on without this card: adding the server now would leave it believing nothing was added.
  if (request.status === "unanswered" || request.status === "cancelled")
    throw new HttpError(409, "Main 已不再等待这张卡，请让它重新提出", "human_request_closed");
  if (!mcp) throw new HttpError(503, "MCP 服务不可用");
  const typed = mcpSecretValues(card.secrets, secrets);
  if ("error" in typed) throw new RequestInputError(typed.error);
  const { outcome, written } = await mcp.addTested(
    card.name,
    fillMcpSecrets(card.config, typed.values),
    card.onTestFailure,
    typed.values
  );
  return { name: card.name, outcome, written };
}

/**
 * Take back the server a confirmation saved when its answer was not recorded,
 * so the card can be answered again. A server this answer did not write, such
 * as one already there, stays; so does one whose answer was recorded after all
 * (a later step failed), since Main was told it is saved.
 */
export async function undoMcpAnswer(
  mcp: McpService | undefined,
  applied: AppliedMcpAnswer | undefined,
  recorded: () => Promise<boolean>
): Promise<void> {
  if (!mcp || !applied?.written) return;
  try {
    if (await recorded()) return;
    await mcp.remove(applied.name);
  } catch (error) {
    // The caller rethrows the failure that brought it here; this one is only logged, and the server stays.
    console.error(
      `[formicand] taking back MCP server ${applied.name} after an unrecorded confirmation failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
