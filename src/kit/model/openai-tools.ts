import type { Api, Model } from "@earendil-works/pi-ai";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Starting with GPT-5.4, OpenAI Chat cannot combine reasoning and functions.
 * Some models also reason by default. Keep tools and the user's effort together
 * on Responses, scoped to the standard OpenAI endpoint (never a gateway).
 * https://developers.openai.com/api/docs/guides/migrate-to-responses
 */
export function needsResponsesForTools(model: Pick<Model<Api>, "api" | "baseUrl" | "id">): boolean {
  if (model.api !== "openai-completions" || model.baseUrl !== "https://api.openai.com/v1") return false;
  const version = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(model.id);
  if (!version) return false;
  const major = Number(version[1]);
  return major > 5 || (major === 5 && Number(version[2]) >= 4);
}

/**
 * OpenAI rejects root unions even for non-strict functions. Only the handoff
 * tool already describes all operations and fields outside its local anyOf.
 * Replace the tool on the outgoing body without mutating Pi's shared schema.
 */
export function adaptOpenAIHandoff(api: string, body: unknown): boolean {
  if (api !== "openai-completions" && api !== "openai-responses") return false;
  if (!isRecord(body) || !Array.isArray(body.tools)) return false;
  const tools: unknown[] = body.tools;
  for (const [index, tool] of tools.entries()) {
    if (!isRecord(tool) || tool.type !== "function") continue;
    const fn = api === "openai-completions" ? tool.function : tool;
    if (!isRecord(fn) || fn.name !== "browser_handoff") continue;
    if (!isRecord(fn.parameters) || fn.parameters.type !== "object" || !Array.isArray(fn.parameters.anyOf))
      continue;
    const parameters = { ...fn.parameters };
    delete parameters.anyOf;
    const adapted = { ...fn, parameters };
    const outgoing = tools.slice();
    outgoing[index] = api === "openai-completions" ? { ...tool, function: adapted } : adapted;
    body.tools = outgoing;
    return true;
  }
  return false;
}
