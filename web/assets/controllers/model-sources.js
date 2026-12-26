import { ui } from "../ui/language.js";
import { modelFamily, providerLogo } from "./model-provider-display.js";
import { DEFAULT_LEVELS, LEVEL_ORDER, nearestLevel } from "./model-picker.js";

export const PROGRAMS = {
  claude: {
    name: "Claude",
    login: "claude auth login",
    install: "https://code.claude.com/docs/en/setup#install-claude-code"
  },
  codex: {
    name: "Codex",
    login: "codex login",
    install: "https://developers.openai.com/codex/cli"
  },
  antigravity: {
    name: "Antigravity",
    login: "agy acp --login",
    install: "https://antigravity.google/docs/getting-started?tab=cli"
  }
};

export function sourceLogo(source, size, model) {
  if (!source.program) return providerLogo(source, size, model);
  const key = source.program;
  return `<span class="provider-logo program-logo" data-logo="${key}" style="--logo-size:${size}px" aria-hidden="true"><span class="provider-logo-mono" style="--logo:url('/assets/brand/programs/${key}.svg')"></span></span>`;
}

/** Inside one source the mark tells models apart, such as Gemini and Claude within Antigravity. */
export function modelLogo({ source, id, name }, size) {
  const family = modelFamily(id) ?? modelFamily(name);
  if (!family) return sourceLogo(source, size, id);
  return sourceLogo(family.id === "anthropic" ? { program: "claude" } : { preset: family.id }, size);
}

/** Normalize once per catalog, never per keystroke. A display name is not a model or a profile id. */
function sourceWithModels(source, models) {
  const visible = models.filter((model) => !model.hidden);
  const counts = new Map();
  for (const model of visible) {
    const label = model.name || model.id;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const entries = visible.map((model) => ({
    source,
    id: model.id,
    name: counts.get(model.name) > 1 ? model.id : model.name || model.id,
    profileId: model.profileId,
    quotaGroup: model.quotaGroup,
    levels:
      model.supportsReasoningEffort === false
        ? ["off"]
        : (model.levels ?? (source.program ? [] : DEFAULT_LEVELS)),
    defaultEffort: model.defaultEffort ?? model.reasoningEffort,
    terms: [source.name, model.id, model.name].join(" ").toLowerCase()
  }));
  return { ...source, models: entries };
}

/** /api/models can also describe one environment connection without provider profiles. */
export function apiSources(data) {
  const providers = data.providers?.length
    ? data.providers
    : data.models?.length
      ? [
          {
            id: data.mainProviderId || data.connectionProfileId || "default",
            name: data.provider?.name || ui("当前连接"),
            preset: data.provider?.preset,
            models: data.models.map((id) => ({
              id,
              levels: data.levels?.[id]?.levels,
              reasoningEffort: data.reasoningEffort
            }))
          }
        ]
      : [];
  return providers
    .filter((provider) => provider.enabled !== false && provider.configured !== false)
    .map(({ id, preset, name, models }) => sourceWithModels({ key: `api:${id}`, id, name, preset }, models))
    .filter((source) => source.models.length);
}

export function programSources(programs) {
  return programs
    .filter(
      ({ program, status, settings }) =>
        Object.hasOwn(PROGRAMS, program) && status !== "disabled" && settings?.enabled !== false
    )
    .map(({ program, status, refreshing, models, limits }) =>
      sourceWithModels(
        { key: `local:${program}`, program, name: PROGRAMS[program].name, status, refreshing, limits },
        status === "ready" ? (models ?? []) : []
      )
    );
}

export function findModel(sources, { profileId, providerId, model }) {
  for (const source of sources) {
    if (!profileId && (source.program || (providerId && source.id !== providerId))) continue;
    const match = source.models.find((entry) =>
      profileId ? entry.profileId === profileId : entry.id === model
    );
    if (!match) continue;
    // A custom Agent may request a different model on the same API connection.
    if (profileId && model && !source.program && model !== match.id)
      return source.models.find((entry) => entry.id === model) ?? { ...match, id: model, name: model };
    return match;
  }
}

/** The program and model id are known even before the first probe finishes. */
export function modelLabel(sources, selection, effort = selection.thinkingLevel) {
  const entry = findModel(sources, selection);
  const profile = selection.profileId;
  const source = entry?.source ?? sources.find((item) => item.program && profile?.startsWith(item.key + "#"));
  const name = entry?.name || selection.model || profile?.split("#").at(-1);
  const level = entry ? modelEffort(entry, effort) : effort;
  return { source, name, level };
}

export function modelEffort(entry, level) {
  if (!entry?.levels.length) return null;
  return nearestLevel(
    level ?? entry.defaultEffort ?? (entry.levels.length === 1 ? entry.levels[0] : null),
    entry.levels
  );
}

function hasReasoning(entry) {
  return entry.levels.some((level) => level !== "off");
}

/** A null level follows the model default. Only an explicit Agent choice can replay Off. */
export function createRecentModels(storage, backendId) {
  const memory = new Map();
  const key = () => `formicand.model.recent.${backendId()}`;
  function read() {
    if (memory.has(key())) return memory.get(key());
    let saved;
    try {
      saved = JSON.parse(storage?.getItem(key()) || "[]");
      // eslint-disable-next-line no-restricted-syntax -- blocked storage and corrupt preferences must not prevent model selection
    } catch {
      return [];
    }
    if (!Array.isArray(saved)) return [];
    const rows = [];
    for (const item of saved) {
      if (typeof item?.source !== "string" || typeof item.model !== "string") continue;
      const { source, model, level } = item;
      if (level !== null && !LEVEL_ORDER.includes(level)) continue;
      if (rows.some((row) => row.source === source && row.model === model)) continue;
      rows.push({ source, model, level });
      if (rows.length === 8) break;
    }
    return rows;
  }
  return {
    list(sources, { allowOff = false } = {}) {
      return read().flatMap(({ source, model, level }) => {
        const entry = sources.find((item) => item.key === source)?.models.find((item) => item.id === model);
        if (!entry) return [];
        // Older records stored Off even when the model had no reasoning control.
        if (level === "off" && !hasReasoning(entry)) level = null;
        if (level === "off" && !allowOff) return [];
        return !level || entry.levels.includes(level) ? [{ entry, level }] : [];
      });
    },
    remember(entry, level) {
      if (!entry) return;
      const item = {
        source: entry.source.key,
        model: entry.id,
        level: level && hasReasoning(entry) ? modelEffort(entry, level) : null
      };
      const rows = [
        item,
        ...read().filter((row) => row.source !== item.source || row.model !== item.model)
      ].slice(0, 8);
      try {
        if (storage) {
          storage.setItem(key(), JSON.stringify(rows));
          memory.delete(key());
        } else memory.set(key(), rows);
        // eslint-disable-next-line no-restricted-syntax -- a full or disabled store still allows session-local choices
      } catch {
        memory.set(key(), rows);
      }
    }
  };
}
