import { modelsDevModel } from "./models-dev.js";
import type { PiThinkingLevel } from "./runtime-settings.js";

/**
 * The reasoning levels a model accepts (#27). Models differ: one offers off,
 * high and max, another only low to high. The levels come from, in order:
 *
 * 1. the provider's own `/models` entry, when it says (`reasoning_levels`,
 *    `supported_reasoning_levels`, `reasoning: false`);
 * 2. the levels chosen on the connection, when they were narrowed;
 * 3. models.dev, at the provider with the connection's address or, when that
 *    one does not list the model, the same model at other providers
 *    (`models-dev.ts`);
 * 4. every level.
 *
 * Only levels Pi can send are kept; anything else a provider names is ignored.
 */
export const ALL_LEVELS: readonly PiThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];
/** The levels offered when nothing narrows them; `minimal` is kept only for old settings. */
export const DEFAULT_LEVELS: readonly PiThinkingLevel[] = ["off", "low", "medium", "high", "xhigh", "max"];

export type LevelSource = "endpoint" | "catalog" | "manual";
export interface ModelLevels {
  levels: PiThinkingLevel[];
  source: LevelSource;
}

const known = (value: unknown): value is PiThinkingLevel =>
  typeof value === "string" && (ALL_LEVELS as readonly string[]).includes(value);

/** Pi's order, without duplicates or unknown names; undefined when none remain. */
export function orderedLevels(values: readonly unknown[]): PiThinkingLevel[] | undefined {
  const levels = ALL_LEVELS.filter((level) => values.includes(level));
  return levels.length ? levels : undefined;
}

/** What one `/models` entry says about reasoning, or undefined when it says nothing. */
export function endpointLevels(entry: unknown): PiThinkingLevel[] | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const value = entry as Record<string, unknown>;
  const lists = [value.reasoning_levels, value.supported_reasoning_levels].filter(Array.isArray);
  for (const list of lists) {
    const names = (list as unknown[]).map((item) =>
      item && typeof item === "object" ? (item as Record<string, unknown>).effort : item
    );
    const levels = orderedLevels(names.filter(known));
    if (levels) return levels;
  }
  return value.reasoning === false ? ["off"] : undefined;
}

/** The levels for one model on one connection. */
export async function modelLevels(input: {
  baseUrl: string;
  model: string;
  /** What the connection's `/models` entry for this model said, if anything. */
  endpoint?: PiThinkingLevel[];
  /** The levels chosen on the connection. */
  manual?: readonly PiThinkingLevel[];
}): Promise<ModelLevels> {
  if (input.endpoint?.length) return { levels: [...input.endpoint], source: "endpoint" };
  if (input.manual?.length) return { levels: [...input.manual], source: "manual" };
  const listed = modelsDevModel(input.baseUrl, input.model)?.levels;
  if (listed) return { levels: [...listed], source: "catalog" };
  return { levels: [...DEFAULT_LEVELS], source: "manual" };
}

/**
 * The levels a saved model offers: none but off when its service takes no
 * reasoning settings, else the levels chosen on the connection, else what
 * models.dev says, else every level. The composer offers these, and a level
 * chosen elsewhere (a role's or the connection's default) is fitted to them.
 */
export function offeredLevels(
  baseUrl: string,
  model: string,
  settings: { supportsReasoningEffort: boolean; reasoningLevels?: readonly PiThinkingLevel[] }
): PiThinkingLevel[] {
  if (!settings.supportsReasoningEffort) return ["off"];
  return [...(settings.reasoningLevels ?? modelsDevModel(baseUrl, model)?.levels ?? DEFAULT_LEVELS)];
}

/** The level itself when offered, else the next one up, else the next one down, as Pi clamps. */
export function fitLevel(level: PiThinkingLevel, levels: readonly PiThinkingLevel[]): PiThinkingLevel {
  if (levels.includes(level)) return level;
  const at = ALL_LEVELS.indexOf(level);
  return (
    ALL_LEVELS.slice(at + 1).find((next) => levels.includes(next)) ??
    ALL_LEVELS.slice(0, at)
      .reverse()
      .find((next) => levels.includes(next)) ??
    "off"
  );
}
