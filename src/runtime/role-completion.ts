import { createModelStreams } from "../kit/model/model-provider.js";
import { createHttpTransport } from "../kit/model/http-transport.js";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { createFormicandModel } from "../kit/model/model-profile.js";
import type { ResolvedModelRole } from "./role-models.js";
import {
  withFallbackModel,
  type SummaryCompletion,
  type SummaryModel
} from "../kit/session/handoff-summary.js";

/** Compression, titles and draft polishing share one host setting and fallback. */
export function utilityCompletion(
  resolveUtility: () => ResolvedModelRole | undefined,
  session: ResolvedModelRole
): SummaryModel {
  let utility: ResolvedModelRole | undefined;
  try {
    utility = resolveUtility();
  } catch (error) {
    console.warn(
      "[Formicand] The utility model is unusable, using the session model",
      error instanceof Error ? error.name : typeof error
    );
  }
  const model = (selection: ResolvedModelRole) => ({
    complete: roleCompletion(selection),
    contextWindow: selection.profile.contextWindow
  });
  return withFallbackModel(utility && model(utility), model(session));
}

/**
 * One request to a resolved role's model from the Dashboard itself, for work
 * done while no Agent process holds the session, such as summarizing a
 * stored Main session when the user changes its window offline.
 */
export function roleCompletion(selection: ResolvedModelRole): SummaryCompletion {
  return async (context, signal) => {
    const model = createFormicandModel({
      baseUrl: selection.baseUrl,
      connectionId: selection.connectionId ?? process.env.FORMICAND_CONNECTION_ID,
      api: selection.profile.api,
      model: selection.model,
      maxTokens: selection.profile.mainMaxTokens,
      contextWindow: selection.profile.contextWindow,
      supportsImages: selection.supportsImages,
      supportsReasoningEffort: selection.profile.supportsReasoningEffort
    });
    const models = createModels();
    models.setProvider(
      createProvider({
        id: model.provider,
        name: "Formicand model service",
        baseUrl: model.baseUrl,
        auth: {
          apiKey: { name: "Formicand API key", resolve: async () => ({ auth: { apiKey: selection.apiKey } }) }
        },
        models: [model],
        api: createModelStreams(model.api, { supportsPromptCacheKey: false })
      })
    );
    const transport = createHttpTransport();
    try {
      return await models
        .streamSimple(model, normalizeContext(context), {
          apiKey: selection.apiKey,
          maxTokens: selection.profile.mainMaxTokens,
          signal,
          fetch: (request, init) => transport.fetch(request, init)
        })
        .result();
    } finally {
      await transport.close();
    }
  };
}
