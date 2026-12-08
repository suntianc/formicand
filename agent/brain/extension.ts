import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createFormicandModel } from "../../src/kit/model/model-profile.js";
import { createModelStreams } from "../../src/kit/model/model-provider.js";
import { BRAIN_CONNECTION, BRAIN_KEY_ENV, BRAIN_MODEL_ENV, type BrainModel } from "./launch.js";

/**
 * The brain's Pi extension: it declares the one model the service chose.
 * Pi loads it only because the service names it on the command line.
 */
export default function brainExtension(pi: ExtensionAPI) {
  const saved = process.env[BRAIN_MODEL_ENV];
  const apiKey = process.env[BRAIN_KEY_ENV];
  if (!saved || !apiKey) throw new Error("personal Agent 的大脑只能由它的服务启动");
  // Commands the brain runs later inherit this environment; the key stays with the provider.
  delete process.env[BRAIN_KEY_ENV];
  const settings = JSON.parse(saved) as BrainModel;
  process.title = "Formicand Agent Brain";
  const model = createFormicandModel({
    baseUrl: settings.baseUrl,
    connectionId: BRAIN_CONNECTION,
    api: settings.api,
    model: settings.model,
    maxTokens: settings.maxTokens,
    contextWindow: settings.contextWindow,
    supportsImages: settings.images,
    supportsReasoningEffort: settings.supportsReasoningEffort
  });
  const streams = createModelStreams(model.api, { supportsPromptCacheKey: false });
  pi.registerProvider(model.provider, {
    baseUrl: model.baseUrl,
    apiKey,
    api: model.api,
    streamSimple: streams.streamSimple,
    models: [model]
  });
}
