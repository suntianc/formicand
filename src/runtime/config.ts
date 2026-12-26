import { assertApiModel } from "../local-agents/selection.js";
import { parseLocalPrograms, type LocalProgramsConfig } from "../local-agents/settings.js";
import { validateWebSearchConfig, type WebSearchConfig } from "./web-search-config.js";
import { proxyEnvironment } from "../kit/model/http-transport.js";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { modelProviders, type ModelProviders } from "./model-providers.js";
import { parseReasoningLevels } from "../kit/model/connection-profile.js";
import { parseAutoLimits } from "../kit/model/model-limits.js";
import { validateRoleModelConfig, type RoleModelConfig } from "./role-models.js";
import { parseUtilityModel, type UtilityModelSettings } from "./utility-model.js";
import { type RuntimeSettingsConfig } from "./runtime-settings.js";
import { normalizeModelApi, normalizeContextWindow } from "../kit/model/model-settings.js";
import { formicandDataPaths } from "../../scripts/data-home.cjs";
import {
  applyHostCredentials,
  hostCredentialsPath,
  readHostCredentials
} from "../security/host-credentials.js";
import type { ProjectDataConfig } from "../storage/project-data/config.js";
import { mainCapacitySettings, type MainCapacitySettings } from "../domain/main-capacity.js";

export interface FormicandConfig extends RuntimeSettingsConfig, WebSearchConfig {
  modelProviders?: ModelProviders;
  localPrograms?: LocalProgramsConfig;
  /** Execution-host role bindings; project overrides stay in this local file. */
  roleModels?: RoleModelConfig;
  /** The host's model for context summaries and conversation titles; absent follows each session's model. */
  utilityModel?: UtilityModelSettings;
  baseUrl?: string;
  apiBase?: string;
  apiKey?: string;
  model?: string;
  workspaceRoot?: string;
  taskId?: string;
  /** A local SQLite file unless it names a shared service; neither is replaced by a fallback. */
  projectData?: ProjectDataConfig;
  /** External Main quotas; absent keeps the internal-only behavior of an old entry. */
  mainCapacity?: MainCapacitySettings;
}

/**
 * The configuration root a process that reads the host file itself starts from.
 *
 * The Dashboard, a Main process and a delegated launch all name the same root,
 * so a role binding written by one is the binding the next launch reads.
 */
export function hostConfigRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.FORMICAND_CONFIG_ROOT ?? env.FORMICAND_HARNESS_ROOT ?? process.cwd();
}

/** Explicit and project paths win; all installed hosts share the user fallback. */
export function formicandConfigPath(root = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  return env.FORMICAND_CONFIG
    ? resolve(root, env.FORMICAND_CONFIG)
    : ([join(root, ".formicand", "config.json"), join(root, "config.json")].find(existsSync) ??
        formicandDataPaths(env).configPath);
}

export function readFormicandConfig(
  root = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
): FormicandConfig {
  const explicit = env.FORMICAND_CONFIG;
  const path = formicandConfigPath(root, env);
  if (!existsSync(path)) {
    if (explicit) throw new Error("FORMICAND_CONFIG 指定的配置文件不存在");
    return {};
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // JSON parser errors can contain excerpts of the API key; never forward them.
    throw new Error("模型配置文件无法读取或不是有效 JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("模型配置必须是 JSON 对象");
  const config = value as FormicandConfig;
  validateWebSearchConfig(config);
  normalizeModelApi(config.api);
  normalizeContextWindow(config.contextWindow);
  proxyEnvironment(config, {});
  if (config.modelProviders) modelProviders(config);
  // An explicit external configuration is either valid or an error: guessing
  // would silently change how many Mains this host runs.
  if (config.mainCapacity !== undefined) config.mainCapacity = mainCapacitySettings(config.mainCapacity);
  if (config.localPrograms !== undefined) config.localPrograms = parseLocalPrograms(config.localPrograms);
  assertApiModel(config.model);
  validateRoleModelConfig(config.roleModels);
  parseUtilityModel(config.utilityModel);
  if (config.supportsImages !== undefined && typeof config.supportsImages !== "boolean")
    throw new Error("模型配置 supportsImages 必须为布尔值");
  if (config.supportsPromptCacheKey !== undefined && typeof config.supportsPromptCacheKey !== "boolean")
    throw new Error("模型配置 supportsPromptCacheKey 必须为布尔值");
  if (config.reasoningLevels !== undefined) parseReasoningLevels(config.reasoningLevels);
  if (config.autoLimits !== undefined) parseAutoLimits(config.autoLimits);
  for (const field of ["baseUrl", "apiBase", "apiKey", "model"] as const) {
    if (config[field] !== undefined && (typeof config[field] !== "string" || !config[field].trim())) {
      throw new Error(`模型配置 ${field} 必须为非空字符串`);
    }
  }
  return { ...config, baseUrl: config.baseUrl ?? config.apiBase };
}

/**
 * The execution host's effective configuration: the public file plus the
 * credential store the host owns. A damaged store leaves secrets unresolved so
 * ordinary runs and unrelated settings keep working; the settings services
 * report the concrete error instead of starting a process with a bad key.
 */
export function readHostFormicandConfig(
  root = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
): FormicandConfig {
  const config = readFormicandConfig(root, env);
  let credentials;
  try {
    credentials = readHostCredentials(hostCredentialsPath(formicandConfigPath(root, env), env));
    // eslint-disable-next-line no-restricted-syntax -- 凭据库损坏不能让使用环境变量密钥的普通运行失败，具体错误由设置服务读取同一存储时单独上报
  } catch {
    // A damaged store is reported by the settings services; it must not stop runs
    // that use a key from the environment or a legacy plaintext configuration.
    return config;
  }
  applyHostCredentials(config, credentials);
  return config;
}
